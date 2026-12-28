//! Bot connectors: native external-platform integrations (not MCP servers).
//!
//! A connector is a platform-level login the host already owns on this
//! machine (GitHub through the `gh` CLI, Google / Gmail through `gog` or a
//! Trellis Google OAuth credential file). Each bot stores its own binding in
//! `.trellis/connectors.json`: whether the connector is enabled for that bot
//! and optional scope fields (bound repositories, account email). When a bot
//! has a connector enabled, its compiled standing instructions carry the
//! connector's current status and the operation rules for it.

pub mod composio;
mod github;
mod google;

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};

use super::BotError;

/// The hidden folder a bot owns for host-managed state.
pub const TRELLIS_DIR: &str = ".trellis";
/// The per-bot connector binding file name under [`TRELLIS_DIR`].
pub const CONNECTORS_FILE: &str = "connectors.json";
/// The bot-relative path of the connector binding file.
pub const CONNECTORS_PATH: &str = ".trellis/connectors.json";
/// Largest binding file accepted.
const MAX_CONNECTORS_BYTES: usize = 64 * 1024;
/// Longest accepted repository / account string.
const MAX_FIELD_CHARS: usize = 200;
/// How long a host probe result is reused without a manual refresh.
const CACHE_TTL: Duration = Duration::from_secs(30);

/// The connector platforms the host knows about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorId {
    Github,
    Google,
    Composio,
    Slack,
    Linear,
}

impl ConnectorId {
    /// Stable wire id.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Google => "google",
            Self::Composio => "composio",
            Self::Slack => "slack",
            Self::Linear => "linear",
        }
    }

    /// The display name shown in settings and the composer.
    #[must_use]
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Github => "GitHub",
            Self::Google => "Google (Gmail)",
            Self::Composio => "Composio",
            Self::Slack => "Slack",
            Self::Linear => "Linear",
        }
    }

    /// Whether the connector has a real integration on this host.
    #[must_use]
    pub fn is_available(self) -> bool {
        matches!(self, Self::Github | Self::Google | Self::Composio)
    }
}

/// The connection state of a connector on this host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorState {
    /// The CLI / OAuth credential is present and signed in.
    Connected,
    /// The backing CLI was not found on this host.
    NotInstalled,
    /// The backing CLI or credential exists but is not signed in / invalid.
    NotConnected,
    /// Reserved placeholder: integration is not wired yet.
    ComingSoon,
}

/// One connector's live host state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStatus {
    pub id: ConnectorId,
    pub name: String,
    pub description: String,
    pub state: ConnectorState,
    /// True only when the host probe confirmed a usable login.
    pub connected: bool,
    /// False for coming-soon placeholders.
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guidance: Option<String>,
}

/// A bot's binding for one connector.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotConnectorBinding {
    #[serde(default)]
    pub enabled: bool,
    /// Optional GitHub repositories the bot is scoped to (`owner/repo`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repos: Vec<String>,
    /// Optional Google account email the bot is scoped to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// A bot's Composio binding: whether Composio is enabled for that bot and the
/// connected app slugs the bot is allowed to use.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotComposioBinding {
    #[serde(default)]
    pub enabled: bool,
    /// Connected Composio app (toolkit) slugs this bot may call.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub apps: Vec<String>,
    /// Optional default connected-account id the bot prefers when an app has
    /// more than one active connection. When unset, the host only auto-selects
    /// a single active account and otherwise asks for an explicit id.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "connectedAccountId",
        alias = "accountId"
    )]
    pub default_account_id: Option<String>,
}

/// The on-disk `.trellis/connectors.json` body.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotConnectorsConfig {
    #[serde(default)]
    pub github: BotConnectorBinding,
    #[serde(default)]
    pub google: BotConnectorBinding,
    #[serde(default)]
    pub composio: BotComposioBinding,
}

impl BotConnectorsConfig {
    /// Normalize every string field and reject unusable values.
    pub fn normalize(mut self) -> Result<Self, BotError> {
        self.github = normalize_binding("github", self.github)?;
        self.google = normalize_binding("google", self.google)?;
        self.composio = normalize_composio_binding(self.composio)?;
        Ok(self)
    }

    /// Whether any connector is enabled for this bot.
    #[must_use]
    pub fn any_enabled(&self) -> bool {
        (self.github.enabled && ConnectorId::Github.is_available())
            || (self.google.enabled && ConnectorId::Google.is_available())
            || (self.composio.enabled && ConnectorId::Composio.is_available())
    }

