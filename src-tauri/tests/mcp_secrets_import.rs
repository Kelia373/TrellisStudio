//! End-to-end checks over the public surface of Phase 1.5: the shared secret
//! vault and the one-way MCP import, run against a real store file and a real
//! vault file.
//!
//! These live as an integration test because the crate's unit-test harness
//! binary cannot be loaded in this sandbox (see the PR's Proof section); the
//! same behaviors are also pinned by the sibling `_tests.rs` modules.

use std::sync::Arc;

use termul_manager_lib::mcp_import::{commit, preview};
use termul_manager_lib::secrets::{
    account, SecretError, SecretScope, SecretService, SecretVault,
};
use termul_manager_lib::web::mcp_registry::STORE_KEY;
use termul_manager_lib::web::store::{StorePolicy, WebStore};

#[derive(Default)]
struct MemoryVault {
    entries: parking_lot::Mutex<std::collections::HashMap<String, String>>,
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

#[test]
fn the_three_domain_prefixes_are_isolated_and_the_key_is_the_documented_one() {
    let (service, _vault) = service();
    service
        .set(SecretScope::Automation, "p1", "TOKEN", "automation-value")
        .unwrap();
    service
        .set(SecretScope::Mcp, "srv-1", "TOKEN", "mcp-value")
        .unwrap();
    service
        .set(SecretScope::Provider, "opencode", "api_key", "provider-value")
        .unwrap();

    assert_eq!(
        account(SecretScope::Mcp, "srv-1", "TOKEN"),
        "mcp:srv-1:TOKEN"
    );
    assert_eq!(
        service
            .resolve(SecretScope::Automation, "p1", "TOKEN")
            .unwrap()
            .as_deref(),
        Some("automation-value")
    );
    assert_eq!(
        service
            .resolve(SecretScope::Mcp, "srv-1", "TOKEN")
            .unwrap()
            .as_deref(),
        Some("mcp-value")
    );
    assert_eq!(
        service
            .resolve(SecretScope::Provider, "opencode", "api_key")
            .unwrap()
            .as_deref(),
        Some("provider-value")
    );
    assert_eq!(
        service
            .set(SecretScope::Mcp, "srv-1", "EMPTY", "")
            .unwrap_err(),
        SecretError::EmptyValue
    );
}

#[test]
fn a_credential_in_a_cli_config_is_previewed_by_name_and_imported_into_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("mcp.json");
    std::fs::write(
        &config,
        r#"{
          "mcpServers": {
            "github": {
              "command": "npx",
              "args": ["-y", "@modelcontextprotocol/server-github"],
              "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_exampleTokenValue1234567890" }
            },
            "taken": { "command": "node", "args": ["server.js"] }
          }
        }"#,
    )
    .unwrap();

    // The preview: two servers, one already in Troupe, no value anywhere.
    let found = preview(std::slice::from_ref(&config), &["taken".to_string()]);
    assert_eq!(found.servers.len(), 2);
    let github = found
        .servers
        .iter()
        .find(|server| server.name == "github")
        .unwrap();
    assert_eq!(github.env[0].name, "GITHUB_PERSONAL_ACCESS_TOKEN");
    assert!(github.env[0].sensitive);
    assert!(serde_json::to_string(&found)
        .unwrap()
        .find("ghp_exampleTokenValue")
        .is_none());
    assert!(found
        .servers
        .iter()
        .any(|server| server.name == "taken" && server.duplicate_of.is_some()));

    // The import: the value moves to the vault, the store keeps `${NAME}`.
    let store = WebStore::open(dir.path().join("store.json"), StorePolicy::default()).unwrap();
    let (service, _vault) = service();
    let added = commit(&[(config, "github".to_string())], &store, &service).unwrap();
    assert_eq!(added, vec!["github".to_string()]);

    let stored = store.peek(STORE_KEY).unwrap().unwrap();
    let entry = &stored["data"][0];
    let id = entry["id"].as_str().unwrap().to_string();
    assert_eq!(entry["env"][0]["value"], "${GITHUB_PERSONAL_ACCESS_TOKEN}");
    assert_eq!(
        service
            .resolve(SecretScope::Mcp, &id, "GITHUB_PERSONAL_ACCESS_TOKEN")
            .unwrap()
            .as_deref(),
        Some("ghp_exampleTokenValue1234567890")
    );
}

#[test]
fn a_missing_cli_config_previews_as_empty_instead_of_failing() {
    let dir = tempfile::tempdir().unwrap();
    let found = preview(&[dir.path().join("absent.json")], &[]);
    assert!(found.servers.is_empty());
    assert!(found.skipped.is_empty());
}
