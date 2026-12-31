//! Item #249 regressions on the real headless harness:
//! - legacy slot aliases (`agent:<config>`) never drift through spawn,
//!   promote or background 429 switches;
//! - promote rejects a binding that drifted from the temporary session's
//!   actually-carried canonical account;
//! - the commit critical section re-reads SQLite cooldown state after the
//!   registration lock is acquired;
//! - derived Bot configs (`::bot:<slug>`) still run managed provider
//!   isolation, and an unmanaged result refuses a requested account;
//! - open-stage `session not found` reroutes to Home B and reclaims the
//!   sessionless process A immediately.

use std::collections::HashMap;
use std::fs;
use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::acp::manager::{PromoteCommit, SpawnScope};
use crate::acp::session_persistence::{AgentSwitchRecord, BotSessionKind, SessionPersistence};
use crate::acp::AgentId;
use crate::bots::mail::{MailStatus, MailStore};
use crate::bots::EngineKind;
use crate::host_credentials::{install_test_backend, CredentialBackend, MockBackend};
use crate::routing::{ModelPoolRetryPolicy, ModelPoolSlot, SessionActiveBinding};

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

struct CommandCodeFixture {
    _creds: crate::host_credentials::TestGuard,
    _state: crate::acp::commandcode_accounts::StateDirTestGuard,
}

