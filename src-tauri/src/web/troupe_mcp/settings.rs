//! Whether Troupe MCP is on, and the local port the desktop listener binds.
//! Saved as `troupe-mcp.json` in the host's state directory; off by default.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

/// The settings file under the host's state directory.
pub const SETTINGS_FILE: &str = "troupe-mcp.json";
/// The local port the desktop listener tries first.
pub const DEFAULT_PORT: u16 = 47821;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    /// Connected AI may answer permission requests. Off by default.
    #[serde(default)]
    pub allow_approvals: bool,
}

fn default_port() -> u16 {
    DEFAULT_PORT
}

impl Default for McpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            allow_approvals: false,
        }
    }
}

static ENABLED: AtomicBool = AtomicBool::new(false);
static APPROVALS: AtomicBool = AtomicBool::new(false);
static STORE: OnceLock<SettingsStore> = OnceLock::new();

struct SettingsStore {
    path: PathBuf,
    current: Mutex<McpSettings>,
}

/// Load the saved settings from `state_dir` and make them the host's. Both
/// binaries call this once at startup; a missing or unreadable file reads as
/// off.
pub fn install(state_dir: &Path) -> McpSettings {
    let path = state_dir.join(SETTINGS_FILE);
    let settings = load(&path);
    publish(&settings);
    if STORE
        .set(SettingsStore {
            path,
            current: Mutex::new(settings),
        })
        .is_err()
    {
        log::warn!("[troupe-mcp] settings were already installed");
    }
    log::info!(
        "[troupe-mcp] {} (local port {})",
        if settings.enabled { "on" } else { "off" },
        settings.port
    );
    settings
}

/// Whether `/mcp` serves requests now.
#[must_use]
pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// Whether connected AI may answer permission requests now.
#[must_use]
pub fn approvals_allowed() -> bool {
    APPROVALS.load(Ordering::SeqCst)
}

fn publish(settings: &McpSettings) {
    ENABLED.store(settings.enabled, Ordering::SeqCst);
    APPROVALS.store(settings.allow_approvals, Ordering::SeqCst);
}

/// The current settings; the defaults when none were installed.
#[must_use]
pub fn current() -> McpSettings {
    STORE
        .get()
        .map(|store| *store.current.lock())
        .unwrap_or_default()
}

/// Change and save the settings. The switch takes effect at once, even when
/// the file cannot be written.
///
/// # Errors
/// The settings file could not be written.
pub fn update(change: impl FnOnce(&mut McpSettings)) -> Result<McpSettings, String> {
    let Some(store) = STORE.get() else {
        let mut settings = McpSettings {
            enabled: is_enabled(),
            allow_approvals: approvals_allowed(),
            ..McpSettings::default()
        };
        change(&mut settings);
        publish(&settings);
        return Ok(settings);
    };
    let settings = {
        let mut current = store.current.lock();
        change(&mut current);
        *current
    };
    publish(&settings);
    save(&store.path, &settings)?;
    log::info!(
        "[troupe-mcp] turned {} (local port {})",
        if settings.enabled { "on" } else { "off" },
        settings.port
    );
    Ok(settings)
}

fn load(path: &Path) -> McpSettings {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            log::warn!(
                "[troupe-mcp] the settings file is unreadable, so Troupe MCP stays off: {error}"
            );
            McpSettings::default()
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => McpSettings::default(),
        Err(error) => {
            log::warn!("[troupe-mcp] the settings file could not be read, so Troupe MCP stays off: {error}");
            McpSettings::default()
        }
    }
}

fn save(path: &Path, settings: &McpSettings) -> Result<(), String> {
    let body = serde_json::to_vec_pretty(settings).map_err(|error| error.to_string())?;
    let staging = path.with_extension("json.tmp");
    std::fs::write(&staging, body)
        .and_then(|()| std::fs::rename(&staging, path))
        .map_err(|error| {
            log::warn!("[troupe-mcp] the settings were not saved: {error}");
            format!("The Troupe MCP settings were not saved: {error}")
        })
}

#[cfg(test)]
pub(crate) fn set_approvals_for_test(allow: bool) {
    APPROVALS.store(allow, Ordering::SeqCst);
}

#[cfg(test)]
pub(crate) fn set_enabled_for_test(enabled: bool) {
    ENABLED.store(enabled, Ordering::SeqCst);
}

#[cfg(test)]
pub(crate) fn load_for_test(path: &Path) -> McpSettings {
    load(path)
}