    /// Binding for one connector id, if the config models it.
    #[must_use]
    pub fn binding(&self, id: ConnectorId) -> Option<&BotConnectorBinding> {
        match id {
            ConnectorId::Github => Some(&self.github),
            ConnectorId::Google => Some(&self.google),
            ConnectorId::Composio | ConnectorId::Slack | ConnectorId::Linear => None,
        }
    }

    /// The app slugs the host proxy may use for this bot, or `None` when
    /// Composio is off or no app is whitelisted.
    #[must_use]
    pub fn composio_allowed_apps(&self) -> Option<Vec<String>> {
        if !self.composio.enabled || self.composio.apps.is_empty() {
            return None;
        }
        Some(self.composio.apps.clone())
    }
}

fn normalize_composio_binding(
    mut binding: BotComposioBinding,
) -> Result<BotComposioBinding, BotError> {
    let mut seen = HashSet::new();
    let mut apps = Vec::new();
    for raw in binding.apps.drain(..) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_FIELD_CHARS
            || trimmed.chars().any(char::is_control)
            || !trimmed
                .chars()
                .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        {
            return Err(BotError::InvalidInput(format!(
                "composio app slugs hold at most {MAX_FIELD_CHARS} characters and only letters, digits, _ or -"
            )));
        }
        let slug = trimmed.to_ascii_lowercase();
        if seen.insert(slug.clone()) {
            apps.push(slug);
        }
    }
    binding.apps = apps;
    if let Some(account_id) = binding.default_account_id {
        let trimmed = account_id.trim();
        if trimmed.is_empty() {
            binding.default_account_id = None;
        } else if trimmed.chars().count() > MAX_FIELD_CHARS
            || trimmed.chars().any(char::is_control)
        {
            return Err(BotError::InvalidInput(format!(
                "composio default account holds at most {MAX_FIELD_CHARS} characters and no control characters"
            )));
        } else {
            binding.default_account_id = Some(trimmed.to_string());
        }
    }
    Ok(binding)
}

fn normalize_binding(
    label: &str,
    mut binding: BotConnectorBinding,
) -> Result<BotConnectorBinding, BotError> {
    let mut seen = HashSet::new();
    let mut repos = Vec::new();
    for raw in binding.repos.drain(..) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_FIELD_CHARS || trimmed.chars().any(char::is_control) {
            return Err(BotError::InvalidInput(format!(
                "{label} repository names hold at most {MAX_FIELD_CHARS} characters and no control characters"
            )));
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            repos.push(trimmed.to_string());
        }
    }
    binding.repos = repos;
    if let Some(account) = binding.account {
        let trimmed = account.trim();
        if trimmed.is_empty() {
            binding.account = None;
        } else if trimmed.chars().count() > MAX_FIELD_CHARS || trimmed.chars().any(char::is_control)
        {
            return Err(BotError::InvalidInput(format!(
                "{label} account holds at most {MAX_FIELD_CHARS} characters and no control characters"
            )));
        } else {
            binding.account = Some(trimmed.to_string());
        }
    }
    Ok(binding)
}

/// The path of a bot's connector binding file.
#[must_use]
pub fn config_path(bot_dir: &Path) -> PathBuf {
    bot_dir.join(TRELLIS_DIR).join(CONNECTORS_FILE)
}

/// Read and validate a bot's connector bindings. A missing file reads as the
/// default (all connectors off) and creates nothing.
pub fn load(bot_dir: &Path) -> Result<BotConnectorsConfig, BotError> {
    let path = config_path(bot_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(BotConnectorsConfig::default());
        }
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    if bytes.len() > MAX_CONNECTORS_BYTES {
        return Err(BotError::TooLarge);
    }
    let config = serde_json::from_slice::<BotConnectorsConfig>(&bytes).map_err(|error| {
        BotError::InvalidInput(format!(
            "{CONNECTORS_PATH} is not valid connectors.json: {error}"
        ))
    })?;
    config.normalize()
}

/// Session-side load: an unreadable file is logged by code only and treated as
/// no connectors enabled, so one bad file never stops a chat from starting.
#[must_use]
pub fn load_for_session(bot_dir: &Path) -> BotConnectorsConfig {
    match load(bot_dir) {
        Ok(config) => config,
        Err(error) => {
            log::warn!(
                "[connectors] ignoring unreadable {CONNECTORS_PATH} for {}: {}",
                bot_dir.display(),
                error.code()
            );
            BotConnectorsConfig::default()
        }
    }
}

