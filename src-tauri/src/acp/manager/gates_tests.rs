//! What the agent actually receives: the resolved value, not the `${VAR}`
//! reference the config stores — and a server whose value is missing is
//! dropped instead of starting with an empty one.

use std::collections::HashMap;
use std::sync::Arc;

use agent_client_protocol::schema::v1::{EnvVariable, HttpHeader, McpServerHttp, McpServerStdio};

use super::*;
use crate::acp::mcp_probe::McpNameValuePair;
use crate::secrets::{SecretError, SecretScope, SecretVault};

#[derive(Default)]
struct MemoryVault {
    entries: parking_lot::Mutex<HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().remove(account);
        Ok(())
    }
}

fn service_with(entries: &[(&str, &str, &str)]) -> (SecretService, Arc<MemoryVault>) {
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);
    for (owner, name, value) in entries {
        service
            .set(SecretScope::Mcp, owner, name, value)
            .expect("the test vault accepts a write");
    }
    (service, vault)
}

fn stdio(name: &str, env: &[(&str, &str)]) -> McpServer {
    McpServer::Stdio(
        McpServerStdio::new(name.to_string(), "/usr/bin/true").env(
            env.iter()
                .map(|(name, value)| EnvVariable::new(name.to_string(), value.to_string()))
                .collect::<Vec<_>>(),
        ),
    )
}

fn http(name: &str, headers: &[(&str, &str)]) -> McpServer {
    let mut server = McpServerHttp::new(name.to_string(), "https://mcp.example.com/mcp");
    server.headers = headers
        .iter()
        .map(|(name, value)| HttpHeader::new(name.to_string(), value.to_string()))
        .collect();
    McpServer::Http(server)
}

fn env_of(server: &McpServer) -> Vec<(String, String)> {
    match server {
        McpServer::Stdio(stdio) => stdio
            .env
            .iter()
            .map(|pair| (pair.name.clone(), pair.value.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

fn headers_of(server: &McpServer) -> Vec<(String, String)> {
    match server {
        McpServer::Http(http) => http
            .headers
            .iter()
            .map(|pair| (pair.name.clone(), pair.value.clone()))
            .collect(),
        _ => Vec::new(),
    }
}

#[test]
fn a_vault_value_reaches_the_agent_instead_of_the_reference() {
    let (service, _vault) = service_with(&[("srv-1", "TOKEN", "sk-live-value")]);
    let original = stdio("github", &[("GITHUB_TOKEN", "${TOKEN}")]);

    let sent = expand_mcp_secret_vars_with(vec![original.clone()], &service, |_| {
        Some("srv-1".to_string())
    });

    assert_eq!(
        env_of(&sent[0]),
        vec![("GITHUB_TOKEN".to_string(), "sk-live-value".to_string())]
    );
    // The config the host keeps still holds the reference.
    assert_eq!(
        env_of(&original),
        vec![("GITHUB_TOKEN".to_string(), "${TOKEN}".to_string())]
    );
}

#[test]
fn an_http_header_is_expanded_too() {
    let (service, _vault) = service_with(&[("srv-1", "API_TOKEN", "sk-mcp")]);
    let sent = expand_mcp_secret_vars_with(
        vec![http("docs", &[("Authorization", "Bearer ${API_TOKEN}")])],
        &service,
        |_| Some("srv-1".to_string()),
    );

    assert_eq!(
        headers_of(&sent[0]),
        vec![("Authorization".to_string(), "Bearer sk-mcp".to_string())]
    );
}

#[test]
fn a_server_whose_value_is_missing_is_skipped_and_the_rest_still_go() {
    let (service, _vault) = service_with(&[("srv-1", "TOKEN", "sk-live")]);
    let sent = expand_mcp_secret_vars_with(
        vec![
            stdio("good", &[("K", "${TOKEN}")]),
            stdio("broken", &[("K", "${ABSENT_9F3A}")]),
        ],
        &service,
        |_| Some("srv-1".to_string()),
    );

    let names: Vec<&str> = sent
        .iter()
        .filter_map(|server| match server {
            McpServer::Stdio(stdio) => Some(stdio.name.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(names, vec!["good"]);
}

#[test]
fn a_server_without_a_registry_id_falls_back_to_its_name() {
    let (service, _vault) = service_with(&[("github", "TOKEN", "sk-by-name")]);
    let sent = expand_mcp_secret_vars_with(
        vec![stdio("github", &[("K", "${TOKEN}")])],
        &service,
        |_| None,
    );

    assert_eq!(
        env_of(&sent[0]),
        vec![("K".to_string(), "sk-by-name".to_string())]
    );
}

#[test]
fn the_host_environment_still_fills_a_placeholder() {
    let (service, _vault) = service_with(&[]);
    let host_path = std::env::var("PATH").unwrap_or_default();
    let sent = expand_mcp_secret_vars_with(
        vec![stdio("env", &[("PATH_COPY", "$PATH")])],
        &service,
        |_| None,
    );

    assert_eq!(
        env_of(&sent[0]),
        vec![("PATH_COPY".to_string(), host_path)]
    );
}

#[test]
fn a_literal_value_is_left_alone() {
    let (service, _vault) = service_with(&[]);
    let sent = expand_mcp_secret_vars_with(
        vec![stdio("plain", &[("DEBUG", "1"), ("COST", "costs $5")])],
        &service,
        |_| None,
    );

    assert_eq!(
        env_of(&sent[0]),
        vec![
            ("DEBUG".to_string(), "1".to_string()),
            ("COST".to_string(), "costs $5".to_string()),
        ]
    );
}

#[test]
fn the_probe_view_and_the_sent_config_agree_on_names_and_transport() {
    let config = probe_config_of(&http("docs", &[("X-Tenant", "acme")])).expect("http maps");
    assert_eq!(config.name, "docs");
    assert_eq!(config.transport(), "http");
    assert_eq!(
        config.headers,
        vec![McpNameValuePair {
            name: "X-Tenant".to_string(),
            value: "acme".to_string(),
        }]
    );

    let stdio_config = probe_config_of(&stdio("files", &[])).expect("stdio maps");
    assert_eq!(stdio_config.command.as_deref(), Some("/usr/bin/true"));
}

