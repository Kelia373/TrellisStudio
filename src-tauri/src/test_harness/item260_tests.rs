//! Item #260 regressions on the real headless harness:
//! - a quick chat (non-bot session) never receives bot/item tools, bot
//!   instructions or a bot MCP child;
//! - a quick chat never shares a bot session's `troupe` MCP server identity,
//!   so an engine that caches MCP children by server name cannot reuse the
//!   bot child for a plain chat;
//! - `kind: "quick"` + a bot binding is refused at both the WS and manager
//!   boundaries.

use std::sync::Arc;

use super::*;
use crate::acp::config::AgentId;
use crate::acp::host_mcp::{ENV_BOT_COMPOSIO, ENV_BOT_ITEMS, ENV_BOT_MEMORY};
use crate::acp::manager::SessionCreationContext;
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::EngineKind;

fn bot_binding(agent_key: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: Some("m".into()),
        thought_level: None,
        pool_id: None,
        account_id: None,
    }
}

fn env_flag(env: &[(String, String)], name: &str) -> bool {
    env.iter()
        .any(|(key, value)| key == name && value.trim() == "1")
}

fn server_by_name<'a>(
    servers: &'a [crate::acp::manager::harness::HarnessSessionMcpServer],
    name: &str,
) -> Option<&'a crate::acp::manager::harness::HarnessSessionMcpServer> {
    servers.iter().find(|server| server.name == name)
}

#[tokio::test(flavor = "current_thread")]
async fn item260_quick_chat_never_shares_bot_mcp_tools_or_server_identity() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("item260-quick");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().new_session_ok().new_session_ok(),
    );
    harness
        .create_bot("Writer", bot_binding(&agent_key))
        .expect("writer bot");
    let package = harness
        .bots()
        .session_package("writer")
        .expect("bot package");
    let bot_folder = harness
        .bots()
        .get("writer")
        .expect("bot view")
        .folder_path;
    std::fs::create_dir_all(&bot_folder).expect("bot folder");

    // Bot chat on the fake agent process (bot-bound session/new).
    let bot_outcome = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            bot_folder,
            Vec::new(),
            SessionCreationContext {
                bot: Some(package.clone()),
                bot_session_kind: Some(BotSessionKind::Chat),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("bot session");

    // Quick chat on the SAME fake agent process: a shared language server
    // situation where an engine caches MCP children by server name.
    let quick_root = tempfile::tempdir().expect("quick chat root");
    let _quick_root_guard =
        crate::acp::quick_chat::set_quick_chat_root_for_test(quick_root.path());
    let (quick_chat_id, quick_cwd) =
        crate::acp::quick_chat::prepare_new_chat_dir().expect("quick chat folder");
    let quick_outcome = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            quick_cwd.to_string_lossy().into_owned(),
            Vec::new(),
            SessionCreationContext {
                quick_chat_id: Some(quick_chat_id.clone()),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("quick chat session");

    let captured = agent.new_session_mcp_servers();
    assert_eq!(captured.len(), 2, "two session/new calls: {captured:?}");
    let bot_servers = captured
        .iter()
        .find(|entry| entry.session_id == bot_outcome.session_id.0)
        .expect("bot session/new captured");
    let quick_servers = captured
        .iter()
        .find(|entry| entry.session_id == quick_outcome.session_id.0)
        .expect("quick session/new captured");

    let bot_troupe = bot_servers
        .servers
        .iter()
        .find(|server| server.name.starts_with("troupe_bot_"))
        .expect("bot session gets a token-scoped troupe server");
    assert!(
        env_flag(&bot_troupe.env, ENV_BOT_ITEMS),
        "bot session keeps bot item/peer tools"
    );
    assert!(
        env_flag(&bot_troupe.env, ENV_BOT_MEMORY),
        "Trellis-memory bot keeps its memory tools"
    );

    let quick_troupe = server_by_name(&quick_servers.servers, "troupe")
        .expect("quick chat gets the plain troupe server");
    assert!(
        !env_flag(&quick_troupe.env, ENV_BOT_ITEMS)
            && !env_flag(&quick_troupe.env, ENV_BOT_MEMORY)
            && !env_flag(&quick_troupe.env, ENV_BOT_COMPOSIO),
        "quick chat injects no bot/memory/composio tool flags: {:?}",
        quick_troupe.env
    );
    assert_ne!(
        quick_troupe.name, bot_troupe.name,
        "a quick chat never reuses a bot session's MCP server identity"
    );
    let quick_tools = crate::acp::host_mcp::bot_tools::tool_set(
        env_flag(&quick_troupe.env, ENV_BOT_MEMORY),
        env_flag(&quick_troupe.env, ENV_BOT_ITEMS),
        env_flag(&quick_troupe.env, ENV_BOT_COMPOSIO),
    );
    let quick_tool_names: Vec<String> = quick_tools
        .iter()
        .map(|tool| tool.name.to_string())
        .collect();
    assert!(
        !quick_tool_names.iter().any(|name| name == "bot_send"),
        "quick chat never lists bot_send: {quick_tool_names:?}"
    );
    assert!(
        !quick_tool_names.iter().any(|name| name.starts_with("bot_item_")),
        "quick chat never lists bot_item_* tools: {quick_tool_names:?}"
    );
    assert!(
        !quick_tool_names.iter().any(|name| name.starts_with("bot_memory_")),
        "quick chat never lists bot_memory_* tools: {quick_tool_names:?}"
    );
    let quick_meta = harness
        .persistence()
        .metadata(&quick_outcome.session_id.0)
        .expect("quick chat metadata");
    assert!(quick_meta.bot_slug.is_none());
    assert_eq!(
        quick_meta.quick_chat_id.as_deref(),
        Some(quick_chat_id.as_str())
    );

    harness.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn item260_quick_chat_with_a_bot_binding_is_refused() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("item260-refuse");
    let agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().new_session_ok(),
    );
    harness
        .create_bot("Writer", bot_binding(&agent_key))
        .expect("writer bot");
    let package = harness
        .bots()
        .session_package("writer")
        .expect("bot package");

    // Manager boundary: a quick chat never carries a bot package, even when a
    // direct caller passes both.
    let cwd = harness.data_dir().join("quick-refused");
    std::fs::create_dir_all(&cwd).expect("cwd");
    let error = harness
        .acp()
        .new_session_with_context(
            &AgentId(agent_key.clone()),
            cwd.to_string_lossy().into_owned(),
            Vec::new(),
            SessionCreationContext {
                quick_chat_id: Some("item260-refused".into()),
                bot: Some(package),
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect_err("quick chat with a bot must be refused");
    assert!(error.contains("quick chat"), "{error}");
    assert_eq!(
        agent.new_session_attempts(),
        0,
        "a refused quick+bot create never reaches session/new"
    );

    // WS boundary: the same refusal happens before the quick folder or bot
    // package is prepared.
    let registry = Arc::new(crate::web::project_registry::ProjectRegistry::new());
    let reply = crate::web::ws::projects::handle_create_session(
        "item260-ws".to_string(),
        &serde_json::json!({
            "agentId": agent_key,
            "kind": "quick",
            "botSlug": "writer"
        }),
        harness.acp(),
        &registry,
        None,
        Some(harness.bots()),
    )
    .await;
    assert!(!reply.ok, "quick chat must refuse botSlug: {reply:?}");
    let error = reply.err.expect("error");
    assert_eq!(error.code, "unsupported");
    assert!(error.message.contains("bot"), "{}", error.message);
    assert_eq!(agent.new_session_attempts(), 0);

    harness.shutdown().await;
}
