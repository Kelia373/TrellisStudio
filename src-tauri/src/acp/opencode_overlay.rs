//! A throwaway `OPENCODE_CONFIG_DIR` that adds one API provider to OpenCode 2.x.
//!
//! The user's own OpenCode install keeps its config. The channel runs OpenCode
//! against a temporary directory instead: it holds a generated `opencode.json`
//! naming the provider and its key (read from the vault at this moment), and
//! links the user's other on-disk assets in read-only so their local settings,
//! plugins and agent files still apply. The generated file is the only copy of
//! the key, it is written owner-only, and [`OpenCodeOverlay::drop`] removes the
//! whole directory, so a finished session leaves no plaintext behind.
//!
//! Version gate: this channel targets OpenCode `>= 2.0` only. A 1.x install is
//! refused with [`OverlayError::UnsupportedVersion`] rather than run in a
//! second, untested mode — the caller offers an upgrade or the built-in catalog
//! install instead.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use super::api_providers::ApiProviderConfig;
use super::opencode_version::parse_opencode_major;

/// The config file OpenCode reads from `OPENCODE_CONFIG_DIR`.
const CONFIG_FILE: &str = "opencode.json";
/// The managed standing instructions, read from the same directory.
pub const AGENTS_FILE: &str = "AGENTS.md";
/// The largest user config this host will merge, in bytes.
const MAX_USER_CONFIG_BYTES: u64 = 1024 * 1024;
/// The environment variable OpenCode resolves its config directory from.
pub const CONFIG_DIR_ENV: &str = "OPENCODE_CONFIG_DIR";
/// Never linked from the user's directory: the generated config replaces the
/// first, and the second is a credential the overlay has no use for.
const SKIPPED_ENTRIES: [&str; 2] = [CONFIG_FILE, "auth.json"];

/// The OpenCode major version this channel runs.
pub const SUPPORTED_MAJOR: u64 = 2;

#[derive(Debug)]
pub enum OverlayError {
    /// The installed OpenCode is not 2.x; the text is the version it reported.
    UnsupportedVersion(String),
    Io(io::Error),
}

impl std::fmt::Display for OverlayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedVersion(version) => write!(
                f,
                "opencode_2_required: this channel needs OpenCode {SUPPORTED_MAJOR}.0 or newer, found {version}"
            ),
            Self::Io(error) => write!(f, "opencode overlay: {error}"),
        }
    }
}

impl std::error::Error for OverlayError {}

impl From<io::Error> for OverlayError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl OverlayError {
    /// The stable wire code a caller returns.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnsupportedVersion(_) => "OPENCODE_2_REQUIRED",
            Self::Io(_) => "OPENCODE_OVERLAY_FAILED",
        }
    }
}

/// What one channel start needs beyond the provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ChannelOptions {
    /// A background, lightweight task: pass `mcp: {}` so OpenCode starts no
    /// stdio MCP server of its own for work that cannot use one.
    pub disable_mcp: bool,
}

/// The temporary config directory, removed when this value drops.
pub struct OpenCodeOverlay {
    root: PathBuf,
    config_dir: PathBuf,
}

impl OpenCodeOverlay {
    /// Build the isolated directory for `provider`. `base` is the user's own
    /// OpenCode config directory when it exists; its assets are linked in.
    ///
    /// The key is written only here, owner-only, and removed with the directory.
    pub fn create(
        parent: &Path,
        base: Option<&Path>,
        provider: &ApiProviderConfig,
        api_key: &str,
        options: ChannelOptions,
    ) -> Result<Self, OverlayError> {
        Self::create_for_bot(parent, base, provider, api_key, options, None, None)
    }

    /// [Self::create] for a bot: its compiled instructions become the managed
    /// \AGENTS.md\ OpenCode reads from this directory, and its \skills/\ folder is
    /// linked in beside it, so the standing instructions travel with the process
    /// instead of being pasted ahead of the first prompt.
    pub fn create_for_bot(
        parent: &Path,
        base: Option<&Path>,
        provider: &ApiProviderConfig,
        api_key: &str,
        options: ChannelOptions,
        bot: Option<&crate::bots::SessionPackage>,
        mcp: Option<&Value>,
    ) -> Result<Self, OverlayError> {
        Self::create_merged(
            parent,
            base,
            &[(provider.clone(), api_key.to_string())],
            options,
            bot,
            mcp,
        )
    }

