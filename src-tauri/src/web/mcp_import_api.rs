//! `POST /mcp-servers/import-preview` and `POST /mcp-servers/import` — the
//! one-way import of MCP servers another CLI already configured.
//!
//! The preview scans the usual CLI config files ([`crate::mcp_import::candidate_paths`])
//! and returns names, transports and which env/header names carry a credential;
//! values are never part of the reply. The import re-reads the same files on the
//! host, moves each credential into the secret vault under the new server's id,
//! and stores `${NAME}` in the registry — so `store.json` never gains a
//! plaintext token and the browser never sees one.
//!
//! Both routes are behind `check_local_only`: they read files outside the
//! workspace and write host state.

use std::net::SocketAddr;
use std::path::PathBuf;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, State},
    Json,
};
use serde::Deserialize;

use crate::mcp_import::{self, ImportPreview};
use crate::secrets::SecretService;
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

/// `{"paths": [...]}` overrides the scan (tests and an operator pointing at
/// another file); an empty or missing list scans the defaults.
#[derive(Debug, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRequest {
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    #[serde(default)]
    pub servers: Vec<ImportPick>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ImportPick {
    pub source: String,
    pub name: String,
}

/// `POST /mcp-servers/import-preview` — body `{paths?}` → `ImportPreview`.
pub async fn import_preview(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ImportPreview>> {
    if let Some(forbidden) = check_local_only::<ImportPreview>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/mcp-servers/import-preview",
    ) {
        return Json(forbidden);
    }
    let request: PreviewRequest = if body.is_empty() {
        PreviewRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(request) => request,
            Err(error) => {
                tracing::warn!(error = %error, "MCP import preview rejected a malformed request");
                return Json(IpcBody::err(
                    "Malformed import preview request",
                    "MCP_IMPORT_INVALID_REQUEST",
                ));
            }
        }
    };
    let paths: Vec<PathBuf> = if request.paths.is_empty() {
        mcp_import::candidate_paths()
    } else {
        request.paths.iter().map(PathBuf::from).collect()
    };
    let existing = match state.store.as_deref() {
        Some(store) => existing_names(store),
        None => Vec::new(),
    };
    let preview = mcp_import::preview(&paths, &existing);
    tracing::info!(
        files = preview.sources.len(),
        servers = preview.servers.len(),
        skipped = preview.skipped.len(),
        "MCP import preview built"
    );
    Json(IpcBody::ok(preview))
}

/// `POST /mcp-servers/import` — body `{servers: [{source, name}]}` → the names
/// added.
pub async fn import(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<Vec<String>>> {
    if let Some(forbidden) =
        check_local_only::<Vec<String>>(
            peer,
            state.allow_remote_writes,
            state.shared_live_writes_denied,
            "/mcp-servers/import",
        )
    {
        return Json(forbidden);
    }
    let Some(store) = state.store.clone() else {
        return Json(IpcBody::err(
            "This host has no store to import into",
            "MCP_IMPORT_STORE_UNAVAILABLE",
        ));
    };
    let request: ImportRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "MCP import rejected a malformed request");
            return Json(IpcBody::err(
                "Malformed import request",
                "MCP_IMPORT_INVALID_REQUEST",
            ));
        }
    };
    if request.servers.is_empty() {
        return Json(IpcBody::ok(Vec::new()));
    }
    let picks: Vec<(PathBuf, String)> = request
        .servers
        .iter()
        .filter(|pick| !pick.name.trim().is_empty() && !pick.source.trim().is_empty())
        .map(|pick| (PathBuf::from(&pick.source), pick.name.trim().to_string()))
        .collect();
    let service = SecretService::global();
    match mcp_import::commit(&picks, &store, &service) {
        Ok(added) => Json(IpcBody::ok(added)),
        Err(error) => {
            tracing::warn!(error = %error, "MCP import could not write the server list");
            Json(IpcBody::err(
                "Could not write the MCP server list",
                "MCP_IMPORT_STORE_WRITE_FAILED",
            ))
        }
    }
}

/// The names already in the registry, so the preview can mark duplicates.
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

