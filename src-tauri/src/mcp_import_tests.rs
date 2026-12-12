//! Reading another CLI's MCP config: what the preview shows, what it marks as
//! a credential, what it treats as a duplicate, and that a broken or missing
//! file never fails the screen.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::json;

use super::{candidate_paths, commit, looks_sensitive, parse_file, preview};
use crate::secrets::{SecretService, SecretVault};
use crate::web::mcp_registry::STORE_KEY;
use crate::web::store::{StorePolicy, WebStore};

fn write(dir: &std::path::Path, name: &str, text: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, text).unwrap();
    path
}

const COMMANDCODE: &str = r#"{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_exampleTokenValue1234567890" }
    },
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer sk-abc123", "X-Tenant": "acme" }
    }
  }
}"#;

#[test]
fn one_file_yields_its_servers_with_their_transport_and_names() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "mcp.json", COMMANDCODE);

    let found = preview(std::slice::from_ref(&path), &[]);

    assert_eq!(found.skipped, Vec::new());
    assert_eq!(found.sources.len(), 1);
    assert_eq!(found.sources[0].servers, 2);
    let github = found
        .servers
        .iter()
        .find(|server| server.name == "github")
        .unwrap();
    assert_eq!(github.transport, "stdio");
    assert_eq!(github.command.as_deref(), Some("npx"));
    assert_eq!(github.args.len(), 2);
    assert_eq!(github.env[0].name, "GITHUB_PERSONAL_ACCESS_TOKEN");
    assert!(github.env[0].has_value);
    let docs = found
        .servers
        .iter()
        .find(|server| server.name == "docs")
        .unwrap();
    assert_eq!(docs.transport, "http");
    assert_eq!(docs.url.as_deref(), Some("https://mcp.example.com/mcp"));
    assert_eq!(docs.headers.len(), 2);
    // The value itself is never part of the preview.
    let shown = serde_json::to_string(&found).unwrap();
    assert!(!shown.contains("ghp_exampleTokenValue"));
    assert!(!shown.contains("sk-abc123"));
}

#[test]
fn a_credential_is_marked_and_a_plain_header_is_not() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "mcp.json", COMMANDCODE);
    let found = preview(&[path], &[]);

    let docs = found
        .servers
        .iter()
        .find(|server| server.name == "docs")
        .unwrap();
    let auth = docs
        .headers
        .iter()
        .find(|pair| pair.name == "Authorization")
        .unwrap();
    assert!(auth.sensitive);
    let tenant = docs
        .headers
        .iter()
        .find(|pair| pair.name == "X-Tenant")
        .unwrap();
    assert!(!tenant.sensitive && tenant.has_value);
}

#[test]
fn a_name_already_in_troupe_is_marked_as_a_duplicate() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "mcp.json", COMMANDCODE);

    let found = preview(&[path], &["github".to_string()]);

    let github = found
        .servers
        .iter()
        .find(|server| server.name == "github")
        .unwrap();
    assert_eq!(github.duplicate_of.as_deref(), Some("github"));
    let docs = found
        .servers
        .iter()
        .find(|server| server.name == "docs")
        .unwrap();
    assert!(docs.duplicate_of.is_none());
}

#[test]
fn two_files_offering_one_name_preview_it_once() {
    let dir = tempfile::tempdir().unwrap();
    let first = write(dir.path(), "a.json", COMMANDCODE);
    let second = write(dir.path(), "b.json", COMMANDCODE);

    let found = preview(&[first, second], &[]);

    let github: Vec<_> = found
        .servers
        .iter()
        .filter(|server| server.name == "github")
        .collect();
    assert_eq!(github.len(), 2);
    assert!(github[0].duplicate_of.is_none());
    assert_eq!(github[1].duplicate_of.as_deref(), Some("github"));
}