    /// [`Self::create`] for an ordinary OpenCode ACP bot (no API provider
    /// binding): the isolated directory keeps the user's own `opencode.json`
    /// (model/project/connector config), writes the bot's compiled standing
    /// instructions as `AGENTS.md` and links its allowed skills.
    pub fn create_for_bot_acp(
        parent: &Path,
        base: Option<&Path>,
        options: ChannelOptions,
        bot: &crate::bots::SessionPackage,
        mcp: Option<&Value>,
    ) -> Result<Self, OverlayError> {
        Self::create_merged(parent, base, &[], options, Some(bot), mcp)
    }

    /// [`Self::create`] for a plain OpenCode start with the user's enabled API
    /// providers merged in: their own `opencode.json` is read and kept, and the
    /// providers are added beside whatever it already names.
    pub fn create_for_providers(
        parent: &Path,
        base: Option<&Path>,
        providers: &[(ApiProviderConfig, String)],
        options: ChannelOptions,
    ) -> Result<Self, OverlayError> {
        Self::create_merged(parent, base, providers, options, None, None)
    }

    fn create_merged(
        parent: &Path,
        base: Option<&Path>,
        providers: &[(ApiProviderConfig, String)],
        options: ChannelOptions,
        bot: Option<&crate::bots::SessionPackage>,
        mcp: Option<&Value>,
    ) -> Result<Self, OverlayError> {
        // A fresh directory per start: two sessions never share one config.
        let root = parent.join(format!("opencode-api-{}", uuid::Uuid::new_v4()));
        let config_dir = root.join("config");
        fs::create_dir_all(&config_dir)?;
        let overlay = Self { root, config_dir };
        overlay.link_assets(base, bot.is_some())?;
        overlay.write_bot_assets(bot)?;
        // The user's own file is read here and never written: the merged body
        // goes to the overlay's owner-only copy.
        let user = user_config(base);
        let config = config_with_providers(user.as_ref(), providers, options, mcp);
        let bytes = serde_json::to_vec_pretty(&config)
            .map_err(|error| OverlayError::Io(io::Error::other(error)))?;
        // Owner-only: this file holds the key.
        crate::acp::atomic_file::replace_private(&overlay.config_dir.join(CONFIG_FILE), &bytes)?;
        log::info!(
            "[opencode-overlay] isolated config for {} provider(s), mcp {}",
            providers.len(),
            if options.disable_mcp { "off" } else { "on" }
        );
        Ok(overlay)
    }

    /// The directory to point `OPENCODE_CONFIG_DIR` at.
    #[must_use]
    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    /// The one environment entry a channel start adds.
    #[must_use]
    pub fn env(&self) -> (String, String) {
        (
            CONFIG_DIR_ENV.to_string(),
            self.config_dir().display().to_string(),
        )
    }

    /// Link the user's own assets in, read-only, so their local OpenCode setup
    /// still applies. Their `opencode.json` and `auth.json` stay out.
    ///
    /// In bot mode the whole global `skills/` directory is skipped: the bot's
    /// resolved skill list decides which shared skills it may use, and those
    /// are linked individually below into a fresh unique `skills/` directory.
    /// Linking the global directory wholesale would collide with the bot's
    /// `skills/` target (junction/symlink already exists) and expose skills the
    /// bot did not select.
    fn link_assets(&self, base: Option<&Path>, bot_mode: bool) -> Result<(), OverlayError> {
        let Some(base) = base.filter(|base| base.is_dir()) else {
            return Ok(());
        };
        for entry in fs::read_dir(base)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if SKIPPED_ENTRIES.iter().any(|skipped| *skipped == name) {
                continue;
            }
            if bot_mode && name.eq_ignore_ascii_case("skills") {
                continue;
            }
            let target = self.config_dir.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                link_dir(&entry.path(), &target)?;
            } else {
                link_file(&entry.path(), &target)?;
            }
        }
        Ok(())
    }

    /// The bot's own assets, managed by the host: its compiled standing
    /// instructions as `AGENTS.md` (OpenCode reads it from this directory), and
    /// a unique `skills/` directory built from the bot's resolved allowed skill
    /// list (private skills already override same-named shared ones). A bot
    /// without instructions or skills writes nothing, so an empty page never
    /// hides a project's own file.
    fn write_bot_assets(&self, bot: Option<&crate::bots::SessionPackage>) -> Result<(), OverlayError> {
        let Some(bot) = bot else {
            return Ok(());
        };
        if !bot.instructions.trim().is_empty() {
            crate::acp::atomic_file::replace(
                &self.config_dir.join(AGENTS_FILE),
                bot.instructions.as_bytes(),
            )?;
        }
        if bot.skills.is_empty() {
            return Ok(());
        }
        // Private > project > global when two different skills resolve to the
        // same on-disk folder name: the overlay just needs one target per name.
        fn scope_priority(scope: &str) -> u8 {
            match scope {
                "bot" => 3,
                "project" => 2,
                _ => 1,
            }
        }
        let mut selected: std::collections::BTreeMap<String, (u8, &Path)> =
            std::collections::BTreeMap::new();
        for skill in &bot.skills {
            let Some(source_dir) = Path::new(&skill.path).parent() else {
                continue;
            };
            if !source_dir.is_dir() {
                continue;
            }
            // Only the source folder's basename may become a link target.
            let Some(directory) = source_dir.file_name() else {
                continue;
            };
            let directory = directory.to_string_lossy().into_owned();
            let key = if cfg!(windows) { directory.to_lowercase() } else { directory };
            let priority = scope_priority(&skill.scope);
            let replace = selected
                .get(&key)
                .is_none_or(|(existing_priority, _)| *existing_priority < priority);
            if replace {
                selected.insert(key, (priority, source_dir));
            }
        }
        let skills_root = self.config_dir.join("skills");
        fs::create_dir_all(&skills_root)?;
        for (_, source_dir) in selected.into_values() {
            if let Some(name) = source_dir.file_name() {
                link_dir(source_dir, &skills_root.join(name))?;
            }
        }
        Ok(())
    }
}

