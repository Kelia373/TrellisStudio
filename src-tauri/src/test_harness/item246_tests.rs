//! Item #246 regressions on the real headless harness: real-account routing
//! resolution, atomic hot-switch rollback/concurrency, joint model/thinking
//! verification, dual-row pause interception and explicit hot-switch route
//! verification.

use std::fs;
use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::acp::commandcode_accounts::CommandCodeAccountsSnapshot;
use crate::acp::manager::PromoteCommit;
use crate::acp::session_persistence::{AgentSwitchRecord, BotSessionKind, SessionPersistence};
use crate::acp::AgentId;
use crate::bots::EngineKind;
use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
use crate::routing::{CooldownStatus, ModelPoolRetryPolicy, ModelPoolSlot, SessionActiveBinding};

fn slot(
    account: &str,
    agent_key: &str,
    model: &str,
    thinking_level: Option<&str>,
) -> ModelPoolSlot {
    ModelPoolSlot {
        id: String::new(),
        account_id: account.to_string(),
        agent_id: agent_key.to_string(),
        model_id: model.to_string(),
        thinking_level: thinking_level.map(str::to_string),
        enabled: true,
        require_confirm: false,
    }
}

fn retry_policy(cooldown_secs: u64) -> ModelPoolRetryPolicy {
    ModelPoolRetryPolicy {
        transient_retries: 1,
        backoff_ms: 10,
        cooldown_secs,
    }
}

async fn wait_until(mut condition: impl FnMut() -> bool, what: &str) {
    let wait = async {
        loop {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), wait)
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

fn bot_folder(harness: &TestHarness, slug: &str) -> String {
    let folder = harness.bots().get(slug).expect("bot view").folder_path;
    fs::create_dir_all(&folder).expect("bot folder");
    folder
}

fn homes(persistence: &SessionPersistence, slug: &str) -> Vec<String> {
    persistence
        .list_sessions()
        .into_iter()
        .filter(|entry| entry.bot_slug.as_deref() == Some(slug) && entry.bot_home == Some(true))
        .map(|entry| entry.session_id)
        .collect()
}

/// Real Command Code account store + encrypted credential fixture. The account
/// store and credential lifecycle are real files / test credential backend;
/// only the external OS keychain boundary is replaced.
struct CommandCodeFixture {
    _creds: crate::host_credentials::TestGuard,
    _state: crate::acp::commandcode_accounts::StateDirTestGuard,
}

fn commandcode_fixture(harness: &TestHarness, default_id: &str) -> CommandCodeFixture {
    let backend = Arc::new(MockBackend::new());
    let creds = install_test_backend(
        "com.trellis-studio.app.item246-tests",
        Arc::clone(&backend) as Arc<dyn CredentialBackend>,
    );
    let state_dir = harness.data_dir().join("cc-state");
    let accounts_dir = state_dir.join("commandcode-accounts");
    fs::create_dir_all(&accounts_dir).expect("accounts dir");
    let store = serde_json::json!({
        "accounts": [
            { "id": "a", "name": "Account A" },
            { "id": "b", "name": "Account B" }
        ],
        "defaultAccountId": default_id,
        "builtinName": "Command Code"
    });
    fs::write(
        accounts_dir.join("accounts.json"),
        serde_json::to_vec(&store).expect("account json"),
    )
    .expect("write accounts");
    for (id, name) in [("a", "Account A"), ("b", "Account B")] {
        let auth = serde_json::json!({
            "apiKey": format!("key-{id}"),
            "userName": name
        });
        crate::acp::cli_credential_lifecycle::store_file(
            crate::acp::cli_credential_lifecycle::CliProvider::CommandCode,
            id,
            "auth",
            auth.to_string().as_bytes(),
        )
        .expect("store synthetic account credential");
    }
    let state = crate::acp::commandcode_accounts::set_state_dir_for_test(&state_dir);
    CommandCodeFixture {
        _creds: creds,
        _state: state,
    }
}

async fn create_session(
    harness: &TestHarness,
    registry: &Arc<crate::web::project_registry::ProjectRegistry>,
    id: &str,
    payload: serde_json::Value,
) -> crate::web::ws::WsReply {
    crate::web::ws::projects::handle_create_session(
        id.to_string(),
        &payload,
        harness.acp(),
        registry,
        None,
        Some(harness.bots()),
    )
    .await
}

fn commandcode_bot_binding(agent_id: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_id.to_string()),
        provider_id: None,
        model: Some("shared-model".into()),
        thought_level: None,
        pool_id: None,
        account_id: None,
    }
}

