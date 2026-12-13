//! Expansion, missing-name detection and stderr filtering for MCP servers.

use std::collections::HashMap;
use std::sync::Arc;

use parking_lot::Mutex;

use super::diagnostics;
use super::vars;
use super::{McpNameValuePair, McpServerConfig};
use crate::secrets::{SecretError, SecretScope, SecretService, SecretVault};

#[derive(Default)]
struct MemoryVault {
    entries: Mutex<HashMap<String, String>>,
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

fn service() -> (SecretService, Arc<MemoryVault>) {
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);
    (service, vault)
}

fn pair(name: &str, value: &str) -> McpNameValuePair {
    McpNameValuePair {
        name: name.to_string(),
        value: value.to_string(),
    }
}

fn stdio(env: Vec<McpNameValuePair>) -> McpServerConfig {
    McpServerConfig {
        id: Some("srv-1".to_string()),
        r#type: Some("stdio".to_string()),
        name: "srv".to_string(),
        command: Some("node".to_string()),
        args: Vec::new(),
        env,
        url: None,
        headers: Vec::new(),
    }
}

fn http(headers: Vec<McpNameValuePair>) -> McpServerConfig {
    McpServerConfig {
        id: Some("srv-1".to_string()),
        r#type: Some("http".to_string()),
        name: "srv".to_string(),
        command: None,
        args: Vec::new(),
        env: Vec::new(),
        url: Some("https://mcp.example.com/mcp".to_string()),
        headers,
    }
}

#[test]
fn placeholders_reads_bare_and_braced_names() {
    assert_eq!(vars::placeholders("${TOKEN}"), vec!["TOKEN"]);
    assert_eq!(vars::placeholders("Bearer $TOKEN"), vec!["TOKEN"]);
    assert_eq!(
        vars::placeholders("${A}-$B-${C}"),
        vec!["A", "B", "C"]
    );
    // Not a placeholder: a lone `$`, a digit, an empty braced form.
    assert_eq!(vars::placeholders("cost is $5"), Vec::<String>::new());
    assert_eq!(vars::placeholders("${}"), Vec::<String>::new());
    assert_eq!(vars::placeholders("${UNCLOSED"), Vec::<String>::new());
    assert_eq!(vars::placeholders("plain"), Vec::<String>::new());
}

#[test]
fn a_vault_value_wins_over_the_host_environment() {
    let (service, _vault) = service();
    service
        .set(SecretScope::Mcp, "srv-1", "TOKEN", "from-vault")
        .unwrap();
    let name = std::env::var("PATH").is_ok();
    assert!(name, "the host environment is readable in this test host");

    let config = stdio(vec![
        pair("TOKEN", "${TOKEN}"),
        pair("PATH_COPY", "$PATH"),
    ]);
    let resolved = vars::resolved(&config, &service);
    assert_eq!(resolved.env[0].value, "from-vault");
    // No vault entry, so the host environment fills it.
    assert_eq!(
        resolved.env[1].value,
        std::env::var("PATH").unwrap_or_default()
    );
    // The stored config keeps its reference: nothing resolved is written back.
    assert_eq!(config.env[0].value, "${TOKEN}");
}

#[test]
fn a_header_value_is_expanded_too() {
    let (service, _vault) = service();
    service
        .set(SecretScope::Mcp, "srv-1", "API_TOKEN", "sk-mcp")
        .unwrap();
    let config = http(vec![
        pair("Authorization", "Bearer ${API_TOKEN}"),
        pair("X-Tenant", "acme"),
    ]);
    let resolved = vars::resolved(&config, &service);
    assert_eq!(resolved.headers[0].value, "Bearer sk-mcp");
    assert_eq!(resolved.headers[1].value, "acme");
}

#[test]
fn a_global_mcp_value_fills_a_server_that_has_none() {
    let (service, _vault) = service();
    service
        .set(SecretScope::Mcp, "global", "SHARED", "shared-value")
        .unwrap();
    let resolved = vars::resolved(&stdio(vec![pair("X", "${SHARED}")]), &service);
    assert_eq!(resolved.env[0].value, "shared-value");
}

#[test]
fn missing_lists_absent_names_once_in_order() {
    let (service, _vault) = service();
    service
        .set(SecretScope::Mcp, "srv-1", "KNOWN", "value")
        .unwrap();
    let config = McpServerConfig {
        headers: vec![pair("X", "${ABSENT_9F3A}")],
        ..stdio(vec![
            pair("A", "${KNOWN}"),
            pair("B", "${ABSENT_9F3A}"),
            pair("C", "$ABSENT_OTHER_7C1"),
        ])
    };
    assert_eq!(
        vars::missing(&config, &service),
        vec!["ABSENT_9F3A".to_string(), "ABSENT_OTHER_7C1".to_string()]
    );
}

#[test]
fn a_config_without_placeholders_has_nothing_missing() {
    let (service, _vault) = service();
    assert!(vars::missing(&stdio(vec![pair("PLAIN", "value")]), &service).is_empty());
}

#[test]
fn npm_warnings_are_dropped_and_the_cause_survives() {
    let raw = vec![
        "npm warn Unknown env config \"always-auth\". This will stop working in the next major version of npm.".to_string(),
        "npm notice".to_string(),
        "> mcp-server@1.0.0 start".to_string(),
        "(node:1234) ExperimentalWarning: Type Stripping is an experimental feature".to_string(),
        "Error: connect ECONNREFUSED 127.0.0.1:7801".to_string(),
    ];
    let kept = diagnostics::filtered(&raw);
    assert_eq!(kept.len(), 1, "kept: {kept:?}");
    assert!(kept[0].contains("ECONNREFUSED"));
    assert_eq!(
        diagnostics::cause(&raw).as_deref(),
        Some("the server refused the connection on that address")
    );
}

#[test]
fn ansi_colour_is_stripped_from_reported_lines() {
    let raw = vec!["\u{1b}[31mError: boom\u{1b}[0m".to_string()];
    assert_eq!(diagnostics::filtered(&raw), vec!["Error: boom"]);
}

#[test]
fn a_missing_binary_is_named_as_the_cause() {
    let raw = vec!["spawn error: ENOENT: no such file or directory".to_string()];
    assert_eq!(
        diagnostics::cause(&raw).as_deref(),
        Some("the launch command was not found on PATH")
    );
}

#[test]
fn an_unrecognizable_stderr_yields_no_cause() {
    assert_eq!(diagnostics::cause(&["something odd happened".to_string()]), None);
}