impl Drop for OpenCodeOverlay {
    fn drop(&mut self) {
        // The links are links: removing the tree removes them, never the user's
        // files they point at.
        if let Err(error) = fs::remove_dir_all(&self.root) {
            log::warn!(
                "[opencode-overlay] could not remove {}: {}",
                self.root.display(),
                error.kind()
            );
        }
    }
}

/// A directory link. Windows gets a junction (no privilege needed); Unix a
/// symlink.
fn link_dir(source: &Path, target: &Path) -> Result<(), OverlayError> {
    #[cfg(windows)]
    {
        crate::junction::create_junction(source, target).map_err(|error| {
            OverlayError::Io(io::Error::other(format!(
                "could not link {}: {error}",
                source.display()
            )))
        })
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, target)?;
        Ok(())
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = (source, target);
        Ok(())
    }
}

/// A file entry. A file symlink needs a privilege Windows may not grant, so the
/// file is copied instead; both copies are removed with the overlay.
fn link_file(source: &Path, target: &Path) -> Result<(), OverlayError> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, target)?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::copy(source, target)?;
        Ok(())
    }
}

/// The `opencode.json` body for one API provider.
#[cfg(test)]
#[must_use]
pub fn provider_config(
    provider: &ApiProviderConfig,
    api_key: &str,
    options: ChannelOptions,
    mcp: Option<&Value>,
) -> Value {
    config_with_providers(None, &[(provider.clone(), api_key.to_string())], options, mcp)
}

/// The `opencode.json` body for any number of providers, merged over the
/// user's own file.
///
/// `user` is what the user's `opencode.json` already says, when this host
/// found one. Every field and every provider entry in it is kept; ours are
/// added beside them, replacing only an entry with the same id. The user's
/// file on disk is read, never written: this body goes to the overlay's own
/// directory.
#[must_use]
pub fn config_with_providers(
    user: Option<&Value>,
    providers: &[(ApiProviderConfig, String)],
    options: ChannelOptions,
    mcp: Option<&Value>,
) -> Value {
    let mut config = user
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    config
        .entry("$schema".to_string())
        .or_insert_with(|| json!("https://opencode.ai/config.json"));

    let mut merged = config
        .get("provider")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (provider, api_key) in providers {
        merged.insert(provider.id.clone(), provider_entry(provider, api_key));
    }
    if !merged.is_empty() {
        config.insert("provider".into(), Value::Object(merged));
    }
    if !providers.is_empty() {
        // Only our configured providers may be enabled for this isolated
        // runtime. Without this allowlist OpenCode also surfaces other local
        // providers (Command Code, built-in free models) under this API account.
        config.insert(
            "enabled_providers".into(),
            Value::Array(
                providers
                    .iter()
                    .map(|(provider, _)| Value::String(provider.id.clone()))
                    .collect(),
            ),
        );
    }

    if options.disable_mcp {
        // An explicit empty map: a background task runs no MCP server at all.
        config.insert("mcp".into(), json!({}));
    } else if let Some(mcp) = mcp {
        // The bot's own selection, when it keeps an isolated list.
        config.insert("mcp".into(), mcp.clone());
    }

    // OpenCode 2's default build agent allows everything without asking, so
    // the host would never receive a `session/request_permission` for the
    // Trellis permission tiers to govern. Keep the user's rules for other
    // actions, but force edit/shell to ask: the host then auto-approves by the
    // active tier (accept-edits allows Edit; full-access allows everything;
    // ask leaves the permission card to the user).
    let mut permissions = config
        .get("permissions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    permissions.retain(|rule| {
        let action = rule.get("action").and_then(Value::as_str);
        !matches!(action, Some("edit") | Some("shell"))
    });
    permissions.push(json!({ "action": "edit", "resource": "*", "effect": "ask" }));
    permissions.push(json!({ "action": "shell", "resource": "*", "effect": "ask" }));
    config.insert("permissions".into(), Value::Array(permissions));
    Value::Object(config)
}

