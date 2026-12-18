//! Tauri transports for the one-way MCP import.
//!
//! The capability of record is `POST /mcp-servers/import-preview` /
//! `POST /mcp-servers/import` (`web::mcp_import_api`); these commands run the
//! same [`crate::mcp_import`] functions against the desktop's store so the
//! desktop renderer needs no server round-trip. Neither replies with a value.

use crate::mcp_import::{self, ImportPreview};
use crate::secrets::SecretService;

/// The servers another CLI configured, previewed by name.
#[tauri::command]
pub async fn mcp_import_preview(
    shared_live_data: tauri::State<'_, crate::remote::SharedLiveData>,
    paths: Option<Vec<String>>,
) -> Result<ImportPreview, String> {
    let scan: Vec<std::path::PathBuf> = match paths {
        Some(paths) if !paths.is_empty() => paths.into_iter().map(std::path::PathBuf::from).collect(),
        _ => mcp_import::candidate_paths(),
    };
    let existing = existing_names(shared_live_data.store.as_ref());
    Ok(mcp_import::preview(&scan, &existing))
}

/// Copy the picked servers into Trellis, moving their credentials into the vault.
#[tauri::command]
pub async fn mcp_import_commit(
    shared_live_data: tauri::State<'_, crate::remote::SharedLiveData>,
    servers: Vec<ImportPick>,
) -> Result<Vec<String>, String> {
    let picks: Vec<(std::path::PathBuf, String)> = servers
        .into_iter()
        .filter(|pick| !pick.name.trim().is_empty() && !pick.source.trim().is_empty())
        .map(|pick| (std::path::PathBuf::from(pick.source), pick.name.trim().to_string()))
        .collect();
    mcp_import::commit(
        &picks,
        shared_live_data.store.as_ref(),
        &SecretService::global(),
    )
    .map_err(|error| {
        log::warn!("[McpImport] could not write the MCP server list: {error}");
        "Could not write the MCP server list".to_string()
    })
}

/// One server to import, as the renderer picked it.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPick {
    pub source: String,
    pub name: String,
}

fn existing_names(store: &crate::web::store::WebStore) -> Vec<String> {
    let Ok(Some(value)) = store.peek(crate::web::mcp_registry::STORE_KEY) else {
        return Vec::new();
    };
    value
        .get("data")
        .and_then(serde_json::Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    entry
                        .get("name")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default()
}