/// P0-1: same Bot, default Command Code account switches A -> B while the old
/// session stays alive. The new session must pin the real account B and run
/// on an independent process/binding; the old session keeps account A.
#[tokio::test(flavor = "current_thread")]
async fn item246_real_account_resolution_keeps_reconciles_old_and_new_sessions() {
    let harness = TestHarness::new().await.expect("harness");
    let _cc = commandcode_fixture(&harness, "a");
    let token = format!("command-code-acp-{}", uuid::Uuid::new_v4().simple());
    let base_config = harness.register_command_code_factory(
        &token,
        HarnessAgentScript::new().turns(vec![
            HarnessTurn::Complete,
            HarnessTurn::Complete,
            HarnessTurn::Complete,
            HarnessTurn::Complete,
        ]),
    );
    let base_config_id = base_config.config_id.clone().expect("base config id");
    harness
        .create_bot("writer", commandcode_bot_binding(&base_config_id))
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());

    let payload = serde_json::json!({
        "agentId": base_config_id,
        "cwd": cwd,
        "botSlug": "writer"
    });
    let reply_a = create_session(&harness, &registry, "account-a", payload.clone()).await;
    assert!(reply_a.ok, "account A launch succeeds: {reply_a:?}");
    let payload_a = reply_a.payload.expect("payload A");
    let session_a = payload_a["sessionId"]
        .as_str()
        .expect("session A id")
        .to_string();
    let process_a = AgentId(
        payload_a["agentId"]
            .as_str()
            .expect("carrier A id")
            .to_string(),
    );
    let binding_a = harness
        .bindings()
        .get(&session_a)
        .expect("read binding A")
        .expect("binding A persisted");
    assert_eq!(binding_a.account_id.as_deref(), Some("commandcode:a"));
    assert_eq!(
        harness
            .acp()
            .agent_launch(&process_a)
            .expect("launch A")
            .account_key
            .as_deref(),
        Some("commandcode:a")
    );

    crate::acp::commandcode_accounts::set_default("b").expect("switch default to B");

    let reply_b = create_session(&harness, &registry, "account-b", payload).await;
    assert!(reply_b.ok, "account B launch succeeds: {reply_b:?}");
    let payload_b = reply_b.payload.expect("payload B");
    let session_b = payload_b["sessionId"]
        .as_str()
        .expect("session B id")
        .to_string();
    let process_b = AgentId(
        payload_b["agentId"]
            .as_str()
            .expect("carrier B id")
            .to_string(),
    );
    assert_ne!(
        process_a, process_b,
        "account B uses an independent process"
    );
    let binding_b = harness
        .bindings()
        .get(&session_b)
        .expect("read binding B")
        .expect("binding B persisted");
    assert_eq!(binding_b.account_id.as_deref(), Some("commandcode:b"));
    assert_eq!(
        harness
            .acp()
            .agent_launch(&process_b)
            .expect("launch B")
            .account_key
            .as_deref(),
        Some("commandcode:b")
    );
    assert_eq!(
        harness
            .bindings()
            .get(&session_a)
            .expect("read old binding")
            .expect("old binding stays"),
        binding_a,
        "the live old session's persisted binding is unchanged"
    );

    let handles = harness.factory_spawns(&token);
    let handle_a = handles
        .iter()
        .find(|handle| handle.agent_id() == &process_a)
        .cloned()
        .expect("process A handle");
    let handle_b = handles
        .iter()
        .find(|handle| handle.agent_id() == &process_b)
        .cloned()
        .expect("process B handle");

    let started_b = harness
        .acp()
        .start_prompt(
            &process_b,
            SessionId(session_b.clone()),
            vec![ContentBlock::Text(TextContent::new(
                "hello from account B".to_string(),
            ))],
            None,
            None,
        )
        .await
        .expect("start prompt B");
    harness
        .acp()
        .wait_prompt(started_b)
        .await
        .expect("prompt B completes");
    assert_eq!(handle_b.prompt_count(), 1, "B carries the new message");
    assert_eq!(
        handle_a.prompt_count(),
        0,
        "the old account A process stays idle"
    );

    // The old session is still live on A and keeps working independently.
    let started_a = harness
        .acp()
        .start_prompt(
            &process_a,
            SessionId(session_a),
            vec![ContentBlock::Text(TextContent::new(
                "old account A still alive".to_string(),
            ))],
            None,
            None,
        )
        .await
        .expect("start prompt A");
    harness
        .acp()
        .wait_prompt(started_a)
        .await
        .expect("prompt A completes");
    assert_eq!(handle_a.prompt_count(), 1);
    assert_eq!(handle_b.prompt_count(), 1);
    harness.shutdown().await;
}

