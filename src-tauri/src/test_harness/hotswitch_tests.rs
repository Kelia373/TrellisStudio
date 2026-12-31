//! Headless integration coverage for Item #239: bot hot-switch restores the
//! Bot identity (botSlug/botHome/Bot cwd) and applies the target account/model
//! override without touching the original session's binding.

use std::fs;

use super::*;
use crate::acp::session_persistence::BotSessionKind;
use crate::acp::AgentId;
use crate::bots::EngineKind;

fn bot_binding(agent_key: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: Some("old-model".into()),
        thought_level: None,
        pool_id: None,
        account_id: Some("codex:old".into()),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn hot_switch_preserves_bot_slug_and_home_and_applies_target_account_and_model() {
    let harness = TestHarness::new().await.expect("harness");
    let old_agent_key = harness.unique_agent_key("bot-switch-old");
    let new_agent_key = harness.unique_agent_key("bot-switch-new");
    let old_agent = harness.install_agent(
        &old_agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let new_agent = harness.install_agent(
        &new_agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );
    harness
        .create_bot("writer", bot_binding(&old_agent_key))
        .expect("bot");
    let package = harness
        .bots()
        .session_package("writer")
        .expect("bot package");
    let cwd = package.bot_dir.to_string_lossy().into_owned();
    fs::create_dir_all(&cwd).expect("bot cwd");

    // Original Bot home session in the Bot folder (not a registered project).
    let old = harness
        .acp()
        .new_session_with_context(
            &AgentId(old_agent_key.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_home: true,
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("old home");
    assert_eq!(
        harness
            .persistence()
            .metadata(&old.session_id.0)
            .unwrap()
            .bot_home,
        Some(true)
    );

    // Hot switch to another agent/account/model: the host must accept the Bot
    // cwd and the new session keeps the Bot identity while applying the
    // target account + model override.
    let switched = harness
        .acp()
        .new_session_with_context(
            &AgentId(new_agent_key.clone()),
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_home: true,
                bot_session_kind: Some(BotSessionKind::Chat),
                account_key: Some("codex:work".into()),
                model_id: Some("target-model".into()),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("switched session");
    assert_eq!(
        switched.agent_id.as_ref().map(|id| id.0.as_str()),
        Some(new_agent_key.as_str())
    );
    let metadata = harness
        .persistence()
        .metadata(&switched.session_id.0)
        .expect("switched metadata");
    assert_eq!(metadata.bot_slug.as_deref(), Some("writer"));
    assert_eq!(metadata.bot_home, Some(true));
    assert_eq!(metadata.cwd, std::path::PathBuf::from(&cwd));
    assert_eq!(
        harness
            .persistence()
            .metadata(&old.session_id.0)
            .unwrap()
            .bot_home,
        None,
        "the new home supersedes the old one atomically"
    );

    // The first handoff prompt runs on the target agent.
    assert_eq!(
        harness
            .chat_turn(
                &ChatSession {
                    session_id: switched.session_id.clone(),
                    agent_id: AgentId(new_agent_key.clone()),
                    binding: SessionActiveBinding {
                        account_id: Some("codex:work".into()),
                        agent_id: new_agent_key.clone(),
                        model_id: Some("target-model".into()),
                        thinking_level: None,
                        pool_id: None,
                    },
                    cwd: cwd.clone(),
                },
                "handoff with target model"
            )
            .await
            .expect("handoff turn"),
        StopReason::EndTurn
    );
    assert_eq!(new_agent.prompt_count(), 1);
    assert_eq!(old_agent.prompt_count(), 0);

    // Package override mapping for both OAuth/ACP and API-provider accounts.
    // The agent config id comes from the routing decision, never a process id.
    let mut overridden = package.clone();
    overridden.engine_binding.agent_id = Some(new_agent_key.clone());
    crate::acp::manager::apply_bot_binding_override(
        &mut overridden,
        "codex:work",
        Some("target-model"),
    );
    assert_eq!(overridden.engine_binding.kind, EngineKind::Acp);
    assert_eq!(
        overridden.engine_binding.account_id.as_deref(),
        Some("codex:work")
    );
    assert_eq!(
        overridden.engine_binding.agent_id.as_deref(),
        Some(new_agent_key.as_str())
    );
    assert_eq!(overridden.engine_binding.model.as_deref(), Some("target-model"));

    let mut provider = package.clone();
    crate::acp::manager::apply_bot_binding_override(
        &mut provider,
        "provider:alpha",
        Some("deepseek-chat"),
    );
    assert_eq!(provider.engine_binding.kind, EngineKind::OpenCodeApi);
    assert_eq!(provider.engine_binding.provider_id.as_deref(), Some("alpha"));
    assert_eq!(
        provider.engine_binding.account_id.as_deref(),
        Some("provider:alpha")
    );
    assert_eq!(
        provider.engine_binding.model.as_deref(),
        Some("deepseek-chat")
    );

    harness.shutdown().await;
}
