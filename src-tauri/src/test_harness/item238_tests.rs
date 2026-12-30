//! Item #238 acceptance coverage on the real `TestHarness`: unified initial
//! routing, background `Switch` execution, host-owned session bindings and
//! template permission bias preservation.

use std::sync::Arc;
use std::time::Duration;

use super::*;
use crate::bots::{EngineKind, PermissionBias, SaveBotRequest};
use crate::routing::{CooldownStatus, ModelPoolRetryPolicy, ModelPoolSlot};

fn slot(account: &str, agent_key: &str, model: &str, require_confirm: bool) -> ModelPoolSlot {
    ModelPoolSlot {
        id: String::new(),
        account_id: account.to_string(),
        agent_id: agent_key.to_string(),
        model_id: model.to_string(),
        thinking_level: None,
        enabled: true,
        require_confirm,
    }
}

fn bot_binding(pool_id: &str, account: &str, agent_key: &str, model: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: Some(model.to_string()),
        thought_level: None,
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

fn save_request(
    slug: Option<String>,
    name: &str,
    binding: EngineBinding,
    permission_bias: Option<PermissionBias>,
    template_id: Option<String>,
) -> SaveBotRequest {
    SaveBotRequest {
        slug,
        name: name.to_string(),
        avatar: None,
        engine_binding: binding,
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias,
        extra_args: Vec::new(),
        template_id,
        default_working_dir: None,
        enabled: true,
    }
}

/// Serialize these four harness suites so they add one concurrent harness at
/// most alongside the pre-existing journey tests.
static ITEM238_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn item238_serial() -> tokio::sync::MutexGuard<'static, ()> {
    ITEM238_TEST_LOCK.lock().await
}

fn project_summary(id: &str, path: &str) -> crate::web::project_registry::ProjectSummary {
    crate::web::project_registry::ProjectSummary {
        id: id.to_string(),
        name: format!("Project {id}"),
        color: "blue".to_string(),
        path: Some(path.to_string()),
        is_archived: false,
        is_default: false,
    }
}

