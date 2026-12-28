use super::*;
use crate::bots::{McpMode, SessionPackage};

fn server(name: &str) -> McpServer {
    McpServer::Stdio(McpServerStdio::new(
        name.to_string(),
        std::path::PathBuf::from("sh"),
    ))
}

fn package(mode: McpMode, ids: &[&str]) -> SessionPackage {
    SessionPackage {
        slug: "dev".into(),
        name: "Dev".into(),
        instructions: String::new(),
        memory_mode: crate::bots::MemoryMode::Trellis,
        bot_dir: std::path::PathBuf::from("/bots/dev"),
        engine_binding: Default::default(),
        mcp_mode: mode,
        mcp_server_ids: ids.iter().map(|id| (*id).to_string()).collect(),
        permission_bias: Default::default(),
        extra_args: Vec::new(),
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

#[test]
fn isolated_bot_keeps_only_selected_wire_servers_and_empty_means_zero() {
    let entries = vec![
        serde_json::json!({"id": "srv-a", "name": "Docs"}),
        serde_json::json!({"id": "srv-b", "name": "Search"}),
    ];
    let wire = || vec![server("Docs"), server("Search")];
    let isolated = package(McpMode::Isolated, &["srv-a"]);
    let kept = filter_bot_mcp_servers(Some(&isolated), wire(), &entries);
    assert_eq!(kept.len(), 1);
    match &kept[0] {
        McpServer::Stdio(stdio) => assert_eq!(stdio.name, "Docs"),
        _ => panic!("expected stdio"),
    }

    let empty = package(McpMode::Isolated, &[]);
    assert!(filter_bot_mcp_servers(Some(&empty), wire(), &entries).is_empty());

    let inherited = package(McpMode::Inherit, &["srv-a"]);
    assert_eq!(
        filter_bot_mcp_servers(Some(&inherited), wire(), &entries).len(),
        2
    );
}

#[test]
fn private_bot_tools_merge_over_globals_and_win_name_clashes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".trellis")).unwrap();
    std::fs::write(
        dir.path().join(".trellis/bot-tools.json"),
        serde_json::json!({
            "servers": [
                { "name": "Docs", "command": "private-docs" },
                { "name": "Local", "url": "https://local.example/mcp" }
            ]
        })
        .to_string(),
    )
    .unwrap();
    let entries = vec![
        serde_json::json!({"id": "srv-a", "name": "Docs"}),
        serde_json::json!({"id": "srv-b", "name": "Search"}),
    ];
    let names = |servers: &[McpServer]| -> Vec<String> {
        servers.iter().map(server_name_or_transport).collect()
    };
    let wire = || vec![server("Docs"), server("Search")];

    let isolated = {
        let mut bot = package(McpMode::Isolated, &["srv-a"]);
        bot.bot_dir = dir.path().to_path_buf();
        bot
    };
    assert_eq!(
        names(&bot_mcp_servers(Some(&isolated), wire(), &entries)),
        vec!["Docs", "Local"],
        "the selected global Docs is shadowed by the private one; Local joins; Search stays out"
    );
    let shadowed = bot_mcp_servers(Some(&isolated), wire(), &entries);
    let stdio_name = match &shadowed[0] {
        McpServer::Stdio(stdio) => stdio.command.to_string_lossy().to_string(),
        other => panic!("expected private Docs stdio, got {other:?}"),
    };
    assert_eq!(stdio_name, "private-docs");

    let empty = {
        let mut bot = package(McpMode::Isolated, &[]);
        bot.bot_dir = dir.path().to_path_buf();
        bot
    };
    assert_eq!(
        names(&bot_mcp_servers(Some(&empty), wire(), &entries)),
        vec!["Docs", "Local"],
        "an isolated empty global selection still keeps the bot's private servers"
    );
}