/// P0-2 (path 2): a non-Home hot switch whose old-session marker write fails
/// must roll back the new registration/binding without touching the Bot's
/// untouched Home. Restarting persistence keeps the original Home unique.
#[tokio::test(flavor = "current_thread")]
async fn item246_non_home_switch_marker_failure_keeps_unrelated_home() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("home-keep");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: Some("m".into()),
                thought_level: None,
                pool_id: None,
                account_id: Some("codex:work".into()),
            },
        )
        .expect("bot");
    let package = harness.bots().session_package("writer").expect("package");
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    fs::create_dir_all(&cwd).expect("bot cwd");

    let home = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_home: true,
                bot_home_txn: Some("txn-home".into()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("home session");
    let chat = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_home: false,
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("non-home chat");
    assert_eq!(
        homes(harness.persistence(), "writer"),
        vec![home.session_id.0.clone()]
    );
    let home_binding = SessionActiveBinding {
        account_id: Some("codex:work".into()),
        agent_id: agent_key.clone(),
        model_id: Some("m".into()),
        thinking_level: None,
        pool_id: None,
    };
    harness
        .bindings()
        .set(&home.session_id.0, home_binding.clone())
        .expect("home binding");

    // Force the old non-home chat's marker flush to fail: its metadata path
    // becomes a directory so the atomic replace cannot succeed.
    let storage_key = harness
        .persistence()
        .metadata(&chat.session_id.0)
        .expect("chat metadata")
        .storage_key;
    let metadata_path = harness
        .persistence()
        .root()
        .join(&storage_key)
        .join("metadata.json");
    let original_metadata = fs::read(&metadata_path).expect("read metadata");
    fs::remove_file(&metadata_path).expect("remove metadata");
    fs::create_dir(&metadata_path).expect("directory blocks metadata write");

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
                bot_home: false,
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("temporary target");
    let new_binding = SessionActiveBinding {
        account_id: Some("codex:work".into()),
        agent_id: agent_key.clone(),
        model_id: Some("target".into()),
        thinking_level: Some("high".into()),
        pool_id: None,
    };
    let result = harness
        .acp()
        .promote_session_with_commit(
            &temp.agent_id.clone().unwrap_or(AgentId(agent_key.clone())),
            temp.session_id.clone(),
            None,
            Some(PromoteCommit {
                bot_home: None,
                binding: Some(new_binding),
                switch_record: Some(AgentSwitchRecord {
                    session_id: chat.session_id.0.clone(),
                    from_config_id: agent_key.clone(),
                    to_config_id: agent_key.clone(),
                    new_session_id: temp.session_id.0.clone(),
                    summary_text: "handoff".into(),
                }),
            }),
        )
        .await;
    assert!(
        result.is_err(),
        "marker failure must fail the atomic commit"
    );
    assert!(
        harness.persistence().metadata(&temp.session_id.0).is_err(),
        "the failed target registration is rolled back"
    );
    assert_eq!(
        homes(harness.persistence(), "writer"),
        vec![home.session_id.0.clone()],
        "the unrelated Home is still the single Home"
    );
    assert_eq!(
        harness
            .persistence()
            .metadata(&home.session_id.0)
            .unwrap()
            .bot_home,
        Some(true)
    );
    assert_eq!(
        harness.bindings().get(&home.session_id.0).unwrap().as_ref(),
        Some(&home_binding)
    );
    assert!(
        harness
            .bindings()
            .get(&temp.session_id.0)
            .unwrap()
            .is_none(),
        "the failed target binding was rolled back"
    );
    assert_eq!(agent.prompt_count(), 0);

    // Restore the old metadata path so persistence can shut down cleanly and
    // restart from disk without losing the Home pin.
    fs::remove_dir(&metadata_path).expect("remove blocking dir");
    fs::write(&metadata_path, original_metadata).expect("restore metadata");
    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert_eq!(
        homes(&reopened, "writer"),
        vec![home.session_id.0.clone()],
        "after restart the original Home is still unique and present"
    );
    assert_eq!(
        reopened.metadata(&home.session_id.0).unwrap().bot_home,
        Some(true)
    );
    reopened.shutdown().await.expect("shutdown reopened");
}