/// One provider's entry, in the shape OpenCode reads.
fn provider_entry(provider: &ApiProviderConfig, api_key: &str) -> Value {
    let mut models = Map::new();
    for model in &provider.models {
        models.insert(model.clone(), json!({ "name": model }));
    }
    let mut entry = Map::new();
    entry.insert("npm".into(), json!(provider.kind.opencode_npm()));
    entry.insert("name".into(), json!(provider.name));
    entry.insert(
        "options".into(),
        json!({
            "baseURL": provider.kind.sdk_base_url(&provider.base_url),
            "apiKey": api_key
        }),
    );
    if !models.is_empty() {
        entry.insert("models".into(), Value::Object(models));
    }
    Value::Object(entry)
}

/// The user's own `opencode.json`, when `base` has one that parses as an
/// object. A large or malformed file is ignored with a warning: the overlay
/// still works, it just cannot merge what it cannot read.
fn user_config(base: Option<&Path>) -> Option<Value> {
    let path = base?.join(CONFIG_FILE);
    let metadata = fs::metadata(&path).ok()?;
    if metadata.len() > MAX_USER_CONFIG_BYTES {
        log::warn!(
            "[opencode-overlay] {} is larger than {MAX_USER_CONFIG_BYTES} bytes; not merging it",
            path.display()
        );
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    match serde_json::from_str::<Value>(&text) {
        Ok(value) if value.is_object() => Some(value),
        Ok(_) => {
            log::warn!(
                "[opencode-overlay] {} is not a JSON object; not merging it",
                path.display()
            );
            None
        }
        Err(error) => {
            log::warn!(
                "[opencode-overlay] {} does not parse ({error}); not merging it",
                path.display()
            );
            None
        }
    }
}

/// The `mcp` block for the generated config, from the host's MCP list entries
/// (`{ name, command, args, env }` for stdio, `{ name, url, headers }` for
/// remote). A disabled or malformed entry is left out rather than half-written.
///
/// `${VAR}` references in `env` and `headers` are expanded in memory, vault
/// first and host environment second — the same order the probe uses, so a
/// server the user encrypted in Settings keeps working here. `lookup` is
/// `(owner, name)`; a server with a reference it cannot resolve is skipped
/// whole and logged by name only, because a half-expanded credential would
/// either break the server or leak into its logs.
#[must_use]
pub fn mcp_config(
    servers: &[Value],
    lookup: &dyn Fn(&str, &str) -> Option<String>,
) -> Value {
    let mut map = Map::new();
    for server in servers {
        if server.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let Some(name) = server.get("name").and_then(Value::as_str) else {
            continue;
        };
        if name.trim().is_empty() {
            continue;
        }
        let mut entry = Map::new();
        let mut complete = true;
        // The vault owner the Encrypt flow used: the registry id, falling back
        // to the name for a client that has not adopted ids.
        let owner = server
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(name);
        match server.get("command").and_then(Value::as_str) {
            Some(command) if !command.trim().is_empty() => {
                let mut argv = vec![json!(command)];
                if let Some(args) = server.get("args").and_then(Value::as_array) {
                    argv.extend(args.iter().cloned());
                }
                entry.insert("type".into(), json!("local"));
                entry.insert("command".into(), Value::Array(argv));
                if let Some(env) = server.get("env") {
                    match expand_pairs(owner, env, lookup) {
                        Some(env) => {
                            entry.insert("environment".into(), env);
                        }
                        None => complete = false,
                    }
                }
            }
            _ => {
                let Some(url) = server.get("url").and_then(Value::as_str) else {
                    continue;
                };
                entry.insert("type".into(), json!("remote"));
                entry.insert("url".into(), json!(url));
                if let Some(headers) = server.get("headers") {
                    match expand_pairs(owner, headers, lookup) {
                        Some(headers) => {
                            entry.insert("headers".into(), headers);
                        }
                        None => complete = false,
                    }
                }
            }
        }
        if !complete {
            log::warn!(
                "[opencode-overlay] MCP server {name} left out: a reference in its env or headers is not set"
            );
            continue;
        }
        entry.insert("enabled".into(), json!(true));
        map.insert(name.to_string(), Value::Object(entry));
    }
    Value::Object(map)
}

/// `pairs` with every `${VAR}` expanded for `owner`, or `None` when a
/// reference cannot be resolved.
fn expand_pairs(
    owner: &str,
    pairs: &Value,
    lookup: &dyn Fn(&str, &str) -> Option<String>,
) -> Option<Value> {
    let Some(pairs) = pairs.as_object() else {
        return Some(pairs.clone());
    };
    let mut expanded = Map::new();
    for (key, value) in pairs {
        let Some(text) = value.as_str() else {
            expanded.insert(key.clone(), value.clone());
            continue;
        };
        let missing = crate::acp::mcp_probe::vars::placeholders(text)
            .into_iter()
            .any(|name| lookup(owner, &name).is_none());
        if missing {
            return None;
        }
        let value = crate::acp::mcp_probe::vars::expand(text, &|name| lookup(owner, name));
        expanded.insert(key.clone(), Value::String(value));
    }
    Some(Value::Object(expanded))
}

/// Refuse anything but OpenCode 2.x. The text is `opencode --version`'s output.
pub fn require_opencode_v2(version_output: &str) -> Result<(), OverlayError> {
    match parse_opencode_major(version_output) {
        Some(major) if major == SUPPORTED_MAJOR => Ok(()),
        _ => Err(OverlayError::UnsupportedVersion(
            version_output.trim().to_string(),
        )),
    }
}

/// Build the overlay for one provider after refusing a non-2.x install.
pub fn prepare(
    parent: &Path,
    base: Option<&Path>,
    provider: &ApiProviderConfig,
    api_key: &str,
    version_output: &str,
    options: ChannelOptions,
) -> Result<OpenCodeOverlay, OverlayError> {
    require_opencode_v2(version_output)?;
    OpenCodeOverlay::create(parent, base, provider, api_key, options)
}

/// Why a channel could not be built, in the codes the panel shows.
#[derive(Debug)]
pub enum ChannelError {
    /// No such provider in the list.
    NotFound(String),
    /// The provider has no stored key.
    KeyMissing(String),
    /// The install is missing or not 2.x.
    Version(String),
    Overlay(OverlayError),
}

impl std::fmt::Display for ChannelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "api_provider_not_found:{id}"),
            Self::KeyMissing(id) => write!(f, "api_provider_key_missing:{id}"),
            Self::Version(detail) => write!(f, "OPENCODE_2_REQUIRED: {detail}"),
            Self::Overlay(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for ChannelError {}

impl ChannelError {
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "API_PROVIDER_NOT_FOUND",
            Self::KeyMissing(_) => "API_PROVIDER_KEY_MISSING",
            Self::Version(_) => "OPENCODE_2_REQUIRED",
            Self::Overlay(error) => error.code(),
        }
    }
}

