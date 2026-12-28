//! Checked text-file read/write commands for the desktop editor.
//!
//! Desktop editing used to go through `@tauri-apps/plugin-fs` directly: reads
//! carried no content hash and writes were unconditional, so a stale editor
//! buffer silently overwrote an external change. These Tauri commands route
//! desktop reads/writes through the same `contentHash` / `expected` contract
//! as the web host's `GET /fs/read` + `POST /fs/write`:
//!
//! - `fs_read_file` returns the sha256 of the file bytes (`contentHash`).
//! - `fs_write_file` checks `expected` (`{"sha256": ...}` or `"absent"`) under
//!   the same per-path lock as the web route and writes atomically (temp file
//!   + rename). A stale precondition answers `PRECONDITION_FAILED` and leaves
//!     both the file on disk and the editor's draft untouched.
//!
//! Both commands share `web::fs_api::precondition`'s lock/write helpers with
//! the web HTTP routes, so a desktop window and a web/remote client writing
//! the same path in one host process are serialized by the same lock.
//!
//! Permission boundary: the old plugin-fs commands were gated by the main
//! webview capability (`default.json`: `webviews: ["main"]`,
//! `fs:allow-read-text-file`, `fs:allow-write-text-file`, and the `fs:scope`
//! allow/deny globs) plus the mutable runtime `fs_scope` (dialog picks,
//! `fs_scope_grant`, drag-drop). These app commands are already restricted to
//! the `main` webview by `host_perimeter::main_webview_only`; here they
//! re-check the build-generated capability policy from `OUT_DIR/capabilities.json`
//! and union its static scope with the plugin-fs runtime scope before any read
//! or write runs (including an unchecked `expected: None` write).

use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use serde_json::Value;
use tauri::utils::config::FsScope;
use tauri::{AppHandle, Runtime};
use tauri_plugin_fs::FsExt;

use super::IpcResult;
use crate::web::command_ledger::PRECONDITION_FAILED_CODE;
use crate::web::fs_api::{
    read_text_file_dto, write_checked, write_unchecked, CheckedWrite, Expected, FileContentDto,
};

/// Capability JSON emitted by tauri-build into OUT_DIR for this crate. It is
/// the same resolved capability set Tauri compiles into the app ACL.
const CAPABILITIES_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/capabilities.json"));

#[derive(Debug, Default, Clone)]
pub(crate) struct FsCapabilityPolicy {
    pub(crate) allow_read_text: bool,
    pub(crate) allow_write_text: bool,
    pub(crate) allow_paths: Vec<PathBuf>,
    pub(crate) deny_paths: Vec<PathBuf>,
}

fn capability_list_targets_main(entries: Option<&Value>) -> bool {
    match entries {
        None | Some(Value::Null) => true,
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .any(|label| label == "*" || label == "main"),
        _ => false,
    }
}

fn collect_scope_paths(value: Option<&Value>, out: &mut Vec<PathBuf>) {
    let Some(items) = value.and_then(Value::as_array) else {
        return;
    };
    for item in items {
        let raw = match item {
            Value::String(raw) => Some(raw.as_str()),
            Value::Object(map) => map.get("path").and_then(Value::as_str),
            _ => None,
        };
        if let Some(raw) = raw {
            out.push(PathBuf::from(raw));
        }
    }
}

/// Parse the resolved capability JSON (the same shape tauri-build writes into
/// `OUT_DIR/capabilities.json`) into the fs policy that applies to the main
/// webview: the read/write command permissions and the static `fs:scope`
/// allow/deny patterns. Unknown caps (wrong webview/window, remote-only,
/// `local: false`) are ignored exactly like Tauri's ACL filter ignores them
/// for the local main webview.
pub(crate) fn parse_fs_policy(json: &str) -> FsCapabilityPolicy {
    let mut policy = FsCapabilityPolicy::default();
    let root: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    let Some(capabilities) = root.as_object() else {
        return policy;
    };
    for capability in capabilities.values() {
        let Some(cap) = capability.as_object() else {
            continue;
        };
        if cap.get("local") == Some(&Value::Bool(false)) {
            continue;
        }
        let webviews_ok = capability_list_targets_main(cap.get("webviews"));
        let windows_ok = capability_list_targets_main(cap.get("windows"));
        // Tauri accepts a capability when it has no target lists (all) or the
        // current window/webview matches its target list. Requiring both
        // lists that are present to match main keeps unrelated capabilities
        // from widening the main webview's fs boundary.
        if !webviews_ok || !windows_ok {
            continue;
        }
        let Some(permissions) = cap.get("permissions").and_then(Value::as_array) else {
            continue;
        };
        for permission in permissions {
            let (identifier, scope_holder) = match permission {
                Value::String(identifier) => (Some(identifier.as_str()), None),
                Value::Object(map) => (map.get("identifier").and_then(Value::as_str), Some(map)),
                _ => (None, None),
            };
            match identifier {
                Some("fs:allow-read-text-file") => policy.allow_read_text = true,
                Some("fs:allow-write-text-file") => policy.allow_write_text = true,
                Some("fs:scope") => {
                    if let Some(map) = scope_holder {
                        collect_scope_paths(map.get("allow"), &mut policy.allow_paths);
                        collect_scope_paths(map.get("deny"), &mut policy.deny_paths);
                    }
                }
                _ => {}
            }
        }
    }
    policy
}

static FS_POLICY: LazyLock<FsCapabilityPolicy> =
    LazyLock::new(|| parse_fs_policy(CAPABILITIES_JSON));