fn commandcode_fixture(harness: &TestHarness, default_id: &str) -> CommandCodeFixture {
    let backend = Arc::new(MockBackend::new());
    let creds = install_test_backend(
        "com.trellis-studio.app.item249-tests",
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

async fn create_ws_session(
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

fn reply_payload(reply: &crate::web::ws::WsReply, what: &str) -> serde_json::Value {
    assert!(reply.ok, "{what} failed: {reply:?}");
    reply.payload.clone().expect("reply payload")
}

async fn new_bot_chat_session(
    harness: &TestHarness,
    slug: &str,
    agent_key: &str,
    home: bool,
) -> String {
    let package = harness
        .bots()
        .session_package(slug)
        .expect("bot package");
    let cwd = bot_folder(harness, slug);
    let outcome = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.to_string()),
            cwd,
            Vec::new(),
            SessionCreationContext {
                bot: Some(package),
                bot_home: home,
                bot_home_txn: home.then(|| "item249-old-home".to_string()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("seed bot chat");
    outcome.session_id.0
}

fn bot_binding(
    pool_id: &str,
    account: &str,
    agent_key: &str,
    model: &str,
    thought_level: Option<&str>,
) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: Some(model.to_string()),
        thought_level: thought_level.map(str::to_string),
        pool_id: Some(pool_id.to_string()),
        account_id: Some(account.to_string()),
    }
}

fn old_binding(agent_key: &str) -> SessionActiveBinding {
    SessionActiveBinding {
        account_id: Some("acct-old".into()),
        agent_id: agent_key.to_string(),
        model_id: Some("model-old".into()),
        thinking_level: None,
        pool_id: None,
    }
}

fn submit_reply_receipt(
    harness: &TestHarness,
    dispatch: &Arc<BotDispatch>,
    from_bot: &str,
    to_bot: &str,
    origin_session_id: Option<&str>,
    subject: &str,
) -> String {
    let original = dispatch
        .mail_store()
        .create_from_bot(
            to_bot,
            SendMailRequest {
                to_bot_slug: from_bot.to_string(),
                msg_type: MailMessageType::Handoff,
                subject: format!("original {subject}"),
                body: format!("Original task: {subject}"),
                item_id: None,
                thread_id: None,
                worktree_path: None,
                diff_only: false,
                chat: None,
                request_id: None,
            },
            harness.now_ms(),
        )
        .expect("create original mail");
    dispatch
        .submit_reply(
            from_bot,
            &original.id,
            "receipt body",
            origin_session_id,
            harness.now_ms(),
        )
        .expect("submit reply receipt")
        .mail
        .id
}

/// P0-1: an alias hot switch creates its temporary session on canonical A.
/// After the default switches to B, a drifted commit requesting B is rejected
/// with zero Home/binding/marker writes; a canonical A commit still succeeds
/// without the host reselecting the new default B.
#[tokio::test(flavor = "current_thread")]
async fn item249_hot_switch_rejects_account_drift_and_keeps_carried_canonical_account() {
    let harness = TestHarness::new().await.expect("harness");
    let _cc = commandcode_fixture(&harness, "a");
    let token = format!("command-code-acp-{}", uuid::Uuid::new_v4().simple());
    let base_config = harness.register_command_code_factory(
        &token,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete; 4]),
    );
    let base_config_id = base_config.config_id.clone().expect("base config id");
    harness
        .create_bot("writer", commandcode_bot_binding(&base_config_id))
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());

    // Seed the old Home from the real route decision (canonical A).
    let old_payload = reply_payload(
        &create_ws_session(
            &harness,
            &registry,
            "item249-old-home",
            serde_json::json!({
                "agentId": base_config_id,
                "cwd": cwd,
                "botSlug": "writer",
                "botHome": true
            }),
        )
        .await,
        "old home create",
    );
    let old_session = old_payload["sessionId"]
        .as_str()
        .expect("old session id")
        .to_string();
    let old_saved_binding = harness
        .bindings()
        .get(&old_session)
        .expect("read old binding")
        .expect("old binding persisted");
    assert_eq!(
        old_saved_binding.account_id.as_deref(),
        Some("commandcode:a")
    );

    // A hot switch submitted through the legacy `agent:command-code-acp` alias
    // must canonicalize to A for spawn, session/new and its binding.
    let alias_payload = serde_json::json!({
        "agentId": base_config_id,
        "cwd": cwd,
        "botSlug": "writer",
        "accountKey": "agent:command-code-acp",
        "modelId": "shared-model",
        "ephemeral": true,
        "promotable": true,
        "initialRoute": {
            "poolId": "auto",
            "accountKey": "agent:command-code-acp",
            "agentId": base_config_id,
            "modelId": "shared-model"
        }
    });
    let temp_payload = reply_payload(
        &create_ws_session(&harness, &registry, "item249-temp-drift", alias_payload.clone())
            .await,
        "alias hot switch temp create",
    );
    let temp_session = SessionId(
        temp_payload["sessionId"]
            .as_str()
            .expect("temp session id")
            .to_string(),
    );
    let temp_carrier = AgentId(
        temp_payload["agentId"]
            .as_str()
            .expect("temp carrier id")
            .to_string(),
    );
    let temp_launch = harness
        .acp()
        .agent_launch(&temp_carrier)
        .expect("temp carrier launch");
    assert_eq!(
        temp_launch.account_key.as_deref(),
        Some("commandcode:a"),
        "the spawned carrier must carry canonical A, never the raw alias"
    );
    assert!(harness.persistence().metadata(&temp_session.0).is_err());
    assert!(harness
        .bindings()
        .get(&temp_session.0)
        .expect("temp binding read")
        .is_none());

    // Second temporary session from the same alias before the default moves;
    // it will commit with its canonical A binding after the default is B.
    let ok_payload = reply_payload(
        &create_ws_session(
            &harness,
            &registry,
            "item249-temp-ok",
            serde_json::json!({
                "agentId": base_config_id,
                "cwd": cwd,
                "botSlug": "writer",
                "accountKey": "agent:command-code-acp",
                "modelId": "shared-model",
                "ephemeral": true,
                "promotable": true,
                "initialRoute": {
                    "poolId": "auto",
                    "accountKey": "agent:command-code-acp",
                    "agentId": base_config_id,
                    "modelId": "shared-model"
                }
            }),
        )
        .await,
        "second alias temp create",
    );
    let ok_session = SessionId(
        ok_payload["sessionId"]
            .as_str()
            .expect("second temp session id")
            .to_string(),
    );
    let ok_carrier = AgentId(
        ok_payload["agentId"]
            .as_str()
            .expect("second temp carrier id")
            .to_string(),
    );

    // Default switches A -> B while both temporary sessions actually run on A.
    crate::acp::commandcode_accounts::set_default("b").expect("switch default to B");

    let drift_binding = SessionActiveBinding {
        account_id: Some("commandcode:b".into()),
        agent_id: base_config_id.clone(),
        model_id: Some("shared-model".into()),
        thinking_level: None,
        pool_id: None,
    };
    let drift = harness
        .acp()
        .promote_session_with_commit(
            &temp_carrier,
            temp_session.clone(),
            None,
            Some(PromoteCommit {
                bot_home: Some(true),
                binding: Some(drift_binding),
                // The rejection must happen before any marker write; the
                // harness has no WS seq authority for marker persistence.
                switch_record: None,
            }),
        )
        .await;
    let drift_error = drift.expect_err("drifted binding must be rejected");
    assert!(
        drift_error.contains("ROUTE_TARGET_MISMATCH")
            || drift_error.contains("ROUTE_TARGET_UNAVAILABLE"),
        "unexpected drift error: {drift_error}"
    );
    assert!(harness.persistence().metadata(&temp_session.0).is_err());
    assert!(harness
        .bindings()
        .get(&temp_session.0)
        .expect("temp binding read")
        .is_none());
    assert_eq!(
        homes(harness.persistence(), "writer"),
        vec![old_session.clone()],
        "rejected commit leaves the old Home untouched"
    );
    assert_eq!(
        harness
            .bindings()
            .get(&old_session)
            .expect("old binding read")
            .as_ref(),
        Some(&old_saved_binding)
    );
    assert_eq!(
        harness.events().count_type("acp:agent_switch"),
        0,
        "rejected commit writes no switch marker"
    );

    // The canonical A binding matches the carried account and commits even
    // though the Bot default is now B (no default-account reselect rewrite).
    let canonical_binding = SessionActiveBinding {
        account_id: Some("commandcode:a".into()),
        agent_id: base_config_id.clone(),
        model_id: Some("shared-model".into()),
        thinking_level: None,
        pool_id: None,
    };
    let committed = harness
        .acp()
        .promote_session_with_commit(
            &ok_carrier,
            ok_session.clone(),
            None,
            Some(PromoteCommit {
                bot_home: Some(true),
                binding: Some(canonical_binding.clone()),
                switch_record: None,
            }),
        )
        .await
        .expect("canonical carried account commits even after default moved");
    assert_eq!(committed, Some(canonical_binding));
    assert_eq!(
        harness
            .bindings()
            .get(&ok_session.0)
            .expect("committed binding read")
            .as_ref(),
        Some(&SessionActiveBinding {
            account_id: Some("commandcode:a".into()),
            agent_id: base_config_id.clone(),
            model_id: Some("shared-model".into()),
            thinking_level: None,
            pool_id: None,
        })
    );
    assert_eq!(homes(harness.persistence(), "writer"), vec![ok_session.0.clone()]);
    assert!(harness.persistence().metadata(&ok_session.0).is_ok());
    harness.shutdown().await;
}

