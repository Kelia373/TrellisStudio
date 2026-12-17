//! One-way import of MCP servers another CLI already configured.
//!
//! The user's machine accumulates MCP servers in per-tool files
//! (`~/.commandcode/mcp.json`, Cursor's `~/.cursor/mcp.json`, Claude Code's
//! `~/.claude.json`, Claude Desktop's `claude_desktop_config.json`, ...). This
//! module reads them for a preview — names, transport and *which* env/header
//! names carry a value, never a value — and can copy the picked servers into
//! Trellis's registry, moving each plaintext credential into the shared
//! [`crate::secrets`] vault and leaving a `${NAME}` reference behind.
//!
//! It is one-way on purpose: Trellis never writes these files back, so an
//! import cannot rotate or duplicate a value in a tool that owns it.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{json, Map, Value};

use crate::secrets::{SecretScope, SecretService};

/// A CLI config larger than this is not an MCP server list.
const MAX_FILE_BYTES: u64 = 512 * 1024;
/// Most servers taken from one file.
const MAX_SERVERS_PER_FILE: usize = 100;

/// One `env`/`header` entry as the preview shows it: the name, whether it
/// carries a value, and whether that value looks like a credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPair {
    pub name: String,
    pub has_value: bool,
    /// The value is a credential, so importing it stores it in the vault and
    /// the registry keeps `${NAME}`.
    pub sensitive: bool,
}

/// A server found in a CLI config file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewServer {
    pub name: String,
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub env: Vec<PreviewPair>,
    pub headers: Vec<PreviewPair>,
    /// The file it came from, for the grouping the UI shows.
    pub source: String,
    /// The name of the Trellis server it duplicates, when it does.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
}

/// One readable config file and what it held.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportSource {
    pub path: String,
    pub servers: usize,
}

/// What the import screen shows.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub sources: Vec<ImportSource>,
    /// Files that exist but could not be read, with a value-free reason.
    pub skipped: Vec<ImportSkipped>,
    pub servers: Vec<PreviewServer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportSkipped {
    pub path: String,
    pub reason: String,
}

/// The CLI config files this host may have, in the order the preview lists
/// them. Missing files are skipped silently.
#[must_use]
pub fn candidate_paths() -> Vec<PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from);
    let mut paths = Vec::new();
    if let Some(home) = home {
        for relative in [
            ".commandcode/mcp.json",
            ".cursor/mcp.json",
            ".claude.json",
            ".config/commandcode/mcp.json",
            ".codeium/windsurf/mcp_config.json",
        ] {
            paths.push(home.join(relative));
        }
    }
    // Claude Desktop keeps its config outside the home dot dirs.
    if let Some(app_data) = std::env::var_os("APPDATA") {
        paths.push(
            PathBuf::from(app_data)
                .join("Claude")
                .join("claude_desktop_config.json"),
        );
    }
    paths
}

/// Read every candidate, skip what cannot be read, and mark the servers that
/// duplicate one already in `existing` (Trellis server names).
#[must_use]
pub fn preview(paths: &[PathBuf], existing: &[String]) -> ImportPreview {
    let mut preview = ImportPreview::default();
    let mut taken: HashSet<String> = existing.iter().cloned().collect();
    for path in paths {
        let text = match read_config(path) {
            Ok(None) => continue,
            Ok(Some(text)) => text,
            Err(reason) => {
                preview.skipped.push(ImportSkipped {
                    path: path.display().to_string(),
                    reason,
                });
                continue;
            }
        };
        match parse_file(&text) {
            Ok(entries) => {
                let source = path.display().to_string();
                let mut count = 0;
                for (name, entry) in entries.into_iter().take(MAX_SERVERS_PER_FILE) {
                    let Some(mut server) = preview_server(&name, &entry, &source) else {
                        continue;
                    };
                    if taken.contains(&server.name) {
                        server.duplicate_of = Some(server.name.clone());
                    } else {
                        // A later copy must not look importable twice.
                        taken.insert(server.name.clone());
                    }
                    preview.servers.push(server);
                    count += 1;
                }
                if count > 0 {
                    preview.sources.push(ImportSource {
                        path: source,
                        servers: count,
                    });
                }
            }
            Err(reason) => preview.skipped.push(ImportSkipped {
                path: path.display().to_string(),
                reason,
            }),
        }
    }
    preview
}

