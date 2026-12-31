//! Item #243 regressions on the real headless harness (real SQLite migrations,
//! real persistence, real routing/binding stores + Fake ACP):
//! - same Bot across two accounts never reuses the old account's process;
//! - process UUID, base config id and derived config id are distinct, and a
//!   route reuses a matching derived launch / restarts with its extraArgs;
//! - a rejected target model/thinking rollback leaves the old Home/binding;
//! - a failed binding write leaves no new Home/binding and survives restart.

use std::fs;

use super::*;
use crate::acp::manager::PromoteCommit;
use crate::acp::session_persistence::{AgentSwitchRecord, BotSessionKind, SessionPersistence};
use crate::acp::AgentId;
use crate::bots::EngineKind;

fn bot_binding(agent_id: &str, account_id: Option<&str>) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_id.to_string()),
        provider_id: None,
        model: Some("shared-model".into()),
        thought_level: None,
        pool_id: None,
        account_id: account_id.map(str::to_string),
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

fn process_handle(handles: &[HarnessAgent], agent_id: &AgentId) -> HarnessAgent {
    handles
        .iter()
        .find(|handle| handle.agent_id() == agent_id)
        .cloned()
        .unwrap_or_else(|| panic!("missing harness handle for agent {}", agent_id.0))
}

fn bot_work_dir(harness: &TestHarness, slug: &str) -> String {
    let view = harness.bots().get(slug).expect("bot view");
    let cwd = view.folder_path.clone();
    fs::create_dir_all(&cwd).expect("bot workspace");
    cwd
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_bot_cross_account_never_reuses_the_old_account_process() {
    let harness = TestHarness::new().await.expect("harness");
    let token = harness.unique_agent_key("commandcode-factory");
    let base_config = harness.register_command_code_factory(
        &token,
        HarnessAgentScript::new().turns(vec![
            HarnessTurn::Complete,
            HarnessTurn::Complete,
            HarnessTurn::Complete,
        ]),
    );
    let base_config_id = base_config.config_id.clone().expect("base config id");
    harness
        .create_bot(
            "writer",
            bot_binding(&base_config_id, Some("commandcode:a")),
        )
        .expect("bot");
    let package = harness
        .bots()
        .session_package("writer")
        .expect("bot package");
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    fs::create_dir_all(&cwd).expect("bot cwd");

    // Account A: the frontend-spawned base process + the host's Command Code
    // instruction-overlay process.
    let base_a = harness
        .acp()
        .spawn_with_command_id(
            base_config.clone(),
            None,
            crate::acp::SpawnScope {
                account_key: Some("commandcode:a".into()),
                ..crate::acp::SpawnScope::default()
            },
        )
        .await
        .expect("base process A");
    let session_a = harness
        .acp()
        .new_session_with_context(
            &base_a.agent_id,
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_session_kind: Some(BotSessionKind::Chat),
                account_key: Some("commandcode:a".into()),
                model_id: Some("shared-model".into()),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("account A session");
    let process_a = session_a.agent_id.clone().expect("carrying agent A");
    assert_ne!(process_a, base_a.agent_id, "overlay spawned its own process");

    // Account B: same Bot, same model, different real account.
    let base_b = harness
        .acp()
        .spawn_with_command_id(
            base_config,
            None,
            crate::acp::SpawnScope {
                account_key: Some("commandcode:b".into()),
                ..crate::acp::SpawnScope::default()
            },
        )
        .await
        .expect("base process B");
    let session_b = harness
        .acp()
        .new_session_with_context(
            &base_b.agent_id,
            cwd,
            Vec::new(),
            SessionCreationContext {
                bot: Some(package),
                bot_session_kind: Some(BotSessionKind::Chat),
                account_key: Some("commandcode:b".into()),
                model_id: Some("shared-model".into()),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("account B session");
    let process_b = session_b.agent_id.clone().expect("carrying agent B");
    assert_ne!(
        process_b, process_a,
        "account B must not reuse account A's live bot process"
    );

    // The handoff prompt lands on B's new process, never on A's.
    let handles = harness.factory_spawns(&token);
    let handle_a = process_handle(&handles, &process_a);
    let handle_b = process_handle(&handles, &process_b);
    let started = harness
        .acp()
        .start_prompt(
            &process_b,
            session_b.session_id.clone(),
            vec![ContentBlock::Text(TextContent::new(
                "handoff to account B".to_string(),
            ))],
            None,
            None,
        )
        .await
        .expect("start handoff");
    harness
        .acp()
        .wait_prompt(started)
        .await
        .expect("handoff turn");
    assert_eq!(handle_b.prompt_count(), 1);
    assert_eq!(handle_a.prompt_count(), 0);
    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn route_identity_distinguishes_uuid_base_and_derived_config_and_preserves_extra_args() {
    let harness = TestHarness::new().await.expect("harness");
    let prefix = harness.unique_agent_key("route");
    let base_config_id = format!("harness-base:{prefix}");
    let derived_config_id = format!("{base_config_id}::bot:writer");
    let base_process = format!("proc-base-{}", uuid::Uuid::new_v4());
    let base_agent = harness.install_agent_process(
        &base_config_id,
        &base_process,
        vec!["--base-arg".into()],
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    crate::acp::manager::harness::register_factory(
        &derived_config_id,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    let extra = vec!["--bot-extra".to_string()];
    harness
        .create_bot_with_extra_args(
            "writer",
            bot_binding(&base_config_id, Some("codex:work")),
            extra.clone(),
        )
        .expect("bot");
    let package = harness
        .bots()
        .session_package("writer")
        .expect("package");
    let cwd = bot_work_dir(&harness, "writer");

    // The host derived this bot config from the verified base config, carrying
    // the bot's extra flag (trusted base identity recorded host-side).
    let derived_config = AgentConfig {
        trusted_base_config_id: Some(base_config_id.clone()),
        config_id: Some(derived_config_id.clone()),
        name: "Harness derived".to_string(),
        command: "troupe-test-harness-acp".to_string(),
        args: vec!["--base-arg".to_string(), "--bot-extra".to_string()],
        env: HashMap::new(),
        allow_terminal: false,
    };
    let spawned = harness
        .acp()
        .spawn_with_command_id(
            derived_config.clone(),
            None,
            crate::acp::SpawnScope {
                account_key: Some("codex:work".into()),
                ..crate::acp::SpawnScope::default()
            },
        )
        .await
        .expect("derived process");
    let derived_process = spawned.agent_id.clone();
    assert_ne!(derived_process.0, base_config_id);
    assert_ne!(derived_process.0, derived_config_id);
    assert_eq!(harness.spawn_count(&derived_config_id), 1);

    // First launch through the real create_session handler: matching launch
    // identity reuses the derived process (no base respawn, extraArgs kept).
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "route-match".to_string(),
        &serde_json::json!({
            "agentId": derived_process.0,
            "cwd": cwd,
            "botSlug": "writer"
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    let matched_session = reply
        .payload
        .as_ref()
        .and_then(|value| value.get("sessionId"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_else(|| panic!("match reply: {reply:?}"))
        .to_string();
    let derived_handle = process_handle(&harness.factory_spawns(&derived_config_id), &derived_process);
    assert_eq!(derived_handle.new_session_attempts(), 1);
    assert_eq!(base_agent.new_session_attempts(), 0);
    assert_eq!(harness.spawn_count(&derived_config_id), 1);
    assert_eq!(harness.spawn_count(&base_config_id), 0);
    let launch = harness
        .acp()
        .agent_launch(&derived_process)
        .expect("derived launch record");
    assert_eq!(launch.base_config_id.as_deref(), Some(base_config_id.as_str()));
    assert_eq!(
        launch.derived_config_id.as_deref(),
        Some(derived_config_id.as_str())
    );
    assert_eq!(launch.account_key.as_deref(), Some("codex:work"));
    assert!(launch.config.args.ends_with(&extra));
    assert_eq!(
        harness
            .persistence()
            .metadata(&matched_session)
            .unwrap()
            .runtime_agent_id
            .as_deref(),
        Some(derived_process.0.as_str())
    );
    assert_eq!(package.slug, "writer");

    // Stale account on the live derived process: the host restarts the same
    // derived config (extraArgs preserved) and reclaims the unused old process.
    let stale_spawn = harness
        .acp()
        .spawn_with_command_id(
            derived_config,
            None,
            crate::acp::SpawnScope {
                account_key: Some("codex:old".into()),
                ..crate::acp::SpawnScope::default()
            },
        )
        .await
        .expect("stale process");
    let stale_process = stale_spawn.agent_id.clone();
    let stale_handle =
        process_handle(&harness.factory_spawns(&derived_config_id), &stale_process);
    let reply = crate::web::ws::projects::handle_create_session(
        "route-restart".to_string(),
        &serde_json::json!({
            "agentId": stale_process.0,
            "cwd": cwd,
            "botSlug": "writer"
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    let restarted_session = reply
        .payload
        .as_ref()
        .and_then(|value| value.get("sessionId"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_else(|| panic!("restart reply: {reply:?}"))
        .to_string();
    let restarted_launch = harness
        .persistence()
        .metadata(&restarted_session)
        .unwrap();
    let new_process = AgentId(
        restarted_launch
            .runtime_agent_id
            .clone()
            .expect("restarted runtime agent"),
    );
    assert_ne!(new_process, stale_process);
    assert_eq!(harness.spawn_count(&derived_config_id), 3);
    assert_eq!(harness.spawn_count(&base_config_id), 0);
    let new_handle = process_handle(&harness.factory_spawns(&derived_config_id), &new_process);
    assert_eq!(new_handle.new_session_attempts(), 1);
    assert_eq!(stale_handle.new_session_attempts(), 0);
    assert!(harness.wait_agent_shutdown(&stale_handle).await);
    let new_launch = harness
        .acp()
        .agent_launch(&new_process)
        .expect("restarted launch record");
    assert_eq!(
        new_launch.derived_config_id.as_deref(),
        Some(derived_config_id.as_str())
    );
    assert_eq!(new_launch.account_key.as_deref(), Some("codex:work"));
    assert!(new_launch.config.args.ends_with(&extra));
    harness.shutdown().await;
}

async fn seed_home_and_binding(
    harness: &TestHarness,
    slug: &str,
    agent_key: &str,
) -> (crate::acp::config::SessionId, SessionActiveBinding) {
    let package = harness
        .bots()
        .session_package(slug)
        .expect("bot package");
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    fs::create_dir_all(&cwd).expect("bot cwd");
    let old = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.to_string()),
            cwd,
            Vec::new(),
            SessionCreationContext {
                bot: Some(package),
                bot_home: true,
                bot_home_txn: Some("txn-old".into()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("old home");
    let old_binding = SessionActiveBinding {
        account_id: Some("codex:work".into()),
        agent_id: agent_key.to_string(),
        model_id: Some("old-model".into()),
        thinking_level: None,
        pool_id: Some("pool_old".into()),
    };
    harness
        .bindings()
        .set(&old.session_id.0, old_binding.clone())
        .expect("old binding");
    (old.session_id, old_binding)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejected_target_rolls_back_temporary_session_and_keeps_old_home_and_binding() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home-reject");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot("writer", bot_binding(&agent_key, Some("codex:work")))
        .expect("bot");
    let (old_home, old_binding) = seed_home_and_binding(&harness, "writer", &agent_key).await;
    let old_meta = harness.persistence().metadata(&old_home.0).unwrap();
    assert_eq!(old_meta.bot_home, Some(true));
    assert_eq!(homes(harness.persistence(), "writer"), vec![old_home.0.clone()]);

    // Target session is created backend-ephemeral/promotable: the host must
    // not register it or demote the old Home at creation.
    let package = harness.bots().session_package("writer").unwrap();
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    let temp = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd,
            Vec::new(),
            SessionCreationContext {
                bot: Some(package),
                ephemeral: true,
                promotable: true,
                model_id: Some("rejected-model".into()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("temporary target");
    assert!(harness.persistence().metadata(&temp.session_id.0).is_err());
    assert_eq!(homes(harness.persistence(), "writer"), vec![old_home.0.clone()]);
    assert_eq!(
        harness
            .bindings()
            .get(&old_home.0)
            .unwrap()
            .as_ref(),
        Some(&old_binding)
    );

    // Inject a target model rejection: the frontend never calls the atomic
    // commit and disposes the temporary session.
    harness
        .acp()
        .dispose_ephemeral_session(&temp.agent_id.clone().unwrap_or(AgentId(agent_key.clone())), temp.session_id.clone())
        .await
        .expect("dispose temporary session");
    assert!(agent.disposed_sessions().contains(&temp.session_id.0));
    assert_eq!(agent.prompt_count(), 0, "no handoff prompt is sent");
    assert!(harness.persistence().metadata(&temp.session_id.0).is_err());
    assert_eq!(homes(harness.persistence(), "writer"), vec![old_home.0.clone()]);
    assert_eq!(
        harness
            .bindings()
            .get(&old_home.0)
            .unwrap()
            .as_ref(),
        Some(&old_binding)
    );

    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert_eq!(homes(&reopened, "writer"), vec![old_home.0.clone()]);
    assert_eq!(
        reopened.metadata(&old_home.0).unwrap().bot_home,
        Some(true)
    );
    let bindings = crate::routing::SessionBindings::new(harness.data_dir());
    let listed = bindings.list().expect("bindings list");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed.get(&old_home.0), Some(&old_binding));
    assert!(!listed.contains_key(&temp.session_id.0));
    reopened.shutdown().await.expect("shutdown reopened");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn binding_persistence_failure_rolls_back_home_and_binding_and_survives_restart() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home-binding-fail");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot("writer", bot_binding(&agent_key, Some("codex:work")))
        .expect("bot");
    let (old_home, old_binding) = seed_home_and_binding(&harness, "writer", &agent_key).await;

    let package = harness.bots().session_package("writer").unwrap();
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    let temp = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd,
            Vec::new(),
            SessionCreationContext {
                bot: Some(package),
                ephemeral: true,
                promotable: true,
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("temporary target");
    let new_binding = SessionActiveBinding {
        account_id: Some("codex:backup".into()),
        agent_id: agent_key.clone(),
        model_id: Some("target-model".into()),
        thinking_level: Some("high".into()),
        pool_id: Some("pool_new".into()),
    };
    let switch_record = AgentSwitchRecord {
        session_id: old_home.0.clone(),
        from_config_id: "codex:work".into(),
        to_config_id: "codex:backup".into(),
        new_session_id: temp.session_id.0.clone(),
        summary_text: "handoff".into(),
    };
    harness.fail_next_binding_write(&temp.session_id.0);
    let outcome = harness
        .acp()
        .promote_session_with_commit(
            &temp.agent_id.clone().unwrap_or(AgentId(agent_key.clone())),
            temp.session_id.clone(),
            None,
            Some(PromoteCommit {
                bot_home: Some(true),
                binding: Some(new_binding.clone()),
                switch_record: Some(switch_record),
            }),
        )
        .await;
    assert!(outcome.is_err(), "binding write failure must fail the commit");
    assert!(
        harness.persistence().metadata(&temp.session_id.0).is_err(),
        "no new home row is registered"
    );
    assert_eq!(homes(harness.persistence(), "writer"), vec![old_home.0.clone()]);
    assert_eq!(
        harness
            .persistence()
            .metadata(&old_home.0)
            .unwrap()
            .bot_home,
        Some(true)
    );
    let listed = harness.bindings().list().expect("in-memory bindings");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed.get(&old_home.0), Some(&old_binding));
    assert!(!listed.contains_key(&temp.session_id.0));
    assert_eq!(agent.prompt_count(), 0);

    // Frontend rollback recycles the temporary ephemeral session.
    harness
        .acp()
        .dispose_ephemeral_session(&temp.agent_id.clone().unwrap_or(AgentId(agent_key.clone())), temp.session_id.clone())
        .await
        .expect("dispose temporary session");
    assert!(agent.disposed_sessions().contains(&temp.session_id.0));

    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert_eq!(homes(&reopened, "writer"), vec![old_home.0.clone()]);
    assert_eq!(
        reopened.metadata(&old_home.0).unwrap().bot_home,
        Some(true)
    );
    assert!(reopened.metadata(&temp.session_id.0).is_err());
    let bindings = crate::routing::SessionBindings::new(harness.data_dir());
    let listed = bindings.list().expect("reopened bindings");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed.get(&old_home.0), Some(&old_binding));
    assert!(!listed.contains_key(&temp.session_id.0));
    reopened.shutdown().await.expect("shutdown reopened");
}