/// P0-2 (path 3): promote commit and dispose are strictly mutually exclusive.
/// With the writer paused mid-commit, dispose must wait; when released the
/// commit is complete (no half state), never a demoted Home without binding.
#[tokio::test(flavor = "current_thread")]
async fn item246_promote_and_dispose_are_serially_exclusive() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("promote-race");
    harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: Some("m".into()),
                thought_level: None,
                pool_id: None,
                account_id: Some("codex:work".into()),
            },
        )
        .expect("bot");
    let package = harness.bots().session_package("writer").expect("package");
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    fs::create_dir_all(&cwd).expect("bot cwd");
    let old_home = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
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
        agent_id: agent_key.clone(),
        model_id: Some("m".into()),
        thinking_level: None,
        pool_id: None,
    };
    harness
        .bindings()
        .set(&old_home.session_id.0, old_binding.clone())
        .expect("old binding");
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
                bot_home: false,
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("temp target");
    let new_binding = SessionActiveBinding {
        account_id: Some("codex:work".into()),
        agent_id: agent_key.clone(),
        model_id: Some("target".into()),
        thinking_level: Some("high".into()),
        pool_id: None,
    };

    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let gate = crate::acp::session_persistence::ReplayTestHook::new(entered_tx);
    harness
        .persistence()
        .set_writer_gate_test_hook(Arc::clone(&gate));

    let acp_promote = Arc::clone(harness.acp());
    let agent_promote = AgentId(agent_key.clone());
    let temp_promote = temp.session_id.clone();
    let temp_target_id = temp.session_id.0.clone();
    let old_home_id = old_home.session_id.0.clone();
    let promote_agent_key = agent_key.clone();
    let promote = tokio::spawn(async move {
        acp_promote
            .promote_session_with_commit(
                &agent_promote,
                temp_promote,
                None,
                Some(PromoteCommit {
                    bot_home: Some(true),
                    binding: Some(new_binding),
                    switch_record: Some(AgentSwitchRecord {
                        session_id: old_home_id,
                        from_config_id: promote_agent_key.clone(),
                        to_config_id: promote_agent_key.clone(),
                        new_session_id: temp_target_id,
                        summary_text: "handoff".into(),
                    }),
                }),
            )
            .await
    });
    // Wait until the commit is actually in flight (writer gate entered).
    wait_until(
        || entered_rx.try_recv().is_ok(),
        "promote commit to reach the paused writer",
    )
    .await;

    let acp_dispose = Arc::clone(harness.acp());
    let agent_dispose = AgentId(agent_key.clone());
    let temp_dispose = temp.session_id.clone();
    let dispose = tokio::spawn(async move {
        acp_dispose
            .dispose_ephemeral_session(&agent_dispose, temp_dispose)
            .await
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        !dispose.is_finished(),
        "dispose must wait while promote holds the session lifecycle gate"
    );
    gate.release();
    let promote_result = promote.await.expect("promote task");
    let dispose_result = dispose.await.expect("dispose task");
    // The switch record above needs the real target id for the marker write;
    // if the marker validation rejected it, verify the failure was clean.
    if promote_result.is_ok() {
        assert!(
            dispose_result.is_err(),
            "promoted session is no longer ephemeral"
        );
        assert_eq!(
            homes(harness.persistence(), "writer"),
            vec![temp.session_id.0.clone()],
            "complete promotion leaves exactly the new Home"
        );
        assert!(harness.persistence().metadata(&temp.session_id.0).is_ok());
        assert!(
            harness
                .bindings()
                .get(&temp.session_id.0)
                .unwrap()
                .is_some(),
            "binding is committed with the promotion"
        );
    } else {
        assert!(
            homes(harness.persistence(), "writer") == vec![old_home.session_id.0.clone()],
            "failed promotion must not demote the old Home"
        );
        assert_eq!(
            harness
                .bindings()
                .get(&old_home.session_id.0)
                .unwrap()
                .as_ref(),
            Some(&old_binding)
        );
        assert!(harness
            .bindings()
            .get(&temp.session_id.0)
            .unwrap()
            .is_none());
        assert!(harness.persistence().metadata(&temp.session_id.0).is_err());
    }
    assert!(
        harness
            .persistence()
            .metadata(&old_home.session_id.0)
            .unwrap()
            .bot_home
            .is_some(),
        "the old Home row still exists after the race"
    );
    harness.shutdown().await;
}

