//! What a session keeps when an agent cannot speak every transport: the servers
//! it can start, and the names of the ones it cannot.

use agent_client_protocol::schema::v1::{
    AgentCapabilities, McpCapabilities, McpServerHttp, McpServerSse, McpServerStdio,
};

use super::*;

fn server(name: &str, transport: &str) -> McpServer {
    match transport {
        "http" => McpServer::Http(McpServerHttp::new(name, "https://mcp.example.com/mcp")),
        "sse" => McpServer::Sse(McpServerSse::new(name, "https://mcp.example.com/sse")),
        _ => McpServer::Stdio(McpServerStdio::new(name, "/usr/bin/true")),
    }
}

fn capabilities(http: bool, sse: bool) -> AgentCapabilities {
    AgentCapabilities::new().mcp_capabilities(McpCapabilities::new().http(http).sse(sse))
}

#[test]
fn a_stdio_only_agent_keeps_stdio_and_loses_the_rest_by_name() {
    let (kept, skipped) = usable_mcp_servers(
        &capabilities(false, false),
        vec![server("files", "stdio"), server("docs", "http"), server("events", "sse")],
    );

    assert_eq!(kept.len(), 1);
    assert_eq!(server_name(&kept[0]), Some("files"));
    assert_eq!(skipped, vec!["docs".to_string(), "events".to_string()]);
}

#[test]
fn an_agent_that_speaks_http_keeps_it() {
    let (kept, skipped) =
        usable_mcp_servers(&capabilities(true, false), vec![server("docs", "http"), server("events", "sse")]);

    assert_eq!(kept.len(), 1);
    assert_eq!(server_name(&kept[0]), Some("docs"));
    assert_eq!(skipped, vec!["events".to_string()]);
}

#[test]
fn every_transport_supported_skips_nothing() {
    let (kept, skipped) = usable_mcp_servers(
        &capabilities(true, true),
        vec![server("files", "stdio"), server("docs", "http"), server("events", "sse")],
    );

    assert_eq!(kept.len(), 3);
    assert!(skipped.is_empty());
}
