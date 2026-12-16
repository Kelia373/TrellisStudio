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
