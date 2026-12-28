//! Command Code as a first-class Trellis agent: the host resolves its launch
//! command once per catalog resolution.
//!
//! The CLI ships as the npm package `command-code`, whose shims are `cmdc`,
//! `cmd`, `commandcode` and `command-code`. A host install is preferred; a
//! host without one falls back to `npx -y command-code acp`, so the row is
//! usable before the user installs anything. Trellis never downloads or updates
//! it: the catalog marks the entry `native`, and update checks only compare
//! agents the registry lists.

use crate::acp::catalog::{
    CatalogAgent, CatalogRuntimeAvailability, CatalogSource, InstalledCatalogInfo,
    SupportedAcpAgentStatus,
};
use std::io::Read;
use std::process::Stdio;
use std::time::Duration;

/// The catalog id the renderer and both clients key the icon and account group on.
pub const AGENT_ID: &str = "command-code-acp";
/// The row's name.
pub const AGENT_NAME: &str = "Command Code";
/// The row's one-line description.
pub const AGENT_DESCRIPTION: &str = "Command Code's coding agent";
/// The npm package the npx fallback launches.
pub const NPM_PACKAGE: &str = "command-code";
/// The shim names the npm package installs, in the order Trellis tries them.
pub const SHIMS: [&str; 4] = ["cmdc", "cmd", "commandcode", "command-code"];
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const VERSION_MAX_BYTES: usize = 256;

/// The absolute path of the first Command Code shim on the host's PATH.
#[must_use]
pub fn installed_command() -> Option<std::path::PathBuf> {
    let path = crate::acp::config::runtime_resolution_path();
    resolve_installed_command_from_path(&path)
}

/// A shim candidate must be Command Code's npm shim, never Windows' own
/// `cmd.exe` (or a bare `cmd` batch-less script) that PATH happens to contain.
fn is_command_code_shim_candidate(shim: &str, candidate: &std::path::Path) -> bool {
    if candidate
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("cmd.exe"))
    {
        return false;
    }
    #[cfg(windows)]
    if shim.eq_ignore_ascii_case("cmd") {
        return candidate
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    }
    #[cfg(not(windows))]
    let _ = shim;
    true
}

/// Resolve the Command Code CLI against an explicit PATH string, skipping
/// `cmd.exe` and continuing to later directories instead of accepting the
/// first file named `cmd` (which Windows always has in System32).
fn resolve_installed_command_from_path(path: &str) -> Option<std::path::PathBuf> {
    for shim in SHIMS {
        for directory in std::env::split_paths(&std::ffi::OsString::from(path)) {
            #[cfg(windows)]
            let candidates = [
                directory.join(format!("{shim}.exe")),
                directory.join(format!("{shim}.cmd")),
                directory.join(format!("{shim}.bat")),
                directory.join(shim),
            ];
            #[cfg(not(windows))]
            let candidates = [directory.join(shim)];

            for candidate in candidates {
                if !candidate.is_file() || !is_command_code_shim_candidate(shim, &candidate) {
                    continue;
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if !std::fs::metadata(&candidate)
                        .ok()
                        .is_some_and(|metadata| metadata.permissions().mode() & 0o111 != 0)
                    {
                        continue;
                    }
                }
                #[cfg(not(unix))]
                return Some(candidate);
            }
        }
    }
    None
}

/// The catalog row for this host: `ready` on the detected CLI, `ready` on the
/// npx fallback, `manual-install` when neither exists.
#[must_use]
pub fn catalog_entry(runtimes: &CatalogRuntimeAvailability) -> CatalogAgent {
    let distribution = serde_json::json!({
        "npx": { "package": NPM_PACKAGE, "args": ["acp"] }
    });
    let base = |version: String, status, requirements: Vec<String>, installed| CatalogAgent {
        id: AGENT_ID.to_string(),
        name: AGENT_NAME.to_string(),
        version,
        description: AGENT_DESCRIPTION.to_string(),
        source: CatalogSource::Native,
        distribution: distribution.clone(),
        runtime_requirements: requirements,
        status,
        platform_targets: Vec::new(),
        installed,
    };
    match installed_command() {
        Some(path) => {
            let version = read_version(&path).unwrap_or_else(|| "latest".to_string());
            base(
                version.clone(),
                SupportedAcpAgentStatus::Ready,
                Vec::new(),
                Some(InstalledCatalogInfo {
                    command: path.to_string_lossy().into_owned(),
                    args: vec!["acp".to_string()],
                    version,
                }),
            )
        }
        None if runtimes.npx => base(
            "latest".to_string(),
            SupportedAcpAgentStatus::Ready,
            vec!["npx".to_string()],
            None,
        ),
        None => base(
            "latest".to_string(),
            SupportedAcpAgentStatus::ManualInstall,
            vec!["npx".to_string()],
            None,
        ),
    }
}

/// `<cli> --version`, bounded so a wedged CLI cannot stall catalog resolution.
/// Windows runs it through `cmd /c` because the npm shim is a `.cmd` batch.
fn read_version(path: &std::path::Path) -> Option<String> {
    let mut process = std::process::Command::new(if cfg!(windows) {
        std::path::Path::new("cmd")
    } else {
        path
    });
    if cfg!(windows) {
        process.arg("/c").arg(path).arg("--version");
    } else {
        process.arg("--version");
    }
    crate::process_util::background_command_hygiene(&mut process);
    let mut child = process
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout
            .take(VERSION_MAX_BYTES as u64)
            .read_to_end(&mut buffer);
        let _ = sender.send(buffer);
    });
    let bytes = match receiver.recv_timeout(VERSION_TIMEOUT) {
        Ok(bytes) => bytes,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    match child.wait().ok()?.success() {
        true => {
            let text = String::from_utf8_lossy(&bytes);
            let version = text.trim().lines().next().unwrap_or_default().trim();
            (!version.is_empty()).then(|| version.to_string())
        }
        false => None,
    }
}

#[cfg(test)]
#[path = "commandcode_agent_tests.rs"]
mod tests;