#[test]
fn a_missing_file_is_skipped_silently_and_a_broken_one_is_named() {
    let dir = tempfile::tempdir().unwrap();
    let broken = write(dir.path(), "broken.json", "{ not json");

    let found = preview(
        &[dir.path().join("absent.json"), broken.clone()],
        &[],
    );

    assert!(found.servers.is_empty());
    assert_eq!(found.skipped.len(), 1);
    assert_eq!(found.skipped[0].path, broken.display().to_string());
    assert_eq!(found.skipped[0].reason, "not valid JSON");
}

#[test]
fn a_file_without_a_server_map_reports_why() {
    assert_eq!(
        parse_file(r#"{"theme":"dark"}"#).unwrap().len(),
        0,
        "an object with no launch keys has no servers"
    );
    assert!(parse_file("[1,2]").is_err());
}

#[test]
fn sensitive_shapes_cover_names_provider_prefixes_and_long_tokens() {
    assert!(looks_sensitive("API_KEY", "anything"));
    assert!(looks_sensitive("Authorization", "Bearer abc"));
    assert!(looks_sensitive("X-GitHub", "ghp_abc"));
    assert!(looks_sensitive("X-Blob", "a1b2c3d4e5f6g7h8i9j0k1l2"));
    assert!(!looks_sensitive("X-Tenant", "acme"));
    assert!(!looks_sensitive("DEBUG", "1"));
    assert!(!looks_sensitive("TOKEN", "${TOKEN}"));
    assert!(!looks_sensitive("TOKEN", ""));
}

#[test]
fn candidate_paths_include_the_commandcode_file() {
    let paths = candidate_paths();
    let text: Vec<String> = paths.iter().map(|path| path.display().to_string()).collect();
    assert!(
        text.iter().any(|path| path.ends_with(".commandcode/mcp.json")),
        "{text:?}"
    );
}

#[test]
fn a_commit_moves_the_credential_into_the_vault_and_stores_a_reference() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "mcp.json", COMMANDCODE);
    let store = WebStore::open(dir.path().join("store.json"), StorePolicy::default()).unwrap();
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);

    let added = commit(&[(path, "github".to_string())], &store, &service).unwrap();

    assert_eq!(added, vec!["github".to_string()]);
    let stored = store.peek(STORE_KEY).unwrap().unwrap();
    let entry = &stored["data"][0];
    assert_eq!(entry["name"], "github");
    assert_eq!(entry["env"][0]["value"], "${GITHUB_PERSONAL_ACCESS_TOKEN}");
    let id = entry["id"].as_str().unwrap().to_string();
    assert_eq!(
        service
            .resolve(crate::secrets::SecretScope::Mcp, &id, "GITHUB_PERSONAL_ACCESS_TOKEN")
            .unwrap()
            .as_deref(),
        Some("ghp_exampleTokenValue1234567890")
    );
    // Nothing plaintext in the store file.
    let text = std::fs::read_to_string(dir.path().join("store.json")).unwrap();
    assert!(!text.contains("ghp_exampleTokenValue"));
}

#[test]
fn a_commit_skips_a_name_troupe_already_has() {
    let dir = tempfile::tempdir().unwrap();
    let path = write(dir.path(), "mcp.json", COMMANDCODE);
    let store = WebStore::open(dir.path().join("store.json"), StorePolicy::default()).unwrap();
    store
        .replace_as_host(
            STORE_KEY,
            json!({ "_version": 1, "data": [{ "id": "kept", "name": "github" }] }),
            1,
        )
        .unwrap();
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);

    let added = commit(&[(path, "github".to_string())], &store, &service).unwrap();

    assert!(added.is_empty());
    let stored = store.peek(STORE_KEY).unwrap().unwrap();
    assert_eq!(stored["data"].as_array().unwrap().len(), 1);
}

#[derive(Default)]
struct MemoryVault {
    entries: parking_lot::Mutex<std::collections::HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, crate::secrets::SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), crate::secrets::SecretError> {
        self.entries
            .lock()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), crate::secrets::SecretError> {
        self.entries.lock().remove(account);
        Ok(())
    }
}