pub(crate) fn fs_policy() -> &'static FsCapabilityPolicy {
    &FS_POLICY
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileAccess {
    Read,
    Write,
}

fn forbidden(path: &Path) -> String {
    format!("forbidden path: {}", path.display())
}

/// Reject before the filesystem is touched, mirroring plugin-fs
/// `resolve_path`: command permission must be present, then neither the
/// static capability scope nor the runtime plugin-fs scope may explicitly
/// forbid the path, and at least one of the two scopes must allow it.
pub(crate) fn check_file_access<R: Runtime>(
    app: &AppHandle<R>,
    path: &Path,
    access: FileAccess,
) -> Result<(), String> {
    let policy = fs_policy();
    let permitted = match access {
        FileAccess::Read => policy.allow_read_text,
        FileAccess::Write => policy.allow_write_text,
    };
    if !permitted {
        return Err(forbidden(path));
    }

    let runtime_scope = app.try_fs_scope();
    let static_scope = tauri::fs::Scope::new(
        app,
        &FsScope::Scope {
            allow: policy.allow_paths.clone(),
            deny: policy.deny_paths.clone(),
            require_literal_leading_dot: None,
        },
    )
    .map_err(|_| forbidden(path))?;

    let statically_forbidden = static_scope.is_forbidden(path);
    let runtime_forbidden = runtime_scope
        .as_ref()
        .is_some_and(|scope| scope.is_forbidden(path));
    if statically_forbidden || runtime_forbidden {
        return Err(forbidden(path));
    }

    let statically_allowed = static_scope.is_allowed(path);
    let runtime_allowed = runtime_scope
        .as_ref()
        .is_some_and(|scope| scope.is_allowed(path));
    if statically_allowed || runtime_allowed {
        Ok(())
    } else {
        Err(forbidden(path))
    }
}

/// Blocking write used by both the Tauri command and its tests.
pub(crate) fn write_text_file_blocking(
    path: &Path,
    content: &[u8],
    expected: Option<&Expected>,
) -> io::Result<CheckedWrite> {
    match expected {
        Some(expected) => write_checked(path, content, expected, false),
        None => write_unchecked(path, content).map(|()| CheckedWrite::Written),
    }
}

/// Result mapping shared by the command and its tests. `expected: None` is an
/// explicit unchecked overwrite (the editor's "Overwrite" decision); all
/// ordinary saves carry the hash the buffer was read at.
pub(crate) fn write_text_file_result(
    path: PathBuf,
    content: String,
    expected: Option<Expected>,
) -> IpcResult<()> {
    match write_text_file_blocking(&path, content.as_bytes(), expected.as_ref()) {
        Ok(CheckedWrite::Written) => IpcResult::success(()),
        Ok(CheckedWrite::Stale) => IpcResult::error(
            "the file changed since it was read; nothing was written",
            PRECONDITION_FAILED_CODE,
        ),
        Err(error) => IpcResult::error(format!("{error}"), "WRITE_ERROR"),
    }
}

/// Blocking read + precondition result for tests.
pub(crate) fn read_text_file_result(path: PathBuf) -> IpcResult<FileContentDto> {
    match read_text_file_dto(&path) {
        Ok(file) => IpcResult::success(file),
        Err((message, code)) => IpcResult::error(message, code),
    }
}

/// Permission-checked read helper (generic over Runtime for mock-app tests).
pub(crate) async fn fs_read_file_with_app<R: Runtime>(
    app: AppHandle<R>,
    path: String,
) -> IpcResult<FileContentDto> {
    let path_buf = PathBuf::from(&path);
    if let Err(error) = check_file_access(&app, &path_buf, FileAccess::Read) {
        return IpcResult::error(error, "READ_ERROR");
    }
    tauri::async_runtime::spawn_blocking(move || read_text_file_result(path_buf))
        .await
        .unwrap_or_else(|error| {
            IpcResult::error(format!("read task failed: {error}"), "READ_ERROR")
        })
}

/// Permission-checked write helper (generic over Runtime for mock-app tests).
pub(crate) async fn fs_write_file_with_app<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    content: String,
    expected: Option<Expected>,
) -> IpcResult<()> {
    let path_buf = PathBuf::from(&path);
    // Checked BEFORE any filesystem work, including an unchecked (no
    // `expected`) write, so the new commands cannot widen the old plugin-fs
    // boundary.
    if let Err(error) = check_file_access(&app, &path_buf, FileAccess::Write) {
        return IpcResult::error(error, "WRITE_ERROR");
    }
    tauri::async_runtime::spawn_blocking(move || {
        write_text_file_result(path_buf, content, expected)
    })
    .await
    .unwrap_or_else(|error| IpcResult::error(format!("write task failed: {error}"), "WRITE_ERROR"))
}

/// Read a UTF-8 text file with its `contentHash` (sha256 of the raw bytes).
#[tauri::command]
pub async fn fs_read_file(app: AppHandle, path: String) -> IpcResult<FileContentDto> {
    fs_read_file_with_app(app, path).await
}

/// Atomically write `content` to `path` after the same capability/scope check
/// plugin-fs performed for `write_text_file`.
#[tauri::command]
pub async fn fs_write_file(
    app: AppHandle,
    path: String,
    content: String,
    expected: Option<Expected>,
) -> IpcResult<()> {
    fs_write_file_with_app(app, path, content, expected).await
}

#[cfg(test)]
#[path = "fs_edit_tests.rs"]
mod tests;