#[tokio::test(flavor = "current_thread")]
async fn main_project_and_dispatch_first_launches_all_pick_the_healthy_slot() {
    let _serial = item238_serial().await;
    let harness = TestHarness::new().await.expect("harness");
    let slot1_key = harness.unique_agent_key("slot-1");
    let slot2_key = harness.unique_agent_key("slot-2");
    let slot1_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    let slot2_agent = harness.install_agent(
        &slot2_key,
        HarnessAgentScript::new().turns(vec![
            HarnessTurn::Complete,
            HarnessTurn::Complete,
            HarnessTurn::Complete,
            HarnessTurn::Complete,
        ]),
    );

    let pool = harness
        .create_pool(
            "Primary then backup",
            vec![
                slot("acct-1", &slot1_key, "model-1", false),
                slot("acct-2", &slot2_key, "model-2", false),
            ],
            retry_policy(60),
        )
        .expect("pool");
    let slot1_id = pool.entries[0].id.clone();
    let slot2_id = pool.entries[1].id.clone();
    harness
        .create_bot(
            "writer",
            bot_binding(&pool.id, "acct-1", &slot1_key, "model-1"),
        )
        .expect("writer");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    // Slot 1's account is cooling down in the real shared SQLite table.
    harness
        .set_cooldown_paused("acct-1", Some("signed out"))
        .expect("pause slot 1");

    // 1. Main session first launch.
    let main = harness
        .start_chat_session("writer")
        .await
        .expect("main session");
    assert_eq!(main.binding.pool_id.as_deref(), Some(pool.id.as_str()));
    assert_eq!(main.binding.account_id.as_deref(), Some("acct-2"));
    assert_eq!(main.binding.agent_id, slot2_key);
    assert_eq!(main.binding.model_id.as_deref(), Some("model-2"));
    assert_eq!(main.agent_id, AgentId(slot2_key.clone()));
    assert_eq!(
        harness
            .chat_turn(&main, "main first request")
            .await
            .unwrap(),
        StopReason::EndTurn
    );
    assert_eq!(slot2_agent.prompt_count(), 1);
    assert_eq!(slot1_agent.prompt_count(), 0);
    assert_eq!(slot1_agent.new_session_attempts(), 0);

    // 2. Project-bound bot first launch through the real create_session handler.
    let project_dir = harness.data_dir().join("project-one");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    let registry = crate::web::project_registry::ProjectRegistry::new();
    registry.set(
        vec![project_summary("p-1", &project_dir.to_string_lossy())],
        None,
    );
    let project_reply = crate::web::ws::projects::handle_create_session(
        "project-bot".to_string(),
        &serde_json::json!({
            "agentId": slot1_key,
            "cwd": project_dir.to_string_lossy(),
            "projectId": "p-1",
            "botSlug": "writer"
        }),
        harness.acp(),
        &Arc::new(registry),
        None,
        Some(harness.bots()),
    )
    .await;
    let project_session_id = project_reply
        .payload
        .as_ref()
        .and_then(|value| value.get("sessionId"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_else(|| panic!("project bot session reply: {:?}", project_reply))
        .to_string();
    let project_binding = harness
        .bindings()
        .get(&project_session_id)
        .expect("binding read")
        .expect("project session binding persisted");
    assert_eq!(project_binding.pool_id.as_deref(), Some(pool.id.as_str()));
    assert_eq!(project_binding.account_id.as_deref(), Some("acct-2"));
    assert_eq!(project_binding.agent_id, slot2_key);
    assert_eq!(project_binding.model_id.as_deref(), Some("model-2"));
    assert_eq!(slot2_agent.new_session_attempts(), 2);
    // First request on the project-bound session lands on slot 2.
    let started = harness
        .acp()
        .start_prompt(
            &AgentId(slot2_key.clone()),
            SessionId(project_session_id.clone()),
            vec![ContentBlock::Text(TextContent::new(
                "project first request".to_string(),
            ))],
            None,
            None,
        )
        .await
        .expect("start project prompt");
    harness
        .acp()
        .wait_prompt(started)
        .await
        .expect("project turn");
    assert_eq!(slot2_agent.prompt_count(), 2);
    assert_eq!(slot1_agent.prompt_count(), 0);

    // 3. Background dispatch first launch.
    let item = harness
        .create_item("writer", "Dispatch task")
        .expect("item");
    let dispatch = harness.dispatch().expect("dispatch");
    harness
        .submit_task_mail(&dispatch, "arch", "writer", &item.id, "Run routed task")
        .expect("submit mail");
    wait_until(
        || slot2_agent.prompt_count() >= 3,
        "background dispatch to run on slot 2",
    )
    .await;
    assert_eq!(slot1_agent.prompt_count(), 0);
    let bindings = harness.bindings().list().expect("list bindings");
    let slot2_bound = bindings
        .values()
        .filter(|binding| binding.account_id.as_deref() == Some("acct-2"))
        .count();
    assert!(
        slot2_bound >= 3,
        "main, project and dispatch sessions all persist slot 2: {bindings:?}"
    );
    assert_ne!(slot1_id, slot2_id);

    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn background_dispatch_executes_switch_plan_with_the_real_account() {
    let _serial = item238_serial().await;
    let harness = TestHarness::new().await.expect("harness");
    let slot1_key = harness.unique_agent_key("slot-1");
    let slot2_key = harness.unique_agent_key("slot-2");
    let slot1_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::quota_exhausted("plan limit reached")]),
    );
    let slot2_agent = harness.install_agent(
        &slot2_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let pool = harness
        .create_pool(
            "Switch route",
            vec![
                slot("acct-1", &slot1_key, "model-1", false),
                slot("acct-2", &slot2_key, "model-2", false),
            ],
            retry_policy(120),
        )
        .expect("pool");
    // The bot's default binding names a different account than the executed
    // slot, so guessing from bot.json would cool the wrong account.
    harness
        .create_bot(
            "worker",
            bot_binding(&pool.id, "acct-default", &slot1_key, "model-1"),
        )
        .expect("worker");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");

    let item = harness
        .create_item("worker", "Quota switch task")
        .expect("item");
    let dispatch = harness.dispatch().expect("dispatch");
    harness
        .submit_task_mail(
            &dispatch,
            "arch",
            "worker",
            &item.id,
            "Continue after quota",
        )
        .expect("submit mail");

    wait_until(
        || slot2_agent.prompt_count() == 1,
        "dispatch to switch to slot 2 and finish",
    )
    .await;
    assert_eq!(slot1_agent.prompt_count(), 1);
    let cooled = harness
        .cooldown_row("acct-1")
        .expect("cooldown read")
        .expect("executed slot account cooled down");
    assert_eq!(cooled.status, CooldownStatus::Cooldown);
    assert!(
        harness
            .cooldown_row("acct-default")
            .expect("default row read")
            .is_none(),
        "the guessed default account must never be cooled"
    );
    let bindings = harness.bindings().list().expect("list bindings");
    let switched = bindings
        .values()
        .find(|binding| binding.account_id.as_deref() == Some("acct-2"))
        .expect("switched session binding persisted");
    assert_eq!(switched.pool_id.as_deref(), Some(pool.id.as_str()));
    assert_eq!(switched.model_id.as_deref(), Some("model-2"));

    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn old_session_keeps_its_binding_after_default_change_and_delete_cleans_it() {
    let _serial = item238_serial().await;
    let harness = TestHarness::new().await.expect("harness");
    let old_key = harness.unique_agent_key("old");
    let new_key = harness.unique_agent_key("new");
    let old_agent = harness.install_agent(
        &old_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    let new_agent = harness.install_agent(
        &new_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let pool_a = harness
        .create_pool(
            "Pool A",
            vec![slot("acct-old", &old_key, "model-old", false)],
            retry_policy(60),
        )
        .expect("pool A");
    let pool_b = harness
        .create_pool(
            "Pool B",
            vec![slot("acct-new", &new_key, "model-new", false)],
            retry_policy(60),
        )
        .expect("pool B");
    harness
        .create_bot(
            "writer",
            bot_binding(&pool_a.id, "acct-old", &old_key, "model-old"),
        )
        .expect("bot");

    let old = harness
        .start_chat_session("writer")
        .await
        .expect("old session");
    assert_eq!(old.binding.pool_id.as_deref(), Some(pool_a.id.as_str()));
    assert_eq!(
        harness.chat_turn(&old, "old session first").await.unwrap(),
        StopReason::EndTurn
    );

    // Change the bot default pool to B.
    harness
        .update_bot_binding(
            "writer",
            bot_binding(&pool_b.id, "acct-new", &new_key, "model-new"),
        )
        .expect("update bot");
    let reloaded = SessionBindings::new(harness.data_dir());
    let old_binding = reloaded
        .get(&old.session_id.0)
        .expect("binding store")
        .expect("old session binding persisted");
    assert_eq!(old_binding.pool_id.as_deref(), Some(pool_a.id.as_str()));
    assert_eq!(old_binding.account_id.as_deref(), Some("acct-old"));
    assert_eq!(
        harness
            .resume_chat(&old.session_id.0, "old session resume")
            .await
            .unwrap(),
        StopReason::EndTurn
    );
    assert_eq!(old_agent.prompt_count(), 2);
    assert_eq!(new_agent.prompt_count(), 0);

    let fresh = harness
        .start_chat_session("writer")
        .await
        .expect("fresh session");
    assert_eq!(fresh.binding.pool_id.as_deref(), Some(pool_b.id.as_str()));
    assert_eq!(fresh.binding.account_id.as_deref(), Some("acct-new"));
    assert_eq!(fresh.binding.agent_id, new_key);
    assert_eq!(
        harness.chat_turn(&fresh, "fresh session").await.unwrap(),
        StopReason::EndTurn
    );
    assert_eq!(new_agent.prompt_count(), 1);

    // Concurrent writes from two threads must not overwrite each other.
    let dir = harness.data_dir().to_path_buf();
    let mut handles = Vec::new();
    for index in 0..8 {
        let dir = dir.clone();
        handles.push(std::thread::spawn(move || {
            SessionBindings::new(&dir)
                .set(
                    &format!("concurrent-{index}"),
                    SessionActiveBinding {
                        account_id: Some(format!("acct-{index}")),
                        agent_id: "opencode".into(),
                        ..SessionActiveBinding::default()
                    },
                )
                .unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    let all = SessionBindings::new(&dir).list().unwrap();
    for index in 0..8 {
        assert!(all.contains_key(&format!("concurrent-{index}")));
    }

    // Host session deletion removes the persisted binding in the same path.
    harness
        .acp()
        .delete_persisted_session(harness.persistence(), &old.session_id.0)
        .await
        .expect("delete session");
    assert!(
        reloaded
            .get(&old.session_id.0)
            .expect("read binding")
            .is_none(),
        "deleted session binding must be gone"
    );
    assert!(reloaded
        .get(&fresh.session_id.0)
        .expect("read fresh binding")
        .is_some());

    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn template_default_permission_only_applies_when_field_is_omitted() {
    let _serial = item238_serial().await;
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("perm");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    let binding = bot_binding("auto", "acct-perm", &agent_key, "model-perm");

    // 1. Omitted permission field on a default-AcceptEdits template -> AcceptEdits.
    let defaulted = harness
        .bots()
        .save(save_request(
            None,
            "Omitted",
            binding.clone(),
            None,
            Some("developer".into()),
        ))
        .expect("omitted template bot");
    assert_eq!(defaulted.meta.permission_bias, PermissionBias::AcceptEdits);

    // 2. Explicit SameAsChat -> stays SameAsChat (never upgraded by template).
    let same_as_chat = harness
        .bots()
        .save(save_request(
            None,
            "SameChat",
            binding.clone(),
            Some(PermissionBias::SameAsChat),
            Some("developer".into()),
        ))
        .expect("same-as-chat template bot");
    assert_eq!(
        same_as_chat.meta.permission_bias,
        PermissionBias::SameAsChat
    );
    let raw: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            harness
                .data_dir()
                .join("bots")
                .join(&same_as_chat.meta.slug)
                .join("bot.json"),
        )
        .expect("bot.json"),
    )
    .expect("json");
    assert_eq!(raw["permissionBias"], "same-as-chat");

    // 3. Explicit Ask / AcceptEdits keep the explicit value.
    let explicit_ask = harness
        .bots()
        .save(save_request(
            None,
            "Explicit Ask",
            binding.clone(),
            Some(PermissionBias::Ask),
            Some("developer".into()),
        ))
        .expect("explicit ask");
    assert_eq!(explicit_ask.meta.permission_bias, PermissionBias::Ask);
    let explicit_accept = harness
        .bots()
        .save(save_request(
            None,
            "Explicit Accept",
            binding.clone(),
            Some(PermissionBias::AcceptEdits),
            Some("reviewer".into()),
        ))
        .expect("explicit accept");
    assert_eq!(
        explicit_accept.meta.permission_bias,
        PermissionBias::AcceptEdits
    );

    harness
        .create_bot("arch", EngineBinding::default())
        .expect("arch");
    let dispatch = harness.dispatch().expect("dispatch");

    // 4. Background dispatch on the explicit SameAsChat bot launches with
    // SameAsChat (no AcceptEdits mode / no full-access bypass).
    let same_chat_item = harness
        .create_item(&same_as_chat.meta.slug, "SameChat task")
        .expect("item");
    harness
        .submit_task_mail(
            &dispatch,
            "arch",
            &same_as_chat.meta.slug,
            &same_chat_item.id,
            "Run with same-as-chat",
        )
        .expect("mail");
    wait_until(
        || agent.prompt_count() == 1,
        "same-as-chat dispatch to finish",
    )
    .await;
    let same_chat_mode_call = agent
        .mode_calls()
        .iter()
        .any(|(_, mode)| mode == crate::acp::session::HOST_ACCEPT_EDITS_MODE_ID);
    assert!(
        !same_chat_mode_call,
        "explicit SameAsChat must not launch with the template AcceptEdits mode"
    );
    let same_chat_full_access: Vec<bool> = agent
        .full_access_calls()
        .iter()
        .map(|(_, enabled)| *enabled)
        .collect();
    assert!(same_chat_full_access.iter().all(|enabled| !enabled));

    // 5. Omitted field keeps the template default AcceptEdits at dispatch.
    let defaulted_item = harness
        .create_item(&defaulted.meta.slug, "Default task")
        .expect("item");
    harness
        .submit_task_mail(
            &dispatch,
            "arch",
            &defaulted.meta.slug,
            &defaulted_item.id,
            "Run with template default",
        )
        .expect("mail");
    wait_until(
        || agent.prompt_count() == 2,
        "template-default dispatch to finish",
    )
    .await;
    assert!(
        agent
            .mode_calls()
            .iter()
            .any(|(_, mode)| mode == crate::acp::session::HOST_ACCEPT_EDITS_MODE_ID),
        "omitted permission field must use the template AcceptEdits tier"
    );

    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn automation_project_bound_bot_first_launch_uses_the_unified_decision() {
    let dir = tempfile::tempdir().expect("temp dir");
    let store = Arc::new(
        crate::automation::store::AutomationStore::open_in_memory().expect("automation store"),
    );
    let te = crate::automation::test_support::test_engine_on(
        store,
        dir.path().to_path_buf(),
        Arc::new(crate::automation::test_support::MemoryVault::default()),
        crate::automation::engine::HttpConfig::default(),
    );
    let pools = crate::routing::ModelPools::new(te.engine.data_dir());
    let pool = pools
        .create(crate::routing::CreateModelPoolRequest {
            id: None,
            name: "Automation route".into(),
            entries: vec![
                slot("acct-1", "slot-1", "model-1", false),
                slot("acct-2", "slot-2", "model-2", false),
            ],
            retry_policy: retry_policy(60),
        })
        .expect("pool");
    crate::routing::ProviderCooldownStore::open(te.engine.data_dir())
        .expect("cooldown store")
        .pause("acct-1", Some("signed out"), te.engine.now_ms())
        .expect("pause slot 1");
    crate::bots::Bots::new(te.engine.data_dir())
        .save(save_request(
            None,
            "Worker",
            bot_binding(&pool.id, "acct-1", "slot-1", "model-1"),
            None,
            None,
        ))
        .expect("worker bot");

    let package = te
        .engine
        .load_bot_package("worker", "project-one")
        .await
        .expect("project-bound bot package");
    assert_eq!(
        package.engine_binding.pool_id.as_deref(),
        Some(pool.id.as_str())
    );
    assert_eq!(package.engine_binding.account_id.as_deref(), Some("acct-2"));
    assert_eq!(package.engine_binding.agent_id.as_deref(), Some("slot-2"));
    assert_eq!(package.engine_binding.model.as_deref(), Some("model-2"));
}