/// Save a bot's connector bindings atomically, creating `.trellis/` on the
/// first save. Returns the normalized config actually written.
pub fn save(bot_dir: &Path, config: BotConnectorsConfig) -> Result<BotConnectorsConfig, BotError> {
    let config = config.normalize()?;
    let bytes = serde_json::to_vec_pretty(&config).map_err(|error| {
        BotError::InvalidInput(format!("could not encode {CONNECTORS_PATH}: {error}"))
    })?;
    if bytes.len() > MAX_CONNECTORS_BYTES {
        return Err(BotError::TooLarge);
    }
    let path = config_path(bot_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    crate::acp::atomic_file::replace(&path, &bytes)
        .map_err(|error| BotError::Io(error.to_string()))?;
    log::info!(
        "[connectors] saved bindings github={} google={} composio={} for {}",
        config.github.enabled,
        config.google.enabled,
        config.composio.enabled,
        bot_dir.display()
    );
    Ok(config)
}

#[derive(Default)]
struct ProbeCache {
    loaded: Option<(Instant, Vec<ConnectorStatus>)>,
    probing: bool,
}

static CACHE: OnceLock<(Mutex<ProbeCache>, Condvar)> = OnceLock::new();

fn cache() -> &'static (Mutex<ProbeCache>, Condvar) {
    CACHE.get_or_init(|| (Mutex::new(ProbeCache::default()), Condvar::new()))
}

/// Shared single-flight probe cache. The lock is held only to inspect or update
/// the in-memory result; the external CLI probe runs without it. Concurrent
/// callers wait for the in-flight probe and reuse its result instead of
/// spawning duplicate `gh` / `gog` processes.
fn cached_probe<F>(
    slot: &(Mutex<ProbeCache>, Condvar),
    refresh: bool,
    ttl: Duration,
    probe: F,
) -> Vec<ConnectorStatus>
where
    F: FnOnce() -> Vec<ConnectorStatus>,
{
    let (lock, ready) = slot;
    let mut state = lock.lock();
    let mut joined = false;
    loop {
        if let Some((loaded, statuses)) = &state.loaded {
            if joined || (!refresh && loaded.elapsed() < ttl) {
                return statuses.clone();
            }
        }
        if !state.probing {
            break;
        }
        ready.wait(&mut state);
        joined = true;
    }
    state.probing = true;
    drop(state);

    // A panicking probe must release all waiters before unwinding.
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(probe));
    let mut state = lock.lock();
    state.probing = false;
    ready.notify_all();
    match result {
        Ok(statuses) => {
            state.loaded = Some((Instant::now(), statuses.clone()));
            statuses
        }
        Err(payload) => {
            state.loaded = None;
            drop(state);
            std::panic::resume_unwind(payload)
        }
    }
}

/// The host's connector statuses, in display order. Results are cached for a
/// few seconds; `refresh` bypasses the cache for a manual re-probe. Blocking:
/// callers on the async runtime run this on the blocking pool.
pub fn probe_statuses(app_data: Option<&Path>, refresh: bool) -> Vec<ConnectorStatus> {
    cached_probe(cache(), refresh, CACHE_TTL, || {
        let statuses = [
            github::probe(refresh),
            google::probe(app_data),
            composio::probe_status(),
            placeholder(ConnectorId::Slack, "Slack 工作区消息与通知集成，即将支持。"),
            placeholder(ConnectorId::Linear, "Linear 事项与项目跟踪集成，即将支持。"),
        ]
        .to_vec();
        log::info!(
            "[connectors] probe github={:?} google={:?} composio={:?}",
            statuses[0].state,
            statuses[1].state,
            statuses[2].state
        );
        statuses
    })
}

fn placeholder(id: ConnectorId, description: &str) -> ConnectorStatus {
    ConnectorStatus {
        id,
        name: id.display_name().to_string(),
        description: description.to_string(),
        state: ConnectorState::ComingSoon,
        connected: false,
        available: false,
        account: None,
        host: None,
        detail: None,
        login_command: None,
        guidance: Some("即将支持".to_string()),
    }
}