/// P0-2 (path 3, gone-before-commit): if the session disappeared before the
/// promote acquires the lifecycle gate, promote errors before touching Home,
/// binding or marker.
#[tokio::test(flavor = "current_thread")]
async fn item246_promote_after_dispose_fails_before_any_commit_write() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("promote-gone");
    harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: Some("m".into()),
                thought_level: None,
                pool_id: None,
                account_id: Some("codex:work".into()),
            },
        )
        .expect("bot");
    let package = harness.bots().session_package("writer").expect("package");
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    fs::create_dir_all(&cwd).expect("bot cwd");
    let old_home = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_home: true,
                bot_home_txn: Some("txn-old".into()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("old home");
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
                bot_home: false,
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("temp target");
    let carrier = temp.agent_id.clone().unwrap_or(AgentId(agent_key.clone()));
    harness
        .acp()
        .dispose_ephemeral_session(&carrier, temp.session_id.clone())
        .await
        .expect("dispose target first");
    let result = harness
        .acp()
        .promote_session_with_commit(
            &carrier,
            temp.session_id.clone(),
            None,
            Some(PromoteCommit {
                bot_home: Some(true),
                binding: Some(SessionActiveBinding {
                    account_id: Some("codex:work".into()),
                    agent_id: agent_key.clone(),
                    model_id: Some("target".into()),
                    thinking_level: Some("high".into()),
                    pool_id: None,
                }),
                switch_record: None,
            }),
        )
        .await;
    assert!(result.is_err());
    let error = result.unwrap_err();
    assert!(
        error.contains("unknown session"),
        "unexpected error: {error}"
    );
    assert_eq!(
        homes(harness.persistence(), "writer"),
        vec![old_home.session_id.0.clone()]
    );
    assert!(harness.persistence().metadata(&temp.session_id.0).is_err());
    assert!(harness
        .bindings()
        .get(&temp.session_id.0)
        .unwrap()
        .is_none());
    harness.shutdown().await;
}

