//! The process identity of a bot's OpenCode channel: one process per
//! `(bot, provider, mcp posture)`, so chats of one bot share it and nothing
//! else does.

use super::{bot_agent_key, provider_agent_key};
use crate::bots::{EngineBinding, EngineKind, MemoryMode, SessionPackage};

fn bot(slug: &str, provider: &str) -> SessionPackage {
    SessionPackage {
        slug: slug.into(),
        name: slug.into(),
        instructions: String::new(),
        memory_mode: MemoryMode::Trellis,
        bot_dir: std::path::PathBuf::from("/bots").join(slug),
        engine_binding: EngineBinding {
            kind: EngineKind::OpenCodeApi,
            agent_id: None,
            provider_id: Some(provider.into()),
            model: None,
            thought_level: None,
            pool_id: None,
            account_id: None,
        },
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        permission_bias: Default::default(),
        extra_args: Vec::new(),
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

#[tokio::test]
async fn background_bot_session_runs_new_permission_prompt_and_close_on_the_same_process() {
    use std::sync::{Arc, Mutex};

    use agent_client_protocol::schema::v1::{ContentBlock, StopReason, TextContent};
    use tokio::sync::mpsc;

    use super::super::{
        AcpCommand, AgentEntry, NewSessionOutcome, SessionCreationContext, SpawnStamp,
    };
    use crate::acp::config::{AgentConfig, SessionId};
    use crate::acp::instruction_overlay::InstructionOverlay;

    fn install_probe(
        manager: &crate::acp::manager::AcpManager,
        id: crate::acp::AgentId,
        events: Arc<Mutex<Vec<String>>>,
    ) {
        let name = id.0.clone();
        let (tx, mut rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = rx.recv().await {
                match command {
                    AcpCommand::NewSession { reply, .. } => {
                        events.lock().unwrap().push(format!("{name}:new"));
                        let _ = reply.send(Ok(NewSessionOutcome {
                            session_id: SessionId(format!("{name}-session")),
                            modes: None,
                            models: None,
                            config_options: None,
                            cwd: None,
                            antigravity_tier: None,
                            agent_id: None,
                            session_binding: None,
                        }));
                    }
                    AcpCommand::SetSessionFullAccess {
                        session_id,
                        enabled,
                        reply,
                    } => {
                        events
                            .lock()
                            .unwrap()
                            .push(format!("{name}:access:{}:{enabled}", session_id.0));
                        let _ = reply.send(Ok(()));
                    }
                    AcpCommand::SendPrompt {
                        session_id,
                        accepted,
                        reply,
                        ..
                    } => {
                        events
                            .lock()
                            .unwrap()
                            .push(format!("{name}:prompt:{}", session_id.0));
                        let _ = accepted.send(Ok(()));
                        let _ = reply.send(Ok(StopReason::EndTurn));
                    }
                    AcpCommand::CloseSession { session_id, reply } => {
                        events
                            .lock()
                            .unwrap()
                            .push(format!("{name}:close:{}", session_id.0));
                        let _ = reply.send(Ok(()));
                    }
                    AcpCommand::CancelPrompt { reply, .. } => {
                        let _ = reply.send(Ok(()));
                    }
                    AcpCommand::OwnsSession { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    AcpCommand::SessionIds { reply } => {
                        let _ = reply.send(Ok(vec![format!("{name}-session")]));
                    }
                    AcpCommand::IsTurnActive { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    AcpCommand::SessionRoots { reply } => {
                        let _ = reply.send(Ok(Vec::new()));
                    }
                    AcpCommand::IsEphemeralSession { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    AcpCommand::Shutdown => break,
                    _ => {}
                }
            }
        });
        let mut capabilities = agent_client_protocol::schema::v1::AgentCapabilities::default();
        capabilities.session_capabilities.close = Some(Default::default());
        manager.agents.lock().insert(
            id,
            AgentEntry {
                command_tx: tx,
                capabilities,
                stable_namespace: None,
                name: "probe".into(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
    }

    let manager = Arc::new(crate::acp::manager::AcpManager::new(Vec::new()));
    let foreground = crate::acp::AgentId("foreground-chat".into());
    let background = crate::acp::AgentId("background-task".into());
    let foreground_events = Arc::new(Mutex::new(Vec::new()));
    let background_events = Arc::new(Mutex::new(Vec::new()));
    install_probe(&manager, foreground.clone(), Arc::clone(&foreground_events));
    install_probe(&manager, background.clone(), Arc::clone(&background_events));

    let launch = crate::acp::manager::AgentLaunch {
        config: AgentConfig {
            trusted_base_config_id: None,
            config_id: Some("acp-registry:opencode".into()),
            name: "OpenCode".into(),
            command: "opencode".into(),
            args: vec!["acp".into()],
            env: Default::default(),
            allow_terminal: false,
        },
        base_config_id: Some("acp-registry:opencode".into()),
        derived_config_id: None,
        account_key: None,
        project_id: None,
        claude: crate::acp::claude_agent::ClaudeLaunchAuth::Unmanaged,
        codex: crate::acp::codex_agent::CodexLaunchAuth::Unmanaged,
        antigravity: crate::acp::antigravity_agent::AntigravityLaunchAuth::Unmanaged,
    };
    manager.record_launch_for_test(&foreground, "foreground-chat", launch.clone());
    manager.record_launch_for_test(&background, "background-chat", launch);

    let mut bot = bot("dev", "apip-1");
    bot.engine_binding.kind = EngineKind::Acp;
    bot.engine_binding.agent_id = Some("opencode".into());
    let temp = tempfile::tempdir().unwrap();
    let make_overlay = || {
        InstructionOverlay::create_with_home(
            temp.path(),
            crate::acp::instruction_overlay::InstructionEngine::CommandCode,
            &bot,
            None,
        )
        .unwrap()
    };
    let key_prefix = format!(
        "bot:acp-opencode:{}:{}:acp-registry:opencode",
        bot.fingerprint, bot.slug
    );
    manager.bot_overlays.lock().insert(
        foreground.clone(),
        super::BotEntry {
            slug: bot.slug.clone(),
            key: format!("{key_prefix}:mcp-on"),
            account_key: None,
            _overlay: super::BotOverlayGuard::Instruction(make_overlay()),
        },
    );
    manager.bot_overlays.lock().insert(
        background.clone(),
        super::BotEntry {
            slug: bot.slug.clone(),
            key: format!("{key_prefix}:mcp-off"),
            account_key: None,
            _overlay: super::BotOverlayGuard::Instruction(make_overlay()),
        },
    );

    let outcome = manager
        .new_session_with_context(
            &foreground,
            "/work".into(),
            Vec::new(),
            SessionCreationContext {
                ephemeral: false,
                bot: Some(bot),
                bot_background: true,
                ..SessionCreationContext::default()
            },
        )
        .await
        .unwrap();
    let carrying = outcome
        .agent_id
        .clone()
        .expect("new session returns the carrying agent id");
    assert_eq!(carrying, background);
    assert_eq!(outcome.session_id.0, "background-task-session");

    // Every follow-up uses the returned agent id, so the foreground chat
    // process is never touched.
    manager
        .set_session_full_access(&carrying, outcome.session_id.clone(), true)
        .await
        .unwrap();
    let started = manager
        .start_prompt(
            &carrying,
            outcome.session_id.clone(),
            vec![ContentBlock::Text(TextContent::new("hello".to_string()))],
            None,
            None,
        )
        .await
        .unwrap();
    manager.wait_prompt(started).await.unwrap();
    manager
        .close_session(&carrying, outcome.session_id.clone())
        .await
        .unwrap();
    manager.kill(&carrying).await.unwrap();

    let bg = background_events.lock().unwrap().clone();
    assert_eq!(
        bg,
        vec![
            "background-task:new".to_string(),
            "background-task:access:background-task-session:true".to_string(),
            "background-task:prompt:background-task-session".to_string(),
            "background-task:close:background-task-session".to_string(),
        ]
    );
    assert!(
        foreground_events.lock().unwrap().is_empty(),
        "the foreground chat process must stay untouched"
    );
}

#[test]
fn edited_instructions_or_skills_change_the_process_reuse_key() {
    let mut edited = bot("dev", "apip-1");
    edited.fingerprint = "digest-v2".into();
    assert_ne!(
        bot_agent_key(&bot("dev", "apip-1"), false),
        bot_agent_key(&edited, false)
    );
    assert_ne!(
        provider_agent_key("apip-1", "codex-acp", &bot("dev", "apip-1"), false),
        provider_agent_key("apip-1", "codex-acp", &edited, false)
    );
}

#[test]
fn chats_of_one_bot_on_one_provider_share_a_process() {
    assert_eq!(
        bot_agent_key(&bot("dev", "apip-1"), false),
        bot_agent_key(&bot("dev", "apip-1"), false)
    );
}

#[test]
fn a_different_bot_or_provider_never_shares_one() {
    let base = bot_agent_key(&bot("dev", "apip-1"), false);
    assert_ne!(base, bot_agent_key(&bot("writer", "apip-1"), false));
    assert_ne!(base, bot_agent_key(&bot("dev", "apip-2"), false));
}

#[test]
fn a_background_task_with_mcp_off_never_shares_the_chat_process() {
    let chat = bot_agent_key(&bot("dev", "apip-1"), false);
    let background = bot_agent_key(&bot("dev", "apip-1"), true);
    assert_ne!(chat, background);
    assert!(background.ends_with("mcp-off"), "{background}");
    assert!(chat.ends_with("mcp-on"), "{chat}");
}

#[test]
fn a_bot_without_a_provider_is_still_a_distinct_identity() {
    let mut orphan = bot("dev", "apip-1");
    orphan.engine_binding.provider_id = None;
    let key = bot_agent_key(&orphan, false);
    assert!(key.contains(":none:"), "{key}");
    assert_ne!(key, bot_agent_key(&bot("dev", "apip-1"), false));
}

#[test]
fn provider_body_process_keys_isolate_provider_body_bot_and_mcp_posture() {
    let dev = bot("dev", "apip-1");
    let base = provider_agent_key("apip-1", "codex-acp", &dev, false);
    assert!(base.starts_with("provider:apip-1:codex-acp:dev:mcp-on"), "{base}");

    // Another provider with the same body and bot is a different live process.
    assert_ne!(
        base,
        provider_agent_key("apip-2", "codex-acp", &dev, false)
    );
    // Another body (e.g. Claude vs Codex) never shares a process.
    assert_ne!(
        base,
        provider_agent_key("apip-1", "claude-acp", &dev, false)
    );
    // Another bot or background (mcp-off) posture is isolated too.
    assert_ne!(
        base,
        provider_agent_key("apip-1", "codex-acp", &bot("writer", "apip-1"), false)
    );
    assert_ne!(
        base,
        provider_agent_key("apip-1", "codex-acp", &dev, true)
    );
    // It never collides with the default OpenCode channel key either.
    assert_ne!(base, bot_agent_key(&dev, false));
}

#[test]
fn forgetting_a_provider_bound_agent_drops_its_process_entry() {
    let manager = crate::acp::AcpManager::new(vec![]);
    let agent = crate::acp::AgentId("uuid-provider".to_string());
    manager.provider_agents.lock().insert(
        agent.clone(),
        super::ProviderAgentEntry {
            slug: "dev".into(),
            key: "provider:apip-1:codex-acp:dev:mcp-on".into(),
            account_key: None,
            _overlay: None,
        },
    );
    manager.forget_provider_agent(&agent);
    assert!(!manager.provider_agents.lock().contains_key(&agent));
}

fn entry(agent: &str, key: &str) -> (crate::acp::AgentId, String) {
    (crate::acp::AgentId(agent.to_string()), key.to_string())
}

#[test]
fn the_same_key_reuses_the_live_process_although_the_id_is_random() {
    let entries = [entry("uuid-1", "bot:apip-1:dev:mcp-on")];
    let live = |agent: &crate::acp::AgentId| agent.0 == "uuid-1";

    let found = super::reusable_agent(
        entries.iter().map(|(agent, key)| (agent, key.as_str())),
        "bot:apip-1:dev:mcp-on",
        live,
    );

    assert_eq!(found.map(|agent| agent.0), Some("uuid-1".to_string()));
}

#[test]
fn a_process_that_is_gone_is_not_reused() {
    let entries = [entry("uuid-1", "bot:apip-1:dev:mcp-on")];

    let found = super::reusable_agent(
        entries.iter().map(|(agent, key)| (agent, key.as_str())),
        "bot:apip-1:dev:mcp-on",
        |_| false,
    );

    assert!(found.is_none());
}

#[test]
fn another_key_or_another_bot_is_never_reused() {
    let entries = [entry("uuid-1", "bot:apip-1:dev:mcp-on")];
    let live = |_: &crate::acp::AgentId| true;

    for key in ["bot:apip-2:dev:mcp-on", "bot:apip-1:writer:mcp-on", "bot:apip-1:dev:mcp-off"] {
        assert!(
            super::reusable_agent(
                entries.iter().map(|(agent, key)| (agent, key.as_str())),
                key,
                live
            )
            .is_none(),
            "{key}"
        );
    }
}

#[test]
fn forgetting_an_agent_drops_its_overlay_entry() {
    let manager = crate::acp::AcpManager::new(vec![]);
    let dir = tempfile::tempdir().unwrap();
    let provider = crate::acp::api_providers::ApiProviderConfig {
        id: "apip-1".into(),
        name: "Relay".into(),
        kind: crate::acp::api_providers::ApiProviderKind::OpenAiCompatible,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into()],
        default_model: None,
        enabled: true,
        agent_id: None,
    };
    let overlay = crate::acp::opencode_overlay::OpenCodeOverlay::create(
        dir.path(),
        None,
        &provider,
        "sk-test",
        Default::default(),
    )
    .unwrap();
    let agent = crate::acp::AgentId("uuid-1".to_string());
    manager.bot_overlays.lock().insert(
        agent.clone(),
        super::BotEntry {
            slug: "dev".into(),
            key: "bot:apip-1:dev:mcp-on".into(),
            account_key: None,
            _overlay: super::BotOverlayGuard::OpenCode(overlay),
        },
    );

    manager.forget_bot_overlay(&agent);

    assert!(!manager.bot_overlays.lock().contains_key(&agent));
}

#[tokio::test]
async fn a_quick_chat_never_starts_on_a_bot_process() {
    let manager = crate::acp::AcpManager::new(vec![]);
    let dir = tempfile::tempdir().unwrap();
    let provider = crate::acp::api_providers::ApiProviderConfig {
        id: "apip-1".into(),
        name: "Relay".into(),
        kind: crate::acp::api_providers::ApiProviderKind::OpenAiCompatible,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into()],
        default_model: None,
        enabled: true,
        agent_id: None,
    };
    let overlay = crate::acp::opencode_overlay::OpenCodeOverlay::create(
        dir.path(),
        None,
        &provider,
        "sk-test",
        Default::default(),
    )
    .unwrap();
    let agent = crate::acp::AgentId("uuid-bot".to_string());
    manager.bot_overlays.lock().insert(
        agent.clone(),
        super::BotEntry {
            slug: "dev".into(),
            key: "bot:apip-1:dev:mcp-on".into(),
            account_key: None,
            _overlay: super::BotOverlayGuard::OpenCode(overlay),
        },
    );

    let error = manager
        .new_session_with_context(
            &agent,
            "/quick".into(),
            Vec::new(),
            crate::acp::manager::SessionCreationContext {
                quick_chat_id: Some("qc-1".into()),
                ..crate::acp::manager::SessionCreationContext::default()
            },
        )
        .await
        .expect_err("quick chat must not reuse a bot overlay process");
    assert!(error.contains("bot process"), "{error}");
}

#[tokio::test]
async fn stopping_a_bot_runtime_drops_only_that_bots_overlays() {
    let manager = crate::acp::AcpManager::new(vec![]);
    let dir = tempfile::tempdir().unwrap();
    let provider = crate::acp::api_providers::ApiProviderConfig {
        id: "apip-1".into(),
        name: "Relay".into(),
        kind: crate::acp::api_providers::ApiProviderKind::OpenAiCompatible,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into()],
        default_model: None,
        enabled: true,
        agent_id: None,
    };
    let overlay = |parent: &std::path::Path| {
        crate::acp::opencode_overlay::OpenCodeOverlay::create(
            parent,
            None,
            &provider,
            "sk-test",
            Default::default(),
        )
        .unwrap()
    };
    let dev = crate::acp::AgentId("uuid-dev".to_string());
    let writer = crate::acp::AgentId("uuid-writer".to_string());
    manager.bot_overlays.lock().insert(
        dev.clone(),
        super::BotEntry {
            slug: "dev".into(),
            key: "bot:apip-1:dev:mcp-on".into(),
            account_key: None,
            _overlay: super::BotOverlayGuard::OpenCode(overlay(dir.path())),
        },
    );
    manager.bot_overlays.lock().insert(
        writer.clone(),
        super::BotEntry {
            slug: "writer".into(),
            key: "bot:apip-1:writer:mcp-on".into(),
            account_key: None,
            _overlay: super::BotOverlayGuard::OpenCode(overlay(dir.path())),
        },
    );

    manager.stop_bot_runtime("dev").await;

    let overlays = manager.bot_overlays.lock();
    assert!(!overlays.contains_key(&dev));
    assert!(overlays.contains_key(&writer));
}

#[test]
fn the_bot_selection_reads_only_its_servers_from_the_host_list() {
    let dir = tempfile::tempdir().unwrap();
    let store = crate::web::store::WebStore::open(
        dir.path().join("store.json"),
        crate::web::store::StorePolicy::default(),
    )
    .unwrap();
    store
        .update_as_host(
            crate::web::mcp_registry::STORE_KEY,
            crate::web::store::unix_ms(),
            |_| {
                serde_json::json!({
                    "_version": 1,
                    "data": [
                        {"id": "s1", "name": "docs", "command": "npx"},
                        {"id": "s2", "name": "other", "command": "npx"}
                    ]
                })
            },
        )
        .unwrap();

    let selected = super::selected_servers(
        &store,
        crate::bots::McpMode::Isolated,
        &["s1".to_string()],
    )
    .expect("isolated selection");
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0]["name"], serde_json::json!("docs"));

    let unknown = super::selected_servers(
        &store,
        crate::bots::McpMode::Isolated,
        &["gone".to_string()],
    )
    .expect("isolated selection");
    assert!(unknown.is_empty(), "a deleted id is skipped, not fatal");

    let none = super::selected_servers(&store, crate::bots::McpMode::Isolated, &[])
        .expect("isolated selection");
    assert!(none.is_empty());

    let inherited = super::selected_servers(
        &store,
        crate::bots::McpMode::Inherit,
        &["s1".to_string()],
    );
    assert!(inherited.is_none(), "inherit leaves the overlay config alone");
}

#[test]
fn path_within_bot_dir_matches_the_folder_and_its_descendants_only() {
    let dir = tempfile::tempdir().unwrap();
    let bot_dir = dir.path().join("bots").join("dev");
    let nested = bot_dir.join("workspace");
    std::fs::create_dir_all(&nested).unwrap();
    let sibling = dir.path().join("bots").join("developer");
    std::fs::create_dir_all(&sibling).unwrap();

    assert!(super::path_within_bot_dir(&bot_dir, &bot_dir));
    assert!(super::path_within_bot_dir(&nested, &bot_dir));
    assert!(!super::path_within_bot_dir(&sibling, &bot_dir));
    assert!(!super::path_within_bot_dir(dir.path(), &bot_dir));
}

#[test]
fn bot_runtime_config_id_names_its_slug_without_confusing_siblings() {
    assert!(super::bot_runtime_matches_slug(
        "bot:apip-1:dev:mcp-on",
        "dev"
    ));
    assert!(super::bot_runtime_matches_slug(
        "bot:apip-1:dev:mcp-off",
        "dev"
    ));
    assert!(!super::bot_runtime_matches_slug(
        "bot:apip-1:developer:mcp-on",
        "dev"
    ));
    assert!(!super::bot_runtime_matches_slug(
        "acp-registry:codex-acp",
        "dev"
    ));
}

#[tokio::test]
async fn stopping_all_bot_agents_kills_live_acp_agents_working_in_the_bot_folder() {
    let manager = crate::acp::AcpManager::new(vec![]);
    let dir = tempfile::tempdir().unwrap();
    let bot_dir = dir.path().join("bots").join("dev");
    let bot_workspace = bot_dir.join("workspace");
    let other_root = dir.path().join("repo");
    std::fs::create_dir_all(&bot_workspace).unwrap();
    std::fs::create_dir_all(&other_root).unwrap();
    let bot_agent = crate::acp::AgentId("uuid-acp-bot".to_string());
    let other_agent = crate::acp::AgentId("uuid-other".to_string());
    manager.install_test_agent_with_session_roots(
        bot_agent.clone(),
        vec![("session-bot".to_string(), bot_workspace, false)],
    );
    manager.install_test_agent_with_session_roots(
        other_agent.clone(),
        vec![("session-other".to_string(), other_root, false)],
    );

    manager.stop_all_bot_agents("dev", &bot_dir).await;

    let live = manager.list_agents();
    assert!(!live.contains(&bot_agent), "the bot's live ACP agent was stopped");
    assert!(live.contains(&other_agent), "unrelated agents stay alive");
}

#[tokio::test]
async fn stopping_all_bot_agents_drops_only_that_bots_overlays() {
    let manager = crate::acp::AcpManager::new(vec![]);
    let dir = tempfile::tempdir().unwrap();
    let bot_dir = dir.path().join("bots").join("dev");
    std::fs::create_dir_all(&bot_dir).unwrap();
    let provider = crate::acp::api_providers::ApiProviderConfig {
        id: "apip-1".into(),
        name: "Relay".into(),
        kind: crate::acp::api_providers::ApiProviderKind::OpenAiCompatible,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into()],
        default_model: None,
        enabled: true,
        agent_id: None,
    };
    let overlay = |parent: &std::path::Path| {
        crate::acp::opencode_overlay::OpenCodeOverlay::create(
            parent,
            None,
            &provider,
            "sk-test",
            Default::default(),
        )
        .unwrap()
    };
    let dev = crate::acp::AgentId("uuid-dev".to_string());
    let writer = crate::acp::AgentId("uuid-writer".to_string());
    manager.bot_overlays.lock().insert(
        dev.clone(),
        super::BotEntry {
            slug: "dev".into(),
            key: "bot:apip-1:dev:mcp-on".into(),
            account_key: None,
            _overlay: super::BotOverlayGuard::OpenCode(overlay(dir.path())),
        },
    );
    manager.bot_overlays.lock().insert(
        writer.clone(),
        super::BotEntry {
            slug: "writer".into(),
            key: "bot:apip-1:writer:mcp-on".into(),
            account_key: None,
            _overlay: super::BotOverlayGuard::OpenCode(overlay(dir.path())),
        },
    );

    manager.stop_all_bot_agents("dev", &bot_dir).await;

    let overlays = manager.bot_overlays.lock();
    assert!(!overlays.contains_key(&dev));
    assert!(overlays.contains_key(&writer));
}

#[test]
fn the_bot_flags_follow_the_acp_subcommand_one_entry_each() {
    let mut package = bot("dev", "apip-1");
    package.extra_args = vec!["--fast".into(), "--no-color".into()];

    assert_eq!(
        super::bot_agent_args(&package),
        vec!["acp", "--fast", "--no-color"]
    );
    assert_eq!(super::bot_agent_args(&bot("dev", "apip-1")), vec!["acp"]);
}