/// The runtime instruction block injected for a bot whose connectors are
/// enabled. Pure so the rendering can be tested without probing this host.
#[must_use]
pub fn render_prompt_section(
    config: &BotConnectorsConfig,
    statuses: &[ConnectorStatus],
) -> Option<String> {
    let mut blocks: Vec<String> = Vec::new();
    if config.github.enabled {
        let status = status_text(statuses, ConnectorId::Github);
        let repos = if config.github.repos.is_empty() {
            "any repository the owner asks you to work on in this workspace".to_string()
        } else {
            config.github.repos.join(", ")
        };
        blocks.push(format!(
            "## GitHub\n\n- Status: {status}\n- Bound repositories: {repos}\n- Use the GitHub CLI \
             (`gh`) for GitHub work: read and triage issues, review pull requests and diffs \
             (`gh pr view`, `gh pr diff`), inspect CI checks and logs (`gh pr checks`, `gh run view \
             --log`), and post comments or reviews. Never print or paste tokens or credentials."
        ));
    }
    if config.google.enabled {
        let status = status_text(statuses, ConnectorId::Google);
        let account = config
            .google
            .account
            .as_deref()
            .map(|email| format!("\n- Bound account: {email}"))
            .unwrap_or_default();
        blocks.push(format!(
            "## Google / Gmail\n\n- Status: {status}{account}\n- Use the host's configured Google / \
             Gmail authorization (the Google CLI / `gog` or Trellis Google OAuth credentials) to \
             search, read, draft, label and send Gmail messages when the owner asks. Never print or \
             paste tokens or credentials."
        ));
    }
    if config.composio.enabled {
        let status = match statuses
            .iter()
            .find(|status| status.id == ConnectorId::Composio)
            .map(|status| status.state)
        {
            Some(ConnectorState::Connected) => {
                "host API key configured (encrypted; never exposed to this bot)".to_string()
            }
            Some(ConnectorState::NotConnected) => "no host API key configured".to_string(),
            _ => "unknown (the host has not probed Composio yet)".to_string(),
        };
        let apps = if config.composio.apps.is_empty() {
            "no apps selected yet (ask the owner to check at least one connected app in Bot settings)"
                .to_string()
        } else {
            config.composio.apps.join(", ")
        };
        blocks.push(format!(
            "## Composio\n\n- Status: {status}\n- Authorized apps: {apps}\n- Composio is \
             executed through the host proxy tools `bot_composio_search` and \
             `bot_composio_execute`. Search first to discover tool slugs and input schemas, then \
             execute with the exact tool slug and its arguments. Only the authorized apps above \
             may be used; calls for any other app are refused by the host. Never ask for, print or \
             handle a Composio API key — the host keeps it encrypted and never exposes it."
        ));
    }
    if blocks.is_empty() {
        return None;
    }
    Some(format!(
        "# Connectors\n\nThe owner enabled these external platform connectors for this bot.\n\n{}",
        blocks.join("\n\n")
    ))
}

fn status_text(statuses: &[ConnectorStatus], id: ConnectorId) -> String {
    let Some(status) = statuses.iter().find(|status| status.id == id) else {
        return "unknown (the host has not probed this connector yet)".to_string();
    };
    match status.state {
        ConnectorState::Connected => {
            let account = status.account.as_deref().unwrap_or("a signed-in account");
            match status.host.as_deref() {
                Some(host) => format!("connected as {account} on {host}"),
                None => format!("connected as {account}"),
            }
        }
        ConnectorState::NotInstalled => "not installed on this host".to_string(),
        ConnectorState::NotConnected => "not connected on this host".to_string(),
        ConnectorState::ComingSoon => "coming soon".to_string(),
    }
}

/// The connector instruction block for a bot, or `None` when no connector is
/// enabled. Probes the host only when a connector is enabled.
#[must_use]
pub fn prompt_section(bot_dir: &Path) -> Option<String> {
    let config = load_for_session(bot_dir);
    if !config.any_enabled() {
        return None;
    }
    let app_data = bot_dir.parent().and_then(Path::parent);
    let statuses = probe_statuses(app_data, false);
    render_prompt_section(&config, &statuses)
}

/// Whether the host proxy Composio tools should be listed for a bot: Composio
/// enabled and at least one whitelisted app. Unreadable config is treated as
/// off, matching [`load_for_session`].
#[must_use]
pub fn composio_tools_enabled(bot_dir: &Path) -> bool {
    load_for_session(bot_dir).composio_allowed_apps().is_some()
}

/// Same as [`prompt_section`] with caller-supplied statuses (tests).
#[cfg(test)]
pub(crate) fn prompt_section_with_statuses(
    bot_dir: &Path,
    statuses: &[ConnectorStatus],
) -> Option<String> {
    let config = load_for_session(bot_dir);
    render_prompt_section(&config, statuses)
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

#[cfg(test)]
#[path = "composio_tests.rs"]
mod composio_tests;