/// P0-1: a legacy `agent:command-code-acp` pool slot cold-starts with the
/// canonical real account, and a 429 switch onto that slot canonicalizes both
/// the planned slot and the dispatch route override so no
/// `COMMAND_CODE_ACCOUNT_REQUIRED` occurs.
#[tokio::test(flavor = "current_thread")]
async fn item249_legacy_alias_cold_start_and_429_switch_resolve_real_account() {
    let harness = TestHarness::new().await.expect("harness");
    let _cc = commandcode_fixture(&harness, "b");
    let token = format!("command-code-acp-cold-{}", uuid::Uuid::new_v4().simple());
    let base_config = harness.register_command_code_factory(
        &token,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete; 4]),
    );
    let base_config_id = base_config.config_id.clone().expect("base config id");

    // 1. Cold start: the bot's pool has a legacy alias slot; create_session
    // canonicalizes it to the default real account B for spawn + binding.
    let pool = harness
        .create_pool(
            "Legacy cold pool",
            vec![slot(
                "agent:command-code-acp",
                &base_config_id,
                "shared-model",
                None,
            )],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(
                &pool.id,
                "agent:command-code-acp",
                &base_config_id,
                "shared-model",
                None,
            ),
        )
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let payload = reply_payload(
        &create_ws_session(
            &harness,
            &registry,
            "item249-cold-alias",
            serde_json::json!({
                "agentId": base_config_id,
                "cwd": cwd,
                "botSlug": "writer"
            }),
        )
        .await,
        "cold alias session create",
    );
    let cold_session = payload["sessionId"]
        .as_str()
        .expect("cold session id")
        .to_string();
    let cold_carrier = AgentId(
        payload["agentId"]
            .as_str()
            .expect("cold carrier id")
            .to_string(),
    );
    let cold_binding = harness
        .bindings()
        .get(&cold_session)
        .expect("cold binding read")
        .expect("cold binding persisted");
    assert_eq!(cold_binding.account_id.as_deref(), Some("commandcode:b"));
    assert_eq!(
        harness
            .acp()
            .agent_launch(&cold_carrier)
            .expect("cold launch")
            .account_key
            .as_deref(),
        Some("commandcode:b")
    );

    // Real account snapshot built from the real Command Code store on this
    // thread (the test credential backend is thread-local) + real cooldowns.
    let commandcode = crate::acp::commandcode_accounts::snapshot();
    assert!(
        commandcode
            .accounts
            .iter()
            .any(|account| account.id == "b" && account.signed_in == Some(true)),
        "fixture must expose signed-in account b: {commandcode:?}"
    );
    let cooldowns = harness
        .cooldown_store()
        .expect("cooldown store")
        .snapshot()
        .expect("cooldown snapshot");
    let snapshot = crate::acp::account_availability::snapshot_from_parts(
        None,
        None,
        None,
        Some(&commandcode),
        None,
        &cooldowns,
        harness.now_ms(),
    );

    // 2. A 429 failure on account A in a pool whose second slot still carries
    // the legacy alias canonicalizes the planned switch slot.
    let token_a = format!("command-code-acp-a-{}", uuid::Uuid::new_v4().simple());
    let token_b = format!("command-code-acp-b-{}", uuid::Uuid::new_v4().simple());
    let config_a = harness.register_command_code_factory(
        &token_a,
        HarnessAgentScript::new()
            .turns(vec![HarnessTurn::quota_exhausted("account A limit")]),
    );
    let config_b = harness.register_command_code_factory(
        &token_b,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let agent_a = config_a.config_id.clone().expect("agent A id");
    let agent_b = config_b.config_id.clone().expect("agent B id");
    let switch_pool = harness
        .create_pool(
            "Legacy 429 pool",
            vec![
                slot("commandcode:a", &agent_a, "shared-model", None),
                slot(
                    "agent:command-code-acp",
                    &agent_b,
                    "shared-model",
                    None,
                ),
            ],
            retry_policy(60),
        )
        .expect("switch pool");
    harness
        .create_bot(
            "switcher",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_a.clone()),
                provider_id: None,
                model: Some("shared-model".into()),
                thought_level: None,
                pool_id: Some(switch_pool.id.clone()),
                account_id: None,
            },
        )
        .expect("switcher");
    bot_folder(&harness, "switcher");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    let pools = crate::routing::ModelPools::new(harness.data_dir());
    let plan = crate::routing::failure::record_and_plan_with_accounts(
        &pools,
        &harness.cooldown_store().expect("cooldown store"),
        &switch_pool.id,
        Some("commandcode:a"),
        crate::routing::FailureClass::QuotaExhausted,
        harness.now_ms(),
        false,
        Some(&snapshot),
    )
    .expect("429 plan");
    let crate::routing::FailurePlan::Switch {
        slot: planned_slot, ..
    } = plan
    else {
        panic!("expected a switch plan, got {plan:?}");
    };
    assert_eq!(
        planned_slot.account_id, "commandcode:b",
        "the planned legacy-alias slot must canonicalize to real default B"
    );

    // 3. Dispatch resolves a raw legacy route_override (as built from an old
    // alias slot) against the snapshot; it returns canonical B and never
    // hands an `agent:` alias to launch/binding.
    let dispatch = harness.dispatch().expect("dispatch");
    let bot_package = harness
        .bots()
        .session_package("switcher")
        .expect("switcher package");
    let raw_slot = slot(
        "agent:command-code-acp",
        &agent_b,
        "shared-model",
        None,
    );
    let raw_override = crate::routing::InitialRouteDecision::from_slot(&switch_pool.id, &raw_slot);
    assert_eq!(
        raw_override.account_key.as_deref(),
        Some("agent:command-code-acp")
    );
    let resolved = dispatch
        .dispatch_route_decision_for_test(
            &bot_package,
            None,
            Some(raw_override.clone()),
            Some(&snapshot),
            harness.now_ms(),
        )
        .expect("legacy alias route override resolves");
    assert_eq!(resolved.account_key.as_deref(), Some("commandcode:b"));
    assert_eq!(resolved.agent_id.as_deref(), Some(agent_b.as_str()));
    assert_eq!(resolved.model_id.as_deref(), Some("shared-model"));
    assert_eq!(resolved.pool_id, switch_pool.id);
    let unresolved = dispatch
        .dispatch_route_decision_for_test(
            &bot_package,
            None,
            Some(raw_override),
            None,
            harness.now_ms(),
        )
        .expect_err("unresolved alias route override must be rejected, not returned raw");
    assert!(
        unresolved.message.contains("could not be canonicalized"),
        "{}",
        unresolved.message
    );

    // 4. The canonical decision prepares the Command Code spawn with the real
    // account (no COMMAND_CODE_ACCOUNT_REQUIRED), while the raw alias would
    // have been refused by the explicit-account guard.
    let mut launch_config = config_b.clone();
    let scope = crate::acp::manager::SpawnScope {
        account_key: resolved.account_key.clone(),
        ..SpawnScope::default()
    };
    let (_ready, _claude, _codex, _antigravity) = harness
        .acp()
        .prepare_spawn_config(&mut launch_config, &scope)
        .await
        .expect("canonical alias route must prepare the Command Code spawn");
    assert_eq!(
        launch_config
            .env
            .get("COMMAND_CODE_API_KEY")
            .map(String::as_str),
        Some("key-b")
    );
    let mut raw_config = config_b.clone();
    let raw_scope = crate::acp::manager::SpawnScope {
        account_key: Some("agent:command-code-acp".into()),
        ..SpawnScope::default()
    };
    let raw_error = harness
        .acp()
        .prepare_spawn_config(&mut raw_config, &raw_scope)
        .await
        .expect_err("raw legacy alias cannot select a Command Code account");
    assert!(
        raw_error.contains("COMMAND_CODE_ACCOUNT_REQUIRED"),
        "unexpected raw-alias error: {raw_error}"
    );

    // 5. The planned slot override goes through the same canonical path.
    let planned_override =
        crate::routing::InitialRouteDecision::from_slot(&switch_pool.id, &planned_slot);
    let planned_resolved = dispatch
        .dispatch_route_decision_for_test(
            &bot_package,
            None,
            Some(planned_override),
            Some(&snapshot),
            harness.now_ms(),
        )
        .expect("planned override resolves");
    assert_eq!(
        planned_resolved.account_key.as_deref(),
        Some("commandcode:b")
    );
    drop(dispatch);
    harness.shutdown().await;
}
/// P0-6: while promote waits for the registration lock, a pause written to
/// SQLite must be seen by the commit critical section and abort with zero
/// Home/binding/marker changes.
#[tokio::test(flavor = "current_thread")]
async fn item249_commit_rechecks_sqlite_cooldown_inside_registration_lock() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("item249-lock");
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
        .expect("writer");
    let package = harness.bots().session_package("writer").expect("package");
    let cwd = bot_folder(&harness, "writer");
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
                account_key: Some("codex:work".into()),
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
                account_key: Some("codex:work".into()),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("temp target");
    let carrier = temp
        .agent_id
        .clone()
        .unwrap_or_else(|| AgentId(agent_key.clone()));

    // Hold the host registration lock so promote blocks after its outer
    // validation but before the commit critical section.
    let guard = harness.persistence().registration_guard().await;
    let acp_promote = Arc::clone(harness.acp());
    let agent_promote = carrier.clone();
    let temp_promote = temp.session_id.clone();
    let temp_id = temp.session_id.0.clone();
    let old_id = old_home.session_id.0.clone();
    let promote_key = agent_key.clone();
    let promote = tokio::spawn(async move {
        acp_promote
            .promote_session_with_commit(
                &agent_promote,
                temp_promote,
                None,
                Some(PromoteCommit {
                    bot_home: Some(true),
                    binding: Some(SessionActiveBinding {
                        account_id: Some("codex:work".into()),
                        agent_id: promote_key.clone(),
                        model_id: Some("m".into()),
                        thinking_level: None,
                        pool_id: None,
                    }),
                    switch_record: Some(AgentSwitchRecord {
                        session_id: old_id,
                        from_config_id: promote_key.clone(),
                        to_config_id: promote_key,
                        new_session_id: temp_id,
                        summary_text: "handoff".into(),
                    }),
                }),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        !promote.is_finished(),
        "promote must wait for the held registration lock"
    );
    harness
        .set_cooldown_paused("codex:work", Some("paused while waiting for lock"))
        .expect("pause target while waiting");
    drop(guard);
    let outcome = promote.await.expect("join promote");
    let error = outcome.expect_err("paused account must reject the commit");
    assert!(
        error.to_lowercase().contains("paused"),
        "unexpected error: {error}"
    );
    assert!(harness.persistence().metadata(&temp.session_id.0).is_err());
    assert!(harness
        .bindings()
        .get(&temp.session_id.0)
        .expect("temp binding read")
        .is_none());
    assert_eq!(
        homes(harness.persistence(), "writer"),
        vec![old_home.session_id.0.clone()]
    );
    assert_eq!(
        harness
            .bindings()
            .get(&old_home.session_id.0)
            .expect("old binding read")
            .as_ref(),
        Some(&old_binding)
    );
    assert_eq!(harness.events().count_type("acp:agent_switch"), 0);
    harness.shutdown().await;
}

/// P0-7: real `prepare_spawn_config` with derived Bot config ids and non-empty
/// extra args keeps managed Codex/Antigravity isolation, and an Unmanaged
/// result for a requested managed account refuses to launch.
#[tokio::test(flavor = "current_thread")]
async fn item249_prepare_spawn_config_isolates_derived_bot_configs_and_rejects_unmanaged() {
    let root = tempfile::tempdir().expect("temp dir");
    let codex_state = root.path().join("codex-state");
    let antigravity_state = root.path().join("antigravity-state");
    let codex =
        crate::acp::codex_agent::CodexAgentService::with_logins_for_test(&codex_state, &[]);
    let antigravity =
        crate::acp::antigravity_agent::AntigravityAgentService::with_logins_for_test(
            &antigravity_state,
            &[],
        );
    let manager = crate::acp::manager::AcpManager::new(Vec::new())
        .with_test_host_account_agents(Arc::new(codex), Arc::new(antigravity));

    // 1. Host-derived codex config id from a Bot with extra_args.
    let mut codex_config = AgentConfig {
        trusted_base_config_id: Some(crate::acp::codex_agent::CODEX_ACP_CONFIG_ID.to_string()),
        config_id: Some(format!(
            "{}::bot:writer",
            crate::acp::codex_agent::CODEX_ACP_CONFIG_ID
        )),
        name: "Codex derived".into(),
        command: "fake-codex-cli".into(),
        args: vec!["--bot-extra".into()],
        env: HashMap::from([
            ("OPENAI_API_KEY".into(), "sk-should-strip".into()),
            ("CODEX_ACCESS_TOKEN".into(), "token-should-strip".into()),
        ]),
        allow_terminal: false,
    };
    let codex_scope = SpawnScope {
        account_key: Some("codex:work".into()),
        ..SpawnScope::default()
    };
    let (host_auth_ready, _claude, codex_auth, _ag_auth) = manager
        .prepare_spawn_config(&mut codex_config, &codex_scope)
        .await
        .expect("derived codex managed config prepares");
    assert!(codex_auth.applied(), "derived codex must be managed");
    assert!(host_auth_ready);
    let codex_home = codex_state.join("codex-accounts").join("default");
    assert_eq!(
        codex_config.env.get("CODEX_HOME").map(String::as_str),
        codex_home.to_str(),
        "derived config must receive the Trellis-managed Codex home"
    );
    assert!(codex_home.is_dir());
    assert!(!codex_config.env.contains_key("OPENAI_API_KEY"));
    assert!(!codex_config.env.contains_key("CODEX_ACCESS_TOKEN"));
    assert_eq!(
        codex_config
            .env
            .get("TERMUL_STRIP_CODEX_API_CREDENTIALS")
            .map(String::as_str),
        Some("1")
    );

    // 2. Host-derived antigravity config id from a Bot with extra_args.
    let mut antigravity_config = AgentConfig {
        trusted_base_config_id: Some(
            crate::acp::antigravity_agent::ANTIGRAVITY_ACP_CONFIG_ID.to_string(),
        ),
        config_id: Some(format!(
            "{}::bot:writer",
            crate::acp::antigravity_agent::ANTIGRAVITY_ACP_CONFIG_ID
        )),
        name: "Antigravity derived".into(),
        command: "agy_acp_server".into(),
        args: vec!["--bot-extra".into()],
        env: HashMap::from([
            ("GEMINI_API_KEY".into(), "gm-should-strip".into()),
            ("GOOGLE_API_KEY".into(), "goog-should-strip".into()),
        ]),
        allow_terminal: false,
    };
    let antigravity_scope = SpawnScope {
        account_key: Some("antigravity:work".into()),
        ..SpawnScope::default()
    };
    let (_ready, _claude, _codex_auth, antigravity_auth) = manager
        .prepare_spawn_config(&mut antigravity_config, &antigravity_scope)
        .await
        .expect("derived antigravity managed config prepares");
    assert!(
        antigravity_auth.applied(),
        "derived antigravity must be managed"
    );
    let antigravity_home = antigravity_state
        .join("antigravity-accounts")
        .join("default");
    assert_eq!(
        antigravity_config
            .env
            .get("GEMINI_HOME")
            .map(String::as_str),
        antigravity_home.to_str(),
        "derived config must receive the Trellis-managed Antigravity home"
    );
    assert!(antigravity_home.is_dir());
    assert!(!antigravity_config.env.contains_key("GEMINI_API_KEY"));
    assert!(!antigravity_config.env.contains_key("GOOGLE_API_KEY"));
    assert_eq!(
        antigravity_config
            .env
            .get("TERMUL_STRIP_ANTIGRAVITY_API_CREDENTIALS")
            .map(String::as_str),
        Some("1")
    );
    assert_eq!(
        antigravity_config
            .env
            .get("AGY_ACP_FORCE_FILE_STORAGE")
            .map(String::as_str),
        Some("1")
    );

    // 3. A requested managed account on an unrecognized config identity leaves
    // the managed layer Unmanaged and must refuse startup.
    let mut unmanaged_config = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("custom:codex-acp::bot:writer".into()),
        name: "Unmanaged derived".into(),
        command: "fake-codex-cli".into(),
        args: vec!["--bot-extra".into()],
        env: HashMap::from([("OPENAI_API_KEY".into(), "sk-must-not-launch".into())]),
        allow_terminal: false,
    };
    let unmanaged_error = manager
        .prepare_spawn_config(&mut unmanaged_config, &codex_scope)
        .await
        .expect_err("requested managed account on Unmanaged config must refuse launch");
    assert!(
        unmanaged_error.contains("MANAGED_ACCOUNT_ISOLATION_REQUIRED"),
        "unexpected error: {unmanaged_error}"
    );
    assert!(!unmanaged_config.env.contains_key("CODEX_HOME"));
    assert!(!unmanaged_config
        .env
        .contains_key("TERMUL_STRIP_CODEX_API_CREDENTIALS"));

    // 4. Anti-spoof: a hand-built `::bot:` config id with no host-trusted base
    // identity must NOT be truncated into the managed base id. It stays
    // Unmanaged and the requested managed account refuses to launch.
    let spoof_id = format!(
        "{}::bot:spoof",
        crate::acp::codex_agent::CODEX_ACP_CONFIG_ID
    );
    let mut spoofed_config = AgentConfig {
        trusted_base_config_id: None,
        config_id: Some(spoof_id.clone()),
        name: "Spoofed derived".into(),
        command: "fake-codex-cli".into(),
        args: vec!["--bot-extra".into()],
        env: HashMap::from([("OPENAI_API_KEY".into(), "sk-spoof".into())]),
        allow_terminal: false,
    };
    assert_eq!(
        spoofed_config.base_config_id(),
        Some(spoof_id.as_str()),
        "an untrusted ::bot: suffix must never be truncated to the managed base id"
    );
    let spoof_error = manager
        .prepare_spawn_config(&mut spoofed_config, &codex_scope)
        .await
        .expect_err("spoofed bot config id must be Unmanaged and refuse launch");
    assert!(
        spoof_error.contains("MANAGED_ACCOUNT_ISOLATION_REQUIRED"),
        "unexpected spoof error: {spoof_error}"
    );
    assert!(!spoofed_config.env.contains_key("CODEX_HOME"));
    assert!(!spoofed_config
        .env
        .contains_key("TERMUL_STRIP_CODEX_API_CREDENTIALS"));
}

