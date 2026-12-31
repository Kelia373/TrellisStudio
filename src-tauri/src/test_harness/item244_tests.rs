//! Item #244 regressions on the real headless harness: cold-start dispatch
//! replay, OpenCode direct-provider bindings, host-verified target model and
//! thinking level, and pause bypass / atomic SQLite cooldown guards.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use super::*;
use crate::acp::api_providers::{
    ApiProviderKind, ApiProviders, SaveApiProviderRequest,
};
use crate::acp::session_persistence::{BotSessionKind, SessionPersistence};
use crate::bots::mail::{MailMessageType, MailStatus, MailStore, SendMailRequest};
use crate::bots::EngineKind;
use crate::routing::provider_cooldown::install_cooldown_upsert_hook_for_test;
use crate::routing::{
    handle_record_failure, CooldownStatus, ModelPoolRetryPolicy, ModelPoolSlot,
    RecordFailureRequest, SessionActiveBinding,
};
use crate::secrets::{SecretError, SecretService, SecretVault};
use crate::web::store::{StorePolicy, WebStore};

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

fn mail_status(harness: &TestHarness, mail_id: &str) -> MailStatus {
    MailStore::open(harness.data_dir())
        .expect("mail store")
        .get(mail_id)
        .expect("read mail")
        .expect("mail exists")
        .status
}

fn mail_terminal(harness: &TestHarness, mail_id: &str) -> bool {
    matches!(
        mail_status(harness, mail_id),
        MailStatus::Replied | MailStatus::Nacked | MailStatus::Cancelled
    )
}

fn bot_folder(harness: &TestHarness, slug: &str) -> String {
    let folder = harness
        .bots()
        .get(slug)
        .expect("bot view")
        .folder_path;
    std::fs::create_dir_all(&folder).expect("bot folder");
    folder
}