/// The user's own OpenCode config directory, when it exists. The overlay links
/// its assets in and never writes to it.
#[must_use]
pub fn user_config_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")));
    let dir = base?.join("opencode");
    dir.is_dir().then_some(dir)
}

/// Build a channel for a stored provider: its config, its key from the vault,
/// and an isolated config directory the caller keeps for the session's lifetime.
pub fn start(
    parent: &Path,
    base: Option<&Path>,
    providers: &super::api_providers::ApiProviders<'_>,
    provider_id: &str,
    version_output: &str,
    options: ChannelOptions,
) -> Result<OpenCodeOverlay, ChannelError> {
    let config = providers
        .config_of(provider_id)
        .map_err(|error| ChannelError::Overlay(OverlayError::Io(io::Error::other(error.to_string()))))?
        .ok_or_else(|| ChannelError::NotFound(provider_id.to_string()))?;
    let api_key = providers
        .api_key_of(provider_id)
        .map_err(|error| ChannelError::Overlay(OverlayError::Io(io::Error::other(error.to_string()))))?
        .ok_or_else(|| ChannelError::KeyMissing(provider_id.to_string()))?;
    prepare(parent, base, &config, &api_key, version_output, options)
        .map_err(ChannelError::Overlay)
}

#[cfg(test)]
mod tests;