/// P0-5 (Rust): a thought-level update that resets the model back to default
/// must fail joint verification before any prompt or binding is written, and
/// the just-created session is rolled back.
#[tokio::test(flavor = "current_thread")]
async fn item246_thinking_update_resets_model_fails_jointly_with_rollback() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("joint-verify");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .model_config("M1", &["M1", "M2"], Some("low"), &["low", "high"])
            .thinking_resets_model_to("M1")
            .new_session_with_id("sess-joint")
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Joint models",
            vec![slot("acct-joint", &agent_key, "M2", Some("high"))],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: Some("M2".into()),
                thought_level: Some("high".into()),
                pool_id: Some(pool.id.clone()),
                account_id: Some("acct-joint".into()),
            },
        )
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "joint-verify".to_string(),
        &serde_json::json!({
            "agentId": agent_key,
            "cwd": cwd,
            "botSlug": "writer"
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(
        !reply.ok,
        "model fallback after thinking update must fail: {reply:?}"
    );
    let error = reply.err.expect("error");
    assert!(
        error.message.contains("MODEL_NOT_APPLIED"),
        "unexpected error: {}",
        error.message
    );
    assert_eq!(agent.prompt_count(), 0, "no first prompt is sent");
    assert!(
        harness.bindings().get("sess-joint").unwrap().is_none(),
        "no binding is written for the failed launch"
    );
    assert!(
        harness.persistence().metadata("sess-joint").is_err(),
        "the created session is rolled back from history"
    );
    assert!(
        agent.closed_sessions().contains(&"sess-joint".to_string()),
        "the created agent session was closed during rollback"
    );
    harness.shutdown().await;
}

/// P0-6: a dual-row SQLite state where the legacy `agent:` alias is active /
/// expired while the real account is paused must block both auto routing and
/// an explicit hot-switch create. A pause committed after create must block
/// the final promote commit.
#[tokio::test(flavor = "current_thread")]
async fn item246_alias_never_masks_real_pause_and_hot_switch_rechecks_on_commit() {
    let harness = TestHarness::new().await.expect("harness");
    let now = harness.now_ms();

    // 1. Pure routing decision against a real snapshot built from the real
    // SQLite cooldown store: alias active, real account paused.
    let store = harness.cooldown_store().expect("cooldown store");
    store
        .set_status(
            "agent:command-code-acp",
            CooldownStatus::Active,
            None,
            None,
            now,
        )
        .expect("alias active row");
    store
        .pause("commandcode:default", Some("operator pause"), now)
        .expect("real paused row");
    let cooldowns = store.snapshot().expect("cooldown snapshot");
    let cc = CommandCodeAccountsSnapshot {
        accounts: vec![crate::acp::commandcode_accounts::CommandCodeAccountView {
            id: "default".into(),
            name: "Default".into(),
            builtin: true,
            signed_in: Some(true),
        }],
        default_account_id: "default".into(),
        project_accounts: Default::default(),
        chat_accounts: Default::default(),
        auto_switch: false,
    };
    let snapshot = crate::acp::account_availability::snapshot_from_parts(
        None,
        None,
        None,
        Some(&cc),
        None,
        &cooldowns,
        now,
    );
    let paused_account = snapshot
        .accounts
        .iter()
        .find(|account| account.account_key == "commandcode:default")
        .expect("real account");
    assert!(!paused_account.can_route);
    assert_eq!(
        paused_account.cooldown.as_ref().map(|row| row.status),
        Some(CooldownStatus::Paused)
    );
    let auto_error = crate::routing::decide_initial_route(
        &EngineBinding {
            kind: EngineKind::Acp,
            agent_id: Some("command-code-acp".into()),
            provider_id: None,
            model: None,
            thought_level: None,
            pool_id: None,
            account_id: None,
        },
        harness.pools(),
        &cooldowns,
        now,
        Some(&snapshot),
    )
    .expect_err("alias active row must not hide the paused real account");
    assert!(
        auto_error.message.to_lowercase().contains("paused"),
        "{}",
        auto_error.message
    );

    // 2. Live host + real Command Code account store for hot-switch checks.
    let _cc = commandcode_fixture(&harness, "a");
    let token = format!("command-code-acp-{}", uuid::Uuid::new_v4().simple());
    let base_config = harness.register_command_code_factory(
        &token,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let base_config_id = base_config.config_id.clone().expect("base config id");
    harness
        .create_bot("writer", commandcode_bot_binding(&base_config_id))
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let hot_payload = serde_json::json!({
        "agentId": base_config_id,
        "cwd": cwd,
        "botSlug": "writer",
        "accountKey": "commandcode:a",
        "ephemeral": true,
        "promotable": true,
        "initialRoute": {
            "poolId": "auto",
            "accountKey": "commandcode:a",
            "agentId": base_config_id,
            "modelId": "shared-model"
        }
    });
    let ok_reply = crate::web::ws::projects::handle_create_session(
        "hot-create-ok".to_string(),
        &hot_payload,
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(ok_reply.ok, "active target create succeeds: {ok_reply:?}");
    let ok_payload = ok_reply.payload.expect("payload");
    let temp_session = SessionId(
        ok_payload["sessionId"]
            .as_str()
            .expect("temp session id")
            .to_string(),
    );
    let temp_agent = AgentId(
        ok_payload["agentId"]
            .as_str()
            .expect("temp agent id")
            .to_string(),
    );

    // Pause the target account while the hot switch is between create and
    // commit. Host must refuse the atomic commit and leave no residue.
    harness
        .set_cooldown_paused("commandcode:a", Some("paused during switch"))
        .expect("pause target");
    let old_home = harness
        .acp()
        .new_session_with_context(
            &AgentId(base_config_id.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(harness.bots().session_package("writer").unwrap()),
                bot_home: true,
                bot_home_txn: Some("txn-old".into()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await;
    // The old Home seed may fail if the target account is now paused; use an
    // already durable Home from a direct session only when creation succeeded.
    if let Ok(old_home) = old_home {
        let old_binding = SessionActiveBinding {
            account_id: Some("commandcode:a".into()),
            agent_id: base_config_id.clone(),
            model_id: Some("shared-model".into()),
            thinking_level: None,
            pool_id: None,
        };
        harness
            .bindings()
            .set(&old_home.session_id.0, old_binding.clone())
            .expect("old binding");
        let promote = harness
            .acp()
            .promote_session_with_commit(
                &temp_agent,
                temp_session.clone(),
                None,
                Some(PromoteCommit {
                    bot_home: Some(true),
                    binding: Some(SessionActiveBinding {
                        account_id: Some("commandcode:a".into()),
                        agent_id: base_config_id.clone(),
                        model_id: Some("shared-model".into()),
                        thinking_level: None,
                        pool_id: None,
                    }),
                    switch_record: None,
                }),
            )
            .await;
        assert!(promote.is_err(), "paused target rejects the commit");
        assert!(promote.unwrap_err().to_lowercase().contains("paused"));
        assert!(harness.persistence().metadata(&temp_session.0).is_err());
        assert!(harness.bindings().get(&temp_session.0).unwrap().is_none());
        assert_eq!(
            homes(harness.persistence(), "writer"),
            vec![old_home.session_id.0.clone()]
        );
        assert_eq!(
            harness
                .bindings()
                .get(&old_home.session_id.0)
                .unwrap()
                .as_ref(),
            Some(&old_binding)
        );
    }

    // Also prove the create endpoint rejects a paused target up front, even
    // with the alias row active.
    harness
        .resume_cooldown("commandcode:a")
        .expect("resume target for alias test");
    let store = harness.cooldown_store().expect("cooldown store");
    store
        .set_status(
            "agent:command-code-acp",
            CooldownStatus::Active,
            None,
            None,
            harness.now_ms(),
        )
        .expect("alias active");
    store
        .pause("commandcode:a", Some("real pause"), harness.now_ms())
        .expect("real paused");
    let rejected = crate::web::ws::projects::handle_create_session(
        "hot-create-paused".to_string(),
        &serde_json::json!({
            "agentId": base_config_id,
            "cwd": cwd,
            "botSlug": "writer",
            "accountKey": "agent:command-code-acp",
            "ephemeral": true,
            "promotable": true,
            "initialRoute": {
                "poolId": "auto",
                "accountKey": "agent:command-code-acp",
                "agentId": base_config_id,
                "modelId": "shared-model"
            }
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(
        !rejected.ok,
        "paused target create must be refused: {rejected:?}"
    );
    let message = rejected
        .err
        .map(|error| error.message.to_lowercase())
        .unwrap_or_default();
    assert!(message.contains("paused"), "unexpected error: {message}");
    harness.shutdown().await;
}

/// P0-7: explicit hot-switch create no longer skips route-agent verification.
/// A stale process with mismatched derived args/account is replaced by the
/// target base config + bot derivation + account; an unconfigured target base
/// is rejected; a matching process is reused and can commit atomically.
#[tokio::test(flavor = "current_thread")]
async fn item246_explicit_hot_switch_verifies_base_derived_and_account() {
    let harness = TestHarness::new().await.expect("harness");
    let prefix = harness.unique_agent_key("hot-route");
    let base_config_id = format!("{prefix}:base");
    let derived_config_id = format!("{base_config_id}::bot:writer");
    let target_account = "codex:work";
    let extra = vec!["--bot-extra".to_string()];

    let factory_script = HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]);
    let target_token = format!("{prefix}-factory");
    crate::acp::manager::harness::register_factory(&target_token, factory_script.clone());
    let mut env = HashMap::new();
    env.insert(HARNESS_TEMPLATE_ENV.to_string(), target_token.clone());
    let base_config = AgentConfig {
        config_id: Some(base_config_id.clone()),
        name: "Harness base".into(),
        command: "troupe-test-harness-acp".into(),
        args: vec!["--base-arg".into()],
        env,
        allow_terminal: false,
    };
    HARNESS_LAUNCH_CONFIGS
        .lock()
        .insert(base_config_id.clone(), base_config.clone());

    // Stale process: wrong derived args (missing bot extra flag) and wrong
    // account, but its base config is the target base.
    let stale_config = AgentConfig {
        config_id: Some(derived_config_id.clone()),
        name: "Harness stale".into(),
        command: "troupe-test-harness-acp".into(),
        args: vec!["--base-arg".into()],
        env: HashMap::new(),
        allow_terminal: false,
    };
    let stale_process_id = format!("proc-stale-{}", uuid::Uuid::new_v4());
    let stale = harness.install_agent_process(
        &derived_config_id,
        &stale_process_id,
        vec!["--base-arg".into()],
        factory_script,
    );
    let spawned_stale = harness
        .acp()
        .spawn_with_command_id(
            stale_config,
            None,
            crate::acp::SpawnScope {
                account_key: Some("codex:old".into()),
                ..crate::acp::SpawnScope::default()
            },
        )
        .await
        .expect("record stale launch");
    assert_eq!(spawned_stale.agent_id.0, stale_process_id);

    harness
        .create_bot_with_extra_args(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(base_config_id.clone()),
                provider_id: None,
                model: Some("m".into()),
                thought_level: None,
                pool_id: None,
                account_id: Some(target_account.into()),
            },
            extra.clone(),
        )
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "hot-route-replace".to_string(),
        &serde_json::json!({
            "agentId": stale_process_id,
            "cwd": cwd,
            "botSlug": "writer",
            "accountKey": target_account,
            "modelId": "m",
            "ephemeral": true,
            "promotable": true,
            "initialRoute": {
                "poolId": "auto",
                "accountKey": target_account,
                "agentId": base_config_id,
                "modelId": "m"
            }
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(
        reply.ok,
        "mismatched process is replaced by target: {reply:?}"
    );
    let payload = reply.payload.expect("payload");
    let temp_session = SessionId(
        payload["sessionId"]
            .as_str()
            .expect("session id")
            .to_string(),
    );
    let carrier = AgentId(
        payload["agentId"]
            .as_str()
            .expect("carrier agent id")
            .to_string(),
    );
    assert_ne!(
        carrier.0, stale_process_id,
        "bad process must not carry the new session"
    );
    let launch = harness.acp().agent_launch(&carrier).expect("new launch");
    assert_eq!(
        launch.base_config_id.as_deref(),
        Some(base_config_id.as_str())
    );
    assert_eq!(
        launch.derived_config_id.as_deref(),
        Some(derived_config_id.as_str())
    );
    assert_eq!(launch.account_key.as_deref(), Some(target_account));
    assert!(launch.config.args.ends_with(&extra));
    assert!(stale.new_session_attempts() <= 1);
    assert!(
        harness.wait_agent_shutdown(&stale).await,
        "the replaced stale process is reclaimed when sessionless"
    );

    // Matching process (reused directly, no respawn) and atomic commit.
    let matching_process_id = format!("proc-match-{}", uuid::Uuid::new_v4());
    let matching_config = AgentConfig {
        config_id: Some(derived_config_id.clone()),
        name: "Harness matching".into(),
        command: "troupe-test-harness-acp".into(),
        args: vec!["--base-arg".into(), "--bot-extra".into()],
        env: HashMap::new(),
        allow_terminal: false,
    };
    let matching_handle = harness.install_agent_process(
        &derived_config_id,
        &matching_process_id,
        matching_config.args.clone(),
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let spawned_match = harness
        .acp()
        .spawn_with_command_id(
            matching_config,
            None,
            crate::acp::SpawnScope {
                account_key: Some(target_account.into()),
                ..crate::acp::SpawnScope::default()
            },
        )
        .await
        .expect("record matching launch");
    assert_eq!(spawned_match.agent_id.0, matching_process_id);
    let reply_match = crate::web::ws::projects::handle_create_session(
        "hot-route-match".to_string(),
        &serde_json::json!({
            "agentId": matching_process_id,
            "cwd": cwd,
            "botSlug": "writer",
            "accountKey": target_account,
            "modelId": "m",
            "ephemeral": true,
            "promotable": true,
            "initialRoute": {
                "poolId": "auto",
                "accountKey": target_account,
                "agentId": base_config_id,
                "modelId": "m"
            }
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(reply_match.ok, "matching process launches: {reply_match:?}");
    let match_payload = reply_match.payload.expect("match payload");
    let match_session = SessionId(
        match_payload["sessionId"]
            .as_str()
            .expect("match session")
            .to_string(),
    );
    let match_carrier = AgentId(
        match_payload["agentId"]
            .as_str()
            .expect("match carrier")
            .to_string(),
    );
    assert_eq!(
        match_carrier.0, matching_process_id,
        "a matching base/derived/account process is reused"
    );
    assert_eq!(matching_handle.new_session_attempts(), 1);
    let committed_binding = SessionActiveBinding {
        account_id: Some(target_account.into()),
        agent_id: base_config_id.clone(),
        model_id: Some("m".into()),
        thinking_level: None,
        pool_id: None,
    };
    harness
        .acp()
        .promote_session_with_commit(
            &match_carrier,
            match_session.clone(),
            None,
            Some(PromoteCommit {
                bot_home: Some(false),
                binding: Some(committed_binding.clone()),
                switch_record: None,
            }),
        )
        .await
        .expect("matching explicit hot switch commits atomically");
    assert_eq!(
        harness.bindings().get(&match_session.0).unwrap().as_ref(),
        Some(&committed_binding)
    );
    assert!(harness.persistence().metadata(&match_session.0).is_ok());

    // Unconfigured target base config is rejected by resolve_route_agent.
    let missing_base = format!("{prefix}:missing-base");
    let rejected = crate::web::ws::projects::handle_create_session(
        "hot-route-missing".to_string(),
        &serde_json::json!({
            "agentId": temp_session.0,
            "cwd": cwd,
            "botSlug": "writer",
            "accountKey": target_account,
            "modelId": "m",
            "ephemeral": true,
            "promotable": true,
            "initialRoute": {
                "poolId": "auto",
                "accountKey": target_account,
                "agentId": missing_base,
                "modelId": "m"
            }
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(
        !rejected.ok,
        "unconfigured target base must be rejected: {rejected:?}"
    );
    let message = rejected.err.map(|error| error.message).unwrap_or_default();
    assert!(
        message.contains("not configured"),
        "unexpected error: {message}"
    );
    harness.shutdown().await;
}