fn submit_chat_mail(
    harness: &TestHarness,
    dispatch: &Arc<BotDispatch>,
    to_bot: &str,
    chat: Option<&str>,
    subject: &str,
) -> String {
    dispatch
        .submit_mail(
            "arch",
            SendMailRequest {
                to_bot_slug: to_bot.to_string(),
                msg_type: MailMessageType::Handoff,
                subject: subject.to_string(),
                body: format!("Harness task: {subject}"),
                item_id: None,
                thread_id: None,
                worktree_path: None,
                diff_only: false,
                chat: chat.map(str::to_string),
                request_id: None,
            },
            harness.now_ms(),
        )
        .expect("submit mail")
        .mail
        .id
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
                bot_home_txn: home.then(|| "item244-old-home".to_string()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("seed bot chat");
    outcome.session_id.0
}

fn old_binding() -> SessionActiveBinding {
    SessionActiveBinding {
        account_id: Some("acct-old".into()),
        agent_id: "old-agent".into(),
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

#[tokio::test(flavor = "current_thread")]
async fn cold_dispatch_replays_target_session_on_its_persisted_binding_not_bot_default() {
    let harness = TestHarness::new().await.expect("harness");
    let old_key = harness.unique_agent_key("old");
    let new_key = harness.unique_agent_key("new");
    let old_agent = harness.install_agent(
        &old_key,
        HarnessAgentScript::new()
            .model_config("model-old", &["model-old"], None, &[])
            .turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    let new_agent = harness.install_agent(
        &new_key,
        HarnessAgentScript::new()
            .model_config("model-new", &["model-new"], None, &[])
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool_a = harness
        .create_pool(
            "Pool A",
            vec![slot("acct-old", &old_key, "model-old", None)],
            retry_policy(60),
        )
        .expect("pool A");
    let pool_b = harness
        .create_pool(
            "Pool B",
            vec![slot("acct-new", &new_key, "model-new", None)],
            retry_policy(60),
        )
        .expect("pool B");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool_a.id, "acct-old", &old_key, "model-old", None),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    // Home B and ordinary chat A carry independent bindings: different
    // account, agent and model (Item #247).
    let home_id = new_bot_chat_session(&harness, "writer", &new_key, true).await;
    let chat_id = new_bot_chat_session(&harness, "writer", &old_key, false).await;
    let home_binding = SessionActiveBinding {
        account_id: Some("acct-new".into()),
        agent_id: new_key.clone(),
        model_id: Some("model-new".into()),
        thinking_level: None,
        pool_id: Some(pool_b.id.clone()),
    };
    let mut chat_binding = old_binding();
    chat_binding.agent_id = old_key.clone();
    chat_binding.pool_id = Some(pool_a.id.clone());
    harness
        .bindings()
        .set(&home_id, home_binding.clone())
        .expect("home binding");
    harness
        .bindings()
        .set(&chat_id, chat_binding.clone())
        .expect("chat binding");

    // Bot default changes to Pool B / the new agent.
    harness
        .update_bot_binding(
            "writer",
            bot_binding(&pool_b.id, "acct-new", &new_key, "model-new", None),
        )
        .expect("update bot");

    // 1. Cold start (fresh dispatcher, empty in-memory slots) replays the Home
    // chat on its own persisted binding — never the changed Bot default.
    let dispatch = harness.dispatch().expect("dispatch");
    let home_mail = submit_chat_mail(&harness, &dispatch, "writer", Some("home"), "Cold home");
    wait_until(
        || new_agent.prompt_count() >= 1 || mail_terminal(&harness, &home_mail),
        "cold home dispatch to settle",
    )
    .await;
    assert_eq!(new_agent.prompt_count(), 1, "home replay runs on Home B's agent");
    assert_eq!(old_agent.prompt_count(), 0, "chat A's agent sees no home prompt");
    assert_eq!(
        harness.bindings().get(&home_id).unwrap().unwrap(),
        home_binding,
        "the old Home session binding is never rewritten with the Bot default"
    );

    // 2. Same rule for an explicit old session ID route, on chat A's own
    // distinct binding (never Home B's agent or the changed Bot default).
    drop(dispatch);
    let dispatch = harness.dispatch().expect("fresh dispatch");
    let chat_mail = submit_chat_mail(
        &harness,
        &dispatch,
        "writer",
        Some(chat_id.as_str()),
        "Cold session",
    );
    wait_until(
        || old_agent.prompt_count() >= 1 || mail_terminal(&harness, &chat_mail),
        "cold session dispatch to settle",
    )
    .await;
    assert_eq!(old_agent.prompt_count(), 1, "session replay runs on chat A's agent");
    assert_eq!(new_agent.prompt_count(), 1);
    assert_eq!(
        harness.bindings().get(&chat_id).unwrap().unwrap(),
        chat_binding,
        "the old session binding is never rewritten with the Bot default"
    );
    drop(dispatch);
    harness.shutdown().await;
}

#[derive(Default)]
struct MemoryVault {
    entries: StdMutex<HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().unwrap().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .unwrap()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().unwrap().remove(account);
        Ok(())
    }
}

#[tokio::test(flavor = "current_thread")]
async fn opencode_direct_provider_binding_resolves_persists_reloads_and_enters_429_handling() {
    let harness = TestHarness::new().await.expect("harness");
    let dir = tempfile::tempdir().expect("temp dir");
    let store = WebStore::open(dir.path().join("store.json"), StorePolicy::default()).expect("store");
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(vault.clone() as Arc<dyn SecretVault>);
    let provider = ApiProviders::new(&store, service)
        .save(SaveApiProviderRequest {
            id: None,
            name: "Relay".into(),
            kind: ApiProviderKind::OpenAiCompatible,
            base_url: "https://api.example.com/v1".into(),
            models: vec!["gpt-5".into()],
            default_model: Some("gpt-5".into()),
            enabled: Some(true),
            agent_id: None,
            api_key: Some("sk-test".into()),
        })
        .expect("save provider");
    let provider_id = provider.config.id.clone();
    // The real bot selector produces this direct OpenCode API provider binding.
    let binding = EngineBinding {
        kind: EngineKind::OpenCodeApi,
        agent_id: None,
        provider_id: Some(provider_id.clone()),
        model: Some("gpt-5".into()),
        thought_level: None,
        pool_id: None,
        account_id: None,
    };

    let resolve_service = SecretService::new(vault as Arc<dyn SecretVault>);
    let decision = crate::routing::decide_host_initial_route(
        harness.acp(),
        Some(&store),
        resolve_service,
        harness.data_dir(),
        &binding,
    )
    .await
    .expect("the host resolves the provider's effective agent");
    assert_eq!(decision.agent_id.as_deref(), Some("opencode"));
    assert_eq!(decision.provider_id.as_deref(), Some(provider_id.as_str()));
    assert_eq!(
        decision.account_key.as_deref(),
        Some(format!("provider:{provider_id}").as_str())
    );
    assert_eq!(decision.model_id.as_deref(), Some("gpt-5"));

    // The decision projects to a valid binding that persists and reloads from disk.
    let saved = harness
        .bindings()
        .set("sess-opencode", decision.to_session_binding())
        .expect("valid OpenCode provider binding");
    assert_eq!(saved.agent_id, "opencode");
    assert_eq!(
        saved.account_id.as_deref(),
        Some(format!("provider:{provider_id}").as_str())
    );
    let reloaded = SessionBindings::new(harness.data_dir())
        .get("sess-opencode")
        .expect("reload bindings")
        .expect("binding persisted on disk");
    assert_eq!(reloaded, saved);

    // A quota failure on that persisted binding enters routing failure handling
    // and cools the real provider account instead of silently early-returning.
    let outcome = handle_record_failure(
        &RecordFailureRequest {
            pool_id: Some("auto".into()),
            current_account_key: reloaded.account_id.clone(),
            message: "429 Too Many Requests".into(),
            code: None,
            retried: false,
            class: None,
            turn_id: None,
        },
        harness.pools(),
        &harness.cooldown_store().expect("cooldown store"),
        harness.now_ms(),
        None,
    )
    .expect("failure handling runs");
    assert_eq!(outcome.class, crate::routing::FailureClass::QuotaExhausted);
    assert!(matches!(outcome.plan, crate::routing::FailurePlan::Exhausted { .. }));
    let cooled = harness
        .cooldown_row(&format!("provider:{provider_id}"))
        .expect("cooldown row read")
        .expect("provider account cooled down");
    assert_eq!(cooled.status, CooldownStatus::Cooldown);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn binding_write_failure_blocks_new_bot_launch_and_cleans_the_session() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("bind-fail");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .new_session_with_id("sess-bind-fail")
            .turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: None,
                thought_level: None,
                pool_id: Some("auto".into()),
                account_id: None,
            },
        )
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    harness.fail_next_binding_write("sess-bind-fail");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "bind-fail".to_string(),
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
    assert!(!reply.ok, "binding write failure must refuse the launch: {reply:?}");
    let error = reply.err.expect("error");
    assert!(error.message.to_lowercase().contains("binding"), "{}", error.message);
    assert_eq!(agent.prompt_count(), 0);
    assert!(
        harness
            .bindings()
            .get("sess-bind-fail")
            .expect("read binding")
            .is_none(),
        "no binding row was written"
    );
    assert!(
        harness.persistence().metadata("sess-bind-fail").is_err(),
        "the unbound session is rolled back instead of left as a ghost"
    );
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn background_dispatch_applies_and_verifies_target_model_and_thinking_before_prompt() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("model-target");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .model_config("M1", &["M1", "M2"], Some("low"), &["low", "high"])
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Models",
            vec![slot("acct-model", &agent_key, "M2", Some("high"))],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-model", &agent_key, "M2", Some("high")),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");
    let item = harness
        .create_item("writer", "Model target task")
        .expect("item");
    let dispatch = harness.dispatch().expect("dispatch");
    harness
        .submit_task_mail(&dispatch, "arch", "writer", &item.id, "Run target model")
        .expect("submit");
    wait_until(
        || agent.prompt_count() >= 1,
        "background dispatch to deliver its prompt",
    )
    .await;
    let state = agent.prompt_states().into_iter().next().expect("prompt state");
    assert_eq!(state.model.as_deref(), Some("M2"));
    assert_eq!(state.thinking_level.as_deref(), Some("high"));
    let bindings = harness.bindings().list().expect("bindings");
    let saved = bindings
        .values()
        .find(|binding| binding.account_id.as_deref() == Some("acct-model"))
        .expect("dispatch session binding");
    assert_eq!(saved.model_id.as_deref(), Some("M2"));
    assert_eq!(saved.thinking_level.as_deref(), Some("high"));
    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn rejected_target_model_blocks_dispatch_prompt_and_binding_write() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("model-reject");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .model_config("M1", &["M1", "M2"], Some("low"), &["low", "high"])
            .reject_model("M2")
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Rejected models",
            vec![slot("acct-reject", &agent_key, "M2", Some("high"))],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-reject", &agent_key, "M2", Some("high")),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");
    let item = harness
        .create_item("writer", "Rejected model task")
        .expect("item");
    let dispatch = harness.dispatch().expect("dispatch");
    let mail = harness
        .submit_task_mail(&dispatch, "arch", "writer", &item.id, "Run rejected model")
        .expect("submit");
    wait_until(
        || mail_terminal(&harness, &mail.id),
        "rejected dispatch to finish",
    )
    .await;
    assert_eq!(agent.prompt_count(), 0, "no first prompt is sent");
    assert!(agent.prompt_states().is_empty());
    let bindings = harness.bindings().list().expect("bindings");
    assert!(
        !bindings.values().any(|binding| binding.model_id.as_deref() == Some("M2")),
        "the rejected model is never written as the session binding: {bindings:?}"
    );
    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn foreground_bot_launch_applies_and_verifies_target_model_and_thinking() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("fg-model");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .model_config("M1", &["M1", "M2"], Some("low"), &["low", "high"])
            .new_session_with_id("sess-fg-model")
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Foreground models",
            vec![slot("acct-fg", &agent_key, "M2", Some("high"))],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-fg", &agent_key, "M2", Some("high")),
        )
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "fg-model".to_string(),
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
    assert!(reply.ok, "foreground launch succeeds: {reply:?}");
    assert_eq!(agent.current_model("sess-fg-model").as_deref(), Some("M2"));
    assert_eq!(agent.current_thinking("sess-fg-model").as_deref(), Some("high"));
    let saved = harness
        .bindings()
        .get("sess-fg-model")
        .unwrap()
        .expect("binding persisted");
    assert_eq!(saved.agent_id, agent_key);
    assert_eq!(saved.model_id.as_deref(), Some("M2"));
    assert_eq!(saved.thinking_level.as_deref(), Some("high"));
    let payload = reply.payload.unwrap();
    let options = payload["configOptions"].as_array().expect("config options");
    let model = options
        .iter()
        .find(|option| option["id"] == "model")
        .expect("model option");
    assert_eq!(model["currentValue"], "M2");
    let thinking = options
        .iter()
        .find(|option| option["id"] == "thought_level")
        .expect("thinking option");
    assert_eq!(thinking["currentValue"], "high");
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn foreground_launch_refuses_unavailable_target_model_without_binding() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("fg-reject");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .model_config("M1", &["M1"], Some("low"), &["low", "high"])
            .new_session_with_id("sess-fg-reject")
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Foreground rejected",
            vec![slot("acct-fg-reject", &agent_key, "M2", Some("high"))],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-fg-reject", &agent_key, "M2", Some("high")),
        )
        .expect("writer");
    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "fg-reject".to_string(),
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
    assert!(!reply.ok, "an unavailable target model refuses the launch: {reply:?}");
    assert_eq!(agent.prompt_count(), 0);
    assert!(
        harness
            .bindings()
            .get("sess-fg-reject")
            .unwrap()
            .is_none(),
        "no M2 binding is written for a rejected model"
    );
    assert!(
        harness.persistence().metadata("sess-fg-reject").is_err(),
        "the failed session is rolled back"
    );
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn paused_direct_bound_auto_bot_is_blocked_before_launch() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("paused-auto");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let binding = EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.clone()),
        provider_id: None,
        model: Some("m1".into()),
        thought_level: None,
        pool_id: Some("auto".into()),
        account_id: Some("acct-paused-direct".into()),
    };
    harness
        .create_bot("writer", binding.clone())
        .expect("writer");
    harness
        .set_cooldown_paused("acct-paused-direct", Some("operator pause"))
        .expect("pause account");
    let error = harness
        .decide_bot_route(&binding, None)
        .expect_err("a manually paused direct-bound auto account is blocked");
    assert!(
        error.message.to_lowercase().contains("paused"),
        "{}",
        error.message
    );

    let cwd = bot_folder(&harness, "writer");
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "paused-auto".to_string(),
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
    assert!(!reply.ok, "launch is refused while the bound account is paused: {reply:?}");
    assert_eq!(agent.new_session_attempts(), 0);
    assert_eq!(agent.prompt_count(), 0);
    harness.shutdown().await;
}

