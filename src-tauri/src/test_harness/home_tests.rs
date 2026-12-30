//! Home-chat transaction integration tests on the real headless harness
//! (Item 232 P0-06): main-chat registration, restart demotion, promotion
//! failure rollback, and history consistency after an app restart.

use std::fs;

use super::*;
use crate::acp::session_persistence::{SessionPersistence, SessionRegistration};
use crate::acp::AgentId;
use crate::bots::EngineKind;

fn bot_binding(agent_key: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: None,
        thought_level: None,
        pool_id: None,
        account_id: None,
    }
}

fn homes(persistence: &SessionPersistence, slug: &str) -> Vec<String> {
    persistence
        .list_sessions()
        .into_iter()
        .filter(|entry| {
            entry.bot_slug.as_deref() == Some(slug) && entry.bot_home == Some(true)
        })
        .map(|entry| entry.session_id)
        .collect()
}

async fn create_home(
    harness: &TestHarness,
    agent_key: &str,
    slug: &str,
    txn: Option<&str>,
) -> Result<SessionId, String> {
    let package = harness
        .bots()
        .session_package(slug)
        .map_err(|error| error.to_string())?;
    let cwd = harness.data_dir().join("home-work");
    fs::create_dir_all(&cwd).map_err(|error| error.to_string())?;
    let outcome = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.to_string()),
            cwd.to_string_lossy().into_owned(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package),
                bot_home: true,
                bot_home_txn: txn.map(str::to_string),
                bot_session_kind: Some(crate::acp::session_persistence::BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await?;
    Ok(outcome.session_id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn registering_a_new_home_demotes_the_old_home_atomically_and_survives_restart() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home");
    harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot("arch", bot_binding(&agent_key))
        .expect("create bot");

    let first = create_home(&harness, &agent_key, "arch", Some("txn-1"))
        .await
        .expect("first home");
    assert_eq!(homes(harness.persistence(), "arch"), vec![first.0.clone()]);

    let second = create_home(&harness, &agent_key, "arch", Some("txn-2"))
        .await
        .expect("second home");
    // One committed home at a time: the new one is pinned, the old demoted
    // and kept in history.
    assert_eq!(homes(harness.persistence(), "arch"), vec![second.0.clone()]);
    assert_eq!(
        harness.persistence().metadata(&first.0).unwrap().bot_slug.as_deref(),
        Some("arch")
    );
    assert_eq!(
        harness.persistence().metadata(&first.0).unwrap().bot_home,
        None
    );

    // "Restart the app": reopen the persisted store from disk and check the
    // history is consistent (exactly the new home is pinned).
    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert_eq!(homes(&reopened, "arch"), vec![second.0.clone()]);
    assert_eq!(
        reopened.metadata(&first.0).unwrap().bot_home,
        None,
        "the old home must not be revived after reopening"
    );
    reopened.shutdown().await.expect("shutdown reopened");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restart_clear_demotes_the_home_and_a_same_transaction_home_is_kept() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home-restart");
    harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![
            HarnessTurn::Complete,
            HarnessTurn::Complete,
        ]),
    );
    harness
        .create_bot("arch", bot_binding(&agent_key))
        .expect("create bot");

    let old = create_home(&harness, &agent_key, "arch", Some("txn-old"))
        .await
        .expect("old home");
    let demoted = harness
        .persistence()
        .clear_bot_home("arch", Some("txn-next"))
        .await
        .expect("clear home");
    assert_eq!(demoted, vec![old.0.clone()]);
    assert!(homes(harness.persistence(), "arch").is_empty());
    // Consecutive reset: nothing left to demote, still clean.
    assert!(harness
        .persistence()
        .clear_bot_home("arch", Some("txn-next"))
        .await
        .expect("second clear")
        .is_empty());

    // The fresh home registered for the pending transaction stays pinned even
    // if a late reset for the same transaction arrives afterwards.
    let fresh = create_home(&harness, &agent_key, "arch", Some("txn-next"))
        .await
        .expect("fresh home");
    let late = harness
        .persistence()
        .clear_bot_home("arch", Some("txn-next"))
        .await
        .expect("late clear");
    assert!(late.is_empty(), "a same-transaction home is kept");
    assert_eq!(homes(harness.persistence(), "arch"), vec![fresh.0.clone()]);

    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert_eq!(homes(&reopened, "arch"), vec![fresh.0.clone()]);
    reopened.shutdown().await.expect("shutdown reopened");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_home_registration_rolls_back_and_keeps_the_previous_home() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home-rollback");
    harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot("arch", bot_binding(&agent_key))
        .expect("create bot");

    let old = create_home(&harness, &agent_key, "arch", Some("txn-1"))
        .await
        .expect("old home");

    // Sabotage the index write so the next home registration fails AFTER it
    // demoted the old home: the transaction must unwind the new session and
    // restore the previous home pin.
    let index_path = harness.persistence().root().join("sessions.json");
    fs::remove_file(&index_path).expect("remove index file");
    fs::create_dir(&index_path).expect("turn index path into a directory");

    let failed = create_home(&harness, &agent_key, "arch", Some("txn-2")).await;
    assert!(failed.is_err(), "registration must fail when the index cannot be written");

    assert_eq!(
        homes(harness.persistence(), "arch"),
        vec![old.0.clone()],
        "the previous home is restored after the failed transaction"
    );
    let metadata = harness.persistence().metadata(&old.0).unwrap();
    assert_eq!(metadata.bot_home, Some(true));
    let listed: Vec<_> = harness
        .persistence()
        .list_sessions()
        .into_iter()
        .filter(|entry| entry.bot_slug.as_deref() == Some("arch"))
        .map(|entry| entry.session_id)
        .collect();
    assert_eq!(listed, vec![old.0.clone()], "no half-registered new home row");
    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn promotion_failure_keeps_the_list_clean_and_the_old_home() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home-promote");
    harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot("arch", bot_binding(&agent_key))
        .expect("create bot");

    let old = create_home(&harness, &agent_key, "arch", Some("txn-1"))
        .await
        .expect("old home");

    // Start an ephemeral promotable home session whose cwd disappears before
    // promotion: the host promotion registration fails, leaving no new row and
    // the previous home untouched.
    let package = harness.bots().session_package("arch").expect("package");
    let vanished = harness.data_dir().join("vanishing-home-cwd");
    fs::create_dir_all(&vanished).expect("create cwd");
    let outcome = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            vanished.to_string_lossy().into_owned(),
            Vec::new(),
            SessionCreationContext {
                ephemeral: true,
                promotable: true,
                bot: Some(package),
                bot_home: true,
                bot_home_txn: Some("txn-2".to_string()),
                bot_session_kind: Some(crate::acp::session_persistence::BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("ephemeral home session");
    fs::remove_dir_all(&vanished).expect("remove cwd before promotion");
    let promote = harness
        .acp()
        .promote_session(
            &AgentId(agent_key.clone()),
            outcome.session_id.clone(),
            Some("txn-2".to_string()),
        )
        .await;
    assert!(promote.is_err(), "promotion fails when the cwd is gone");
    assert_eq!(
        homes(harness.persistence(), "arch"),
        vec![old.0.clone()],
        "the failed promotion did not replace the committed home"
    );
    assert!(
        harness
            .persistence()
            .metadata(&outcome.session_id.0)
            .is_err(),
        "the failed promoted session has no persisted row"
    );
    harness.shutdown().await;
}

/// Direct persistence guard: a registration whose home write fails must never
/// leave two home pins behind.
#[tokio::test]
async fn home_registration_is_idempotent_for_the_same_session_id() {
    let harness = TestHarness::new().await.expect("harness");
    let cwd = harness.data_dir().join("idempotent-home");
    fs::create_dir_all(&cwd).expect("cwd");
    let registration = |id: &str| SessionRegistration {
        session_id: id.to_string(),
        cwd: cwd.clone(),
        bot_slug: Some("arch".to_string()),
        bot_home: Some(true),
        bot_home_txn: Some(format!("txn-{id}")),
        ..Default::default()
    };
    harness
        .persistence()
        .register_session(registration("s-1"))
        .await
        .expect("first");
    harness
        .persistence()
        .register_session(registration("s-1"))
        .await
        .expect("idempotent resend");
    assert_eq!(homes(harness.persistence(), "arch"), vec!["s-1".to_string()]);
    harness.shutdown().await;
}