/// Copy the picked servers (`source` + `name`) into Trellis's registry: every
/// sensitive value moves into the vault under the new server's id and the
/// stored config keeps `${NAME}`, so `store.json` never gains a plaintext
/// credential. `store` is the host store whose `shared/lww/acp/mcp-servers`
/// key holds the list; a missing list starts one.
///
/// Returns the names added. A pick that no longer parses, or that duplicates an
/// existing server, is skipped rather than overwriting it.
pub fn commit(
    picks: &[(PathBuf, String)],
    store: &crate::web::store::WebStore,
    vault: &SecretService,
) -> Result<Vec<String>, crate::web::store::StoreError> {
    let existing: HashSet<String> = existing_entries(store)?
        .iter()
        .filter_map(|entry| entry.get("name").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut prepared: Vec<(String, Value)> = Vec::new();
    for (path, name) in picks {
        if existing.contains(name) || prepared.iter().any(|(kept, _)| kept == name) {
            continue;
        }
        let Ok(Some(text)) = read_config(path) else {
            continue;
        };
        let Ok(parsed) = parse_file(&text) else {
            continue;
        };
        let Some((_, entry)) = parsed.into_iter().find(|(key, _)| key == name) else {
            continue;
        };
        let id = new_id();
        let entry = absorb(entry, &id, vault);
        let mut object = entry.as_object().cloned().unwrap_or_default();
        object.insert("name".to_string(), json!(name));
        object.insert("id".to_string(), json!(id));
        object.insert("enabled".to_string(), json!(true));
        prepared.push((name.clone(), Value::Object(object)));
    }
    if prepared.is_empty() {
        return Ok(Vec::new());
    }
    let mut added: Vec<String> = Vec::new();
    store.update_as_host(crate::web::mcp_registry::STORE_KEY, unix_ms(), |current| {
        let mut entries = current
            .and_then(|value| value.get("data"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut taken: HashSet<String> = entries
            .iter()
            .filter_map(|entry| entry.get("name").and_then(Value::as_str).map(str::to_string))
            .collect();
        for (name, entry) in &prepared {
            if taken.insert(name.clone()) {
                entries.push(entry.clone());
                added.push(name.clone());
            }
        }
        json!({ "_version": 1, "data": entries })
    })?;
    if !added.is_empty() {
        log::info!(
            "[McpImport] imported {} server(s) from CLI config files",
            added.len()
        );
    }
    Ok(added)
}

/// The stored list's entries; empty when the list is not stored yet.
fn existing_entries(
    store: &crate::web::store::WebStore,
) -> Result<Vec<Value>, crate::web::store::StoreError> {
    let Some(value) = store.peek(crate::web::mcp_registry::STORE_KEY)? else {
        return Ok(Vec::new());
    };
    Ok(value
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

/// Move every sensitive value of `entry` into the vault under `id` and replace
/// it with `${NAME}`. Non-sensitive values stay inline.
fn absorb(entry: Value, id: &str, vault: &SecretService) -> Value {
    let mut entry = entry;
    for field in ["env", "headers"] {
        let Some(pairs) = entry.get_mut(field).and_then(Value::as_array_mut) else {
            continue;
        };
        for pair in pairs.iter_mut() {
            let Some(name) = pair.get("name").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            let Some(value) = pair.get("value").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            if value.starts_with("${") || !looks_sensitive(&name, &value) {
                continue;
            }
            match vault.set(SecretScope::Mcp, id, &name, &value) {
                Ok(()) => {
                    pair["value"] = Value::String(format!("${{{name}}}"));
                }
                Err(error) => log::warn!(
                    "[McpImport] could not move {name} into the vault: {error}"
                ),
            }
        }
    }
    entry
}

fn new_id() -> String {
    format!("mcp-{}", uuid::Uuid::new_v4())
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// The file's text, `None` when it does not exist, or a value-free reason.
fn read_config(path: &Path) -> Result<Option<String>, String> {
    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("unreadable ({})", error.kind())),
    };
    if metadata.len() > MAX_FILE_BYTES {
        return Err("larger than 512 KiB".to_string());
    }
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) => Err(format!("unreadable ({})", error.kind())),
    }
}

/// `{ "mcpServers": { name: {...} } }`, `{ "servers": {...} }`, or a bare map of
/// name to launch config.
fn parse_file(text: &str) -> Result<Vec<(String, Value)>, String> {
    let value: Value = serde_json::from_str(text).map_err(|_| "not valid JSON".to_string())?;
    let map = value
        .get("mcpServers")
        .or_else(|| value.get("servers"))
        .or_else(|| value.get("mcp"))
        .and_then(Value::as_object)
        .or_else(|| value.as_object())
        .ok_or_else(|| "no server map".to_string())?;
    Ok(map
        .iter()
        .filter(|(_, entry)| {
            entry.get("command").and_then(Value::as_str).is_some()
                || entry.get("url").and_then(Value::as_str).is_some()
        })
        .map(|(name, entry)| (name.clone(), normalize(entry)))
        .collect())
}

/// A launch config in Trellis's shape: `type`, `command`/`args`/`env`, or
/// `url`/`headers`.
fn normalize(entry: &Value) -> Value {
    let pairs = |field: &str| -> Value {
        let Some(map) = entry.get(field).and_then(Value::as_object) else {
            return json!([]);
        };
        Value::Array(
            map.iter()
                .map(|(name, value)| {
                    json!({
                        "name": name,
                        "value": value.as_str().map(str::to_string).unwrap_or_default(),
                    })
                })
                .collect(),
        )
    };
    let url = entry.get("url").and_then(Value::as_str);
    let transport = entry
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or(if url.is_some() { "http" } else { "stdio" });
    let mut config = Map::new();
    config.insert("type".to_string(), json!(transport));
    config.insert("env".to_string(), pairs("env"));
    if let Some(url) = url {
        config.insert("url".to_string(), json!(url));
        config.insert("headers".to_string(), pairs("headers"));
    } else {
        config.insert(
            "command".to_string(),
            entry.get("command").cloned().unwrap_or(Value::Null),
        );
        config.insert(
            "args".to_string(),
            entry.get("args").cloned().unwrap_or_else(|| json!([])),
        );
    }
    Value::Object(config)
}

/// The preview shape of one normalized entry, or `None` when it has no name
/// or no launch target.
fn preview_server(name: &str, entry: &Value, source: &str) -> Option<PreviewServer> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let transport = entry
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("stdio")
        .to_string();
    let pairs = |field: &str| -> Vec<PreviewPair> {
        entry
            .get(field)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|pair| {
                        let name = pair.get("name").and_then(Value::as_str)?;
                        let value = pair.get("value").and_then(Value::as_str).unwrap_or_default();
                        Some(PreviewPair {
                            name: name.to_string(),
                            has_value: !value.is_empty(),
                            sensitive: looks_sensitive(name, value),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    Some(PreviewServer {
        name: name.to_string(),
        transport,
        command: entry
            .get("command")
            .and_then(Value::as_str)
            .map(str::to_string),
        args: entry
            .get("args")
            .and_then(Value::as_array)
            .map(|args| {
                args.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        url: entry.get("url").and_then(Value::as_str).map(str::to_string),
        env: pairs("env"),
        headers: pairs("headers"),
        source: source.to_string(),
        duplicate_of: None,
    })
}

/// Whether a value looks like a credential worth keeping out of `store.json`:
/// its name says so, or its shape does (a provider prefix or a long token).
#[must_use]
pub fn looks_sensitive(name: &str, value: &str) -> bool {
    // A reference is not a credential: the value lives in the vault already.
    if value.starts_with("${") || value.is_empty() {
        return false;
    }
    let name = name.to_ascii_lowercase();
    const SECRET_NAMES: &[&str] = &[
        "token",
        "secret",
        "password",
        "passwd",
        "api_key",
        "apikey",
        "api-key",
        "auth",
        "credential",
        "cookie",
        "session",
        "private_key",
        "access_key",
    ];
    if SECRET_NAMES.iter().any(|needle| name.contains(needle)) {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "sk-", "ghp_", "gho_", "github_pat_", "glpat-", "xoxb-", "xoxp-", "AKIA", "AIza",
        "Bearer ",
    ];
    if PREFIXES.iter().any(|prefix| value.starts_with(prefix)) {
        return true;
    }
    // A long unbroken token: 24+ characters with digits and letters, no spaces.
    value.len() >= 24
        && !value.contains(' ')
        && value.chars().any(|c| c.is_ascii_digit())
        && value.chars().any(|c| c.is_ascii_alphabetic())
}

#[cfg(test)]
#[path = "mcp_import_tests.rs"]
mod tests;