/// P1-2: open-stage `session not found` reroutes to Home B and immediately
/// reclaims the sessionless process A while leaving B alive.
#[tokio::test(flavor = "current_thread")]
async fn item249_open_stage_session_not_found_reclaims_empty_agent_a_and_keeps_b() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_a_key = harness.unique_agent_key("item249-open-a");
    let agent_b_key = harness.unique_agent_key("item249-open-b");
    let agent_a = harness.install_agent(
        &agent_a_key,
        HarnessAgentScript::new()
            .model_config("model-a", &["model-a"], None, &[])
            .turns(vec![HarnessTurn::Complete]),
    );
    let agent_b = harness.install_agent(
        &agent_b_key,
        HarnessAgentScript::new()
            .model_config("model-b", &["model-b"], None, &[])
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool_a = harness
        .create_pool(
            "Open A",
            vec![slot("acct-open-a", &agent_a_key, "model-a", None)],
            retry_policy(60),
        )
        .expect("pool A");
    let pool_b = harness
        .create_pool(
            "Open B",
            vec![slot("acct-open-b", &agent_b_key, "model-b", None)],
            retry_policy(60),
        )
        .expect("pool B");
    harness
        .create_bot(
            "writer",
            bot_binding(
                &pool_a.id,
                "acct-open-a",
                &agent_a_key,
                "model-a",
                None,
            ),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    let home_b = new_bot_chat_session(&harness, "writer", &agent_b_key, true).await;
    let binding_b = SessionActiveBinding {
        account_id: Some("acct-open-b".into()),
        agent_id: agent_b_key.clone(),
        model_id: Some("model-b".into()),
        thinking_level: None,
        pool_id: Some(pool_b.id.clone()),
    };
    harness
        .bindings()
        .set(&home_b, binding_b.clone())
        .expect("home B binding");
    let chat_a = new_bot_chat_session(&harness, "writer", &agent_a_key, false).await;
    let mut binding_a = old_binding(&agent_a_key);
    binding_a.account_id = Some("acct-open-a".into());
    binding_a.agent_id = agent_a_key.clone();
    binding_a.model_id = Some("model-a".into());
    binding_a.pool_id = Some(pool_a.id.clone());
    harness
        .bindings()
        .set(&chat_a, binding_a.clone())
        .expect("chat A binding");
    // Remove A's only live session so the open-stage resume returns
    // `session not found` while the process remains alive with zero sessions.
    harness
        .acp()
        .close_session(&AgentId(agent_a_key.clone()), SessionId(chat_a.clone()))
        .await
        .expect("close live A session");

    let dispatch = harness.dispatch().expect("dispatch");
    let mail_id = submit_reply_receipt(
        &harness,
        &dispatch,
        "arch",
        "writer",
        Some(&chat_a),
        "reclaim A on open failure",
    );
    wait_until(
        || {
            (agent_b.prompt_count() >= 1
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0)
                || MailStore::open(harness.data_dir())
                    .ok()
                    .and_then(|store| store.get(&mail_id).ok().flatten())
                    .is_some_and(|mail| {
                        matches!(
                            mail.status,
                            MailStatus::Replied | MailStatus::Nacked | MailStatus::Cancelled
                        )
                    })
        },
        "open-stage stale chat to reroute and reclaim A",
    )
    .await;
    assert_eq!(agent_b.prompt_count(), 1, "Home B runs the retried turn");
    assert_eq!(agent_a.prompt_count(), 0, "stale chat A runs no prompt");
    assert!(
        harness.wait_agent_shutdown(&agent_a).await,
        "sessionless process A is reclaimed immediately"
    );
    assert!(
        !agent_b.is_shut_down(),
        "process B must remain alive for the committed Home session"
    );
    assert_eq!(
        harness.bindings().get(&home_b).expect("home binding read"),
        Some(binding_b),
        "Home B's binding is not overwritten"
    );
    drop(dispatch);
    harness.shutdown().await;
}