#[test]
fn sqlite_paused_is_never_overwritten_by_late_cooldown_across_connections() {
    let harness_dir = tempfile::tempdir().expect("temp dir");
    let store_a = ProviderCooldownStore::open(harness_dir.path()).expect("store A");
    let store_b = ProviderCooldownStore::open(harness_dir.path()).expect("store B");
    let key = format!("acct-race-{}", uuid::Uuid::new_v4().simple());

    let (reached_tx, reached_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let release_rx = StdMutex::new(release_rx);
    install_cooldown_upsert_hook_for_test(&key, move || {
        let _ = reached_tx.send(());
        let _ = release_rx.lock().unwrap().recv();
    });
    let key_b = key.clone();
    let handle = std::thread::spawn(move || {
        store_b.record_limit(&key_b, "late 429", 9_000, 2_000)
    });
    reached_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("cooldown write reached the hook");
    // Connection A commits a manual pause while connection B's 429 write is
    // already in flight.
    store_a
        .pause(&key, Some("manual"), 1_500)
        .expect("manual pause");
    release_tx.send(()).expect("release cooldown write");
    let late = handle.join().expect("join cooldown thread").expect("late write");
    assert_eq!(late.status, CooldownStatus::Paused);
    assert_eq!(late.reason.as_deref(), Some("manual"));
    let persisted = store_a.get(&key).expect("read row").expect("row exists");
    assert_eq!(persisted.status, CooldownStatus::Paused);
    assert_eq!(persisted.reason.as_deref(), Some("manual"));

    // Pool recovery only clears automatic cooldowns, never the manual pause.
    let resumed = store_a
        .resume_cooldown(&key, 3_000)
        .expect("resume cooldown");
    assert_eq!(resumed.status, CooldownStatus::Paused);
    assert_eq!(
        store_a.get(&key).unwrap().unwrap().status,
        CooldownStatus::Paused
    );
}

#[tokio::test(flavor = "current_thread")]
async fn dispatch_open_stale_chat_reroutes_to_home_binding_without_overwriting_it() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_a_key = harness.unique_agent_key("reroute-open-a");
    let agent_b_key = harness.unique_agent_key("reroute-open-b");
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
            bot_binding(&pool_a.id, "acct-open-a", &agent_a_key, "model-a", None),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    // Home B has its own account/agent/model binding, distinct from chat A.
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
    let mut binding_a = old_binding();
    binding_a.account_id = Some("acct-open-a".into());
    binding_a.agent_id = agent_a_key.clone();
    binding_a.model_id = Some("model-a".into());
    binding_a.pool_id = Some(pool_a.id.clone());
    harness
        .bindings()
        .set(&chat_a, binding_a.clone())
        .expect("chat A binding");

    // Session A stays persisted but its live ACP process no longer knows it:
    // reopening A at the open stage fails with `session not found`.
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
        "open stale A",
    );
    wait_until(
        || {
            (agent_b.prompt_count() >= 1
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0)
                || mail_terminal(&harness, &mail_id)
        },
        "open-stage stale chat to reroute to Home B",
    )
    .await;

    assert_eq!(
        agent_b.prompt_count(),
        1,
        "the receipt must execute on Home B's agent after A reports session not found"
    );
    assert_eq!(agent_a.prompt_count(), 0, "stale chat A runs no prompt");
    let states = agent_b.prompt_states();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].session_id, home_b);
    assert_eq!(states[0].model.as_deref(), Some("model-b"));
    assert_eq!(
        harness.bindings().get(&home_b).unwrap(),
        Some(binding_b),
        "reopening Home B must never overwrite its persisted binding with A's"
    );
    assert_eq!(
        harness.bindings().get(&chat_a).unwrap(),
        Some(binding_a),
        "the stale chat's own binding stays untouched"
    );
    assert_eq!(
        harness.bindings().list().unwrap().len(),
        2,
        "no extra binding row is written for the rerouted turn"
    );
    let stored = MailStore::open(harness.data_dir())
        .expect("mail store")
        .get(&mail_id)
        .expect("read mail")
        .expect("mail exists");
    assert_eq!(stored.status, MailStatus::Delivered);
    assert_eq!(stored.session_id.as_deref(), Some(home_b.as_str()));
    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn dispatch_delivery_stale_chat_reroutes_to_home_binding_without_overwriting_it() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_a_key = harness.unique_agent_key("reroute-deliver-a");
    let agent_b_key = harness.unique_agent_key("reroute-deliver-b");
    let agent_a = harness.install_agent(
        &agent_a_key,
        HarnessAgentScript::new()
            .model_config("model-a", &["model-a"], None, &[])
            .turns(vec![HarnessTurn::Fail(
                "Invalid params: session not found".to_string(),
            )]),
    );
    let agent_b = harness.install_agent(
        &agent_b_key,
        HarnessAgentScript::new()
            .model_config("model-b", &["model-b"], None, &[])
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool_a = harness
        .create_pool(
            "Deliver A",
            vec![slot("acct-deliver-a", &agent_a_key, "model-a", None)],
            retry_policy(60),
        )
        .expect("pool A");
    let pool_b = harness
        .create_pool(
            "Deliver B",
            vec![slot("acct-deliver-b", &agent_b_key, "model-b", None)],
            retry_policy(60),
        )
        .expect("pool B");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool_a.id, "acct-deliver-a", &agent_a_key, "model-a", None),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    let home_b = new_bot_chat_session(&harness, "writer", &agent_b_key, true).await;
    let binding_b = SessionActiveBinding {
        account_id: Some("acct-deliver-b".into()),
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
    let mut binding_a = old_binding();
    binding_a.account_id = Some("acct-deliver-a".into());
    binding_a.agent_id = agent_a_key.clone();
    binding_a.model_id = Some("model-a".into());
    binding_a.pool_id = Some(pool_a.id.clone());
    harness
        .bindings()
        .set(&chat_a, binding_a.clone())
        .expect("chat A binding");

    let dispatch = harness.dispatch().expect("dispatch");
    let mail_id = submit_reply_receipt(
        &harness,
        &dispatch,
        "arch",
        "writer",
        Some(&chat_a),
        "delivery stale A",
    );
    wait_until(
        || {
            (agent_b.prompt_count() >= 1
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0)
                || mail_terminal(&harness, &mail_id)
        },
        "delivery-stage stale chat to reroute to Home B",
    )
    .await;

    assert_eq!(
        agent_a.prompt_count(),
        1,
        "chat A receives the first delivery attempt that reports session not found"
    );
    assert_eq!(
        agent_b.prompt_count(),
        1,
        "the retry must execute on Home B's agent after resolving B's binding"
    );
    let states = agent_b.prompt_states();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].session_id, home_b);
    assert_eq!(states[0].model.as_deref(), Some("model-b"));
    assert_eq!(
        harness.bindings().get(&home_b).unwrap(),
        Some(binding_b),
        "reopening Home B must never overwrite its persisted binding with A's"
    );
    assert_eq!(
        harness.bindings().get(&chat_a).unwrap(),
        Some(binding_a),
        "the stale chat's own binding stays untouched"
    );
    assert_eq!(
        harness.bindings().list().unwrap().len(),
        2,
        "no extra binding row is written for the rerouted turn"
    );
    let stored = MailStore::open(harness.data_dir())
        .expect("mail store")
        .get(&mail_id)
        .expect("read mail")
        .expect("mail exists");
    assert_eq!(stored.status, MailStatus::Delivered);
    assert_eq!(stored.session_id.as_deref(), Some(home_b.as_str()));
    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn dispatch_rejects_cached_slot_session_before_recomputing_the_new_target_route() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_a_key = harness.unique_agent_key("cache-reject-a");
    let agent_b_key = harness.unique_agent_key("cache-reject-b");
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
            "Cache A",
            vec![slot("acct-cache-a", &agent_a_key, "model-a", None)],
            retry_policy(60),
        )
        .expect("pool A");
    let pool_b = harness
        .create_pool(
            "Cache B",
            vec![slot("acct-cache-b", &agent_b_key, "model-b", None)],
            retry_policy(60),
        )
        .expect("pool B");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool_a.id, "acct-cache-a", &agent_a_key, "model-a", None),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    // Home B is the cached slot session with its own B binding.
    let home_b = new_bot_chat_session(&harness, "writer", &agent_b_key, true).await;
    let binding_b = SessionActiveBinding {
        account_id: Some("acct-cache-b".into()),
        agent_id: agent_b_key.clone(),
        model_id: Some("model-b".into()),
        thinking_level: None,
        pool_id: Some(pool_b.id.clone()),
    };
    harness
        .bindings()
        .set(&home_b, binding_b.clone())
        .expect("home B binding");
    let expected_a = SessionActiveBinding {
        account_id: Some("acct-cache-a".into()),
        agent_id: agent_a_key.clone(),
        model_id: Some("model-a".into()),
        thinking_level: None,
        pool_id: Some(pool_a.id.clone()),
    };

    let dispatch = harness.dispatch().expect("dispatch");
    // 1. Cache Home B in the bot_home slot.
    submit_reply_receipt(
        &harness,
        &dispatch,
        "arch",
        "writer",
        Some(&home_b),
        "seed cached home",
    );
    wait_until(
        || {
            agent_b.prompt_count() >= 1
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0
        },
        "seed receipt to finish on cached Home B",
    )
    .await;
    assert_eq!(agent_b.prompt_count(), 1);
    assert_eq!(agent_a.prompt_count(), 0);
    assert_eq!(
        harness.bindings().get(&home_b).unwrap(),
        Some(binding_b.clone())
    );

    // 2. Remove Home's home flag so the new receipt must create a fresh Home
    // on the Bot default (A), while the slot still caches session B.
    harness
        .persistence()
        .clear_bot_home("writer", None)
        .await
        .expect("demote cached Home");
    assert_ne!(
        harness.persistence().metadata(&home_b).unwrap().bot_home,
        Some(true)
    );

    let mail_id = submit_reply_receipt(
        &harness,
        &dispatch,
        "arch",
        "writer",
        None,
        "fresh home after cache",
    );
    wait_until(
        || {
            (agent_a.prompt_count() >= 1
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0)
                || mail_terminal(&harness, &mail_id)
        },
        "fresh Home creation to reroute onto the Bot default A",
    )
    .await;

    assert_eq!(
        agent_a.prompt_count(),
        1,
        "rejecting the cached session must recompute the fresh Home route on Bot default A"
    );
    assert_eq!(
        agent_b.prompt_count(),
        1,
        "the cached B session must not receive the new task"
    );
    let states = agent_a.prompt_states();
    assert_eq!(states.len(), 1);
    let fresh_home = states[0].session_id.clone();
    assert_ne!(fresh_home, home_b);
    assert_eq!(states[0].model.as_deref(), Some("model-a"));
    assert_eq!(
        harness.bindings().get(&fresh_home).unwrap(),
        Some(expected_a),
        "the new session persists the recomputed A route, not the cached B binding"
    );
    assert_eq!(
        harness.bindings().get(&home_b).unwrap(),
        Some(binding_b),
        "the old cached session keeps its own binding untouched"
    );
    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn background_new_session_binding_failure_rolls_back_history_and_binding() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("dispatch-rollback");
    let new_session_id = format!("{agent_key}-new");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .new_session_with_id(new_session_id.clone())
            .turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot(
            "writer",
            EngineBinding {
                kind: EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: None,
                thought_level: None,
                pool_id: Some("auto".into()),
                account_id: None,
            },
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    let dispatch = harness.dispatch().expect("dispatch");
    harness.fail_next_binding_write(&new_session_id);
    let mail_id = submit_chat_mail(
        &harness,
        &dispatch,
        "writer",
        Some("new"),
        "New session rollback",
    );
    wait_until(
        || {
            mail_terminal(&harness, &mail_id)
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0
        },
        "binding failure to roll back the new persistent session",
    )
    .await;

    assert_eq!(
        agent.prompt_count(),
        0,
        "a session whose binding failed to persist never receives a prompt"
    );
    assert!(
        !agent.session_ids().contains(&new_session_id),
        "the rolled-back session is closed on the agent"
    );
    assert_eq!(
        mail_status(&harness, &mail_id),
        MailStatus::Nacked,
        "the task fails visibly as Auto-NACK"
    );
    assert!(
        harness
            .bindings()
            .get(&new_session_id)
            .expect("read binding")
            .is_none(),
        "no binding row was written"
    );
    assert!(
        harness.persistence().metadata(&new_session_id).is_err(),
        "the newly created session's persisted history is rolled back, not orphaned"
    );

    drop(dispatch);
    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert!(
        reopened.metadata(&new_session_id).is_err(),
        "after restart the rolled-back session has no history metadata"
    );
    assert!(
        reopened
            .list_sessions()
            .iter()
            .all(|entry| entry.session_id != new_session_id),
        "after restart the rolled-back session is absent from history"
    );
    reopened.shutdown().await.expect("shutdown reopened");
    let bindings = SessionBindings::new(harness.data_dir());
    assert!(
        bindings
            .get(&new_session_id)
            .expect("reopened bindings")
            .is_none(),
        "after restart no binding record remains"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn background_reopened_session_binding_failure_keeps_history_and_binding() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("dispatch-reopen-keep");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .model_config("model-reopen", &["model-reopen"], None, &[])
            .turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Reopen keep",
            vec![slot("acct-reopen", &agent_key, "model-reopen", None)],
            retry_policy(60),
        )
        .expect("pool");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-reopen", &agent_key, "model-reopen", None),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");
    let existing_id = new_bot_chat_session(&harness, "writer", &agent_key, true).await;
    let existing_binding = SessionActiveBinding {
        account_id: Some("acct-reopen-existing".into()),
        agent_id: agent_key.clone(),
        model_id: Some("model-reopen".into()),
        thinking_level: None,
        pool_id: Some(pool.id.clone()),
    };
    harness
        .bindings()
        .set(&existing_id, existing_binding.clone())
        .expect("existing binding");

    let dispatch = harness.dispatch().expect("dispatch");
    // Even if a binding-write failure is armed for the existing session, a
    // reopen must not attempt the write and must not roll back its history.
    harness.fail_next_binding_write(&existing_id);
    let mail_id = submit_chat_mail(
        &harness,
        &dispatch,
        "writer",
        Some("home"),
        "Reopen existing",
    );
    wait_until(
        || {
            (agent.prompt_count() >= 1
                && dispatch
                    .queue_store()
                    .pending_count()
                    .expect("queue pending")
                    == 0)
                || mail_terminal(&harness, &mail_id)
        },
        "reopened existing Home to finish",
    )
    .await;

    assert_eq!(agent.prompt_count(), 1);
    let states = agent.prompt_states();
    assert_eq!(states.len(), 1);
    assert_eq!(states[0].session_id, existing_id);
    assert!(harness.persistence().metadata(&existing_id).is_ok());
    assert_eq!(
        harness.bindings().get(&existing_id).unwrap(),
        Some(existing_binding.clone()),
        "reopening an existing session must not overwrite its binding"
    );
    let unconsumed = harness
        .bindings()
        .set(&existing_id, existing_binding.clone());
    assert!(
        unconsumed.is_err(),
        "reopen never attempted a binding write (the injected failure is still armed)"
    );
    assert!(harness.persistence().metadata(&existing_id).is_ok());

    drop(dispatch);
    harness.shutdown().await;
    let reopened = SessionPersistence::open(harness.data_dir().join("sessions"))
        .await
        .expect("reopen persistence");
    assert!(
        reopened.metadata(&existing_id).is_ok(),
        "the reopened session's history survives the failed binding-write injection"
    );
    reopened.shutdown().await.expect("shutdown reopened");
    assert_eq!(
        SessionBindings::new(harness.data_dir())
            .get(&existing_id)
            .expect("reopened bindings"),
        Some(existing_binding)
    );
}
