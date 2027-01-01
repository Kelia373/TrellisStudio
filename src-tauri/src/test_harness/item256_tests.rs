//! Item #256 acceptance: chat / Bot main / Bot new / background dispatch all
//! resolve one unified permission tier through `DriverState`.

use std::sync::Arc;

use super::*;
use crate::acp::session::PermissionTier;
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::dispatch::{AcpBotDriver, BotDriver, TurnRequest};
use crate::bots::{
    EngineBinding, EngineKind, McpMode, MemoryMode, PermissionBias, SaveBotRequest, SessionPackage,
};
use crate::routing::{ModelPoolRetryPolicy, ModelPoolSlot};

static ITEM256_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn slot(account: &str, agent_key: &str, model: &str) -> ModelPoolSlot {
    ModelPoolSlot {
        id: String::new(),
        account_id: account.to_string(),
        agent_id: agent_key.to_string(),
        model_id: model.to_string(),
        thinking_level: None,
        enabled: true,
        require_confirm: false,
    }
}

fn binding(pool_id: &str, account: &str, agent_key: &str, model: &str) -> EngineBinding {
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

fn save_request(name: &str, binding: EngineBinding, bias: PermissionBias) -> SaveBotRequest {
    SaveBotRequest {
        slug: None,
        name: name.to_string(),
        avatar: None,
        engine_binding: binding,
        memory_mode: MemoryMode::Trellis,
        include_user_md: true,
        mcp_mode: McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Some(bias),
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
        enabled: true,
    }
}

#[tokio::test(flavor = "current_thread")]
async fn chat_bot_and_background_dispatch_share_one_permission_tier_contract() {
    let _serial = ITEM256_TEST_LOCK.lock().await;
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("perm256");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete; 8]),
    );
    let pool = harness
        .create_pool(
            "Item 256 pool",
            vec![slot("acct-1", &agent_key, "model-1")],
            ModelPoolRetryPolicy {
                transient_retries: 1,
                backoff_ms: 10,
                cooldown_secs: 60,
            },
        )
        .expect("pool");
    let bot_binding = binding(&pool.id, "acct-1", &agent_key, "model-1");

    let same_chat = harness
        .bots()
        .save(save_request(
            "same-chat",
            bot_binding.clone(),
            PermissionBias::SameAsChat,
        ))
        .expect("same-chat bot");
    let ask = harness
        .bots()
        .save(save_request("ask", bot_binding.clone(), PermissionBias::Ask))
        .expect("ask bot");
    let accept = harness
        .bots()
        .save(save_request(
            "accept",
            bot_binding.clone(),
            PermissionBias::AcceptEdits,
        ))
        .expect("accept bot");
    let full = harness
        .bots()
        .save(save_request(
            "full",
            bot_binding.clone(),
            PermissionBias::FullAccess,
        ))
        .expect("full bot");

    // 1. Chat/Bot main session: explicit bot bias is applied at creation.
    let accept_main = harness
        .start_chat_session(&accept.meta.slug)
        .await
        .expect("accept main session");
    let accept_dto = harness
        .acp()
        .session_permission(&accept_main.session_id)
        .await;
    assert_eq!(accept_dto.effective_tier, PermissionTier::AcceptEdits);
    assert!(accept_dto.confirmed);
    let same_main = harness
        .start_chat_session(&same_chat.meta.slug)
        .await
        .expect("same main session");
    assert_eq!(
        harness
            .acp()
            .session_permission(&same_main.session_id)
            .await
            .effective_tier,
        PermissionTier::Ask,
        "SameAsChat never invents a host override at creation"
    );

    // 2. Origin chat in full access: a SameAsChat dispatch inherits the
    //    confirmed effective tier; explicit bots keep their own tier.
    harness
        .acp()
        .apply_session_permission_tier(
            &same_main.agent_id,
            same_main.session_id.clone(),
            PermissionTier::FullAccess,
        )
        .await
        .expect("origin full access");
    assert_eq!(
        harness
            .acp()
            .session_permission(&same_main.session_id)
            .await
            .effective_tier,
        PermissionTier::FullAccess
    );

    let work_dir = harness.data_dir().join("item256-work");
    std::fs::create_dir_all(&work_dir).expect("work dir");
    for (bot, expected) in [
        (&same_chat, PermissionTier::FullAccess),
        (&ask, PermissionTier::Ask),
        (&accept, PermissionTier::AcceptEdits),
        (&full, PermissionTier::FullAccess),
    ] {
        let package: SessionPackage = harness
            .bots()
            .session_package(&bot.meta.slug)
            .expect("package");
        let driver = AcpBotDriver::new(Arc::clone(harness.acp()), harness.data_dir().to_path_buf());
        let turn = TurnRequest {
            job_id: format!("item256-job-{}", uuid::Uuid::new_v4()),
            bot_slug: bot.meta.slug.clone(),
            ref_id: format!("task:{}", uuid::Uuid::new_v4()),
            kind: BotSessionKind::Task,
            worktree_path: None,
            cwd: work_dir.to_string_lossy().to_string(),
            project_id: None,
            prompt: "check permission".to_string(),
            session_ref: None,
            fresh_session: true,
            origin_session_id: Some(same_main.session_id.0.clone()),
            target_session_id: None,
            title: Some(format!("Item 256 {}", bot.meta.slug)),
            create_home: false,
            allow_archived_target: false,
        };
        let opened = driver
            .open_task_session(&bot.meta.slug, &package, &turn)
            .await
            .expect("open dispatch session");
        let dto = harness.acp().session_permission(&opened.session_id).await;
        assert_eq!(
            dto.effective_tier, expected,
            "bot {} dispatch must resolve the unified tier",
            bot.meta.slug
        );
        assert!(
            dto.confirmed,
            "bot {} dispatch permission must be confirmed",
            bot.meta.slug
        );
        // The harness reuses one installed agent process per key; release
        // kills it in production, so keep it for the next assertion loop and
        // let shutdown reap it once.
    }
    assert_eq!(
        agent.prompt_count(),
        0,
        "opening task sessions does not send a prompt"
    );
    harness.shutdown().await;
}
