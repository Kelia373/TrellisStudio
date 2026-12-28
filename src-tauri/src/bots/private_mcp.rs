//! A bot's private MCP servers, stored inside its own folder at
//! `.trellis/bot-tools.json`.
//!
//! The file mirrors Orca's `bot-tools.json` shape:
//! `{ "servers": [{ "name", "command"?, "args"?, "url"?, "transport"?, "env"?, "headers"? }] }`.
//! A missing file is an empty list: older bots need no migration and the host
//! only creates `.trellis/` when the user saves a private server.
//!
//! Private servers belong to this bot only. They are merged with the global
//! servers a session already gets, with the private entry winning a name
//! clash, and are never written back into the global MCP registry. Secret
//! values in `env` / `headers` are never logged: only counts and names of
//! well-formed servers reach the log.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::BotError;

/// The hidden folder a bot owns for host-managed state.
pub const TRELLIS_DIR: &str = ".trellis";
/// The private MCP config's file name under [`TRELLIS_DIR`].
pub const PRIVATE_MCP_FILE: &str = "bot-tools.json";
/// The bot-relative path of the private MCP config.
pub const PRIVATE_MCP_PATH: &str = ".trellis/bot-tools.json";
/// The largest private config this host reads or writes.
const MAX_PRIVATE_MCP_BYTES: usize = super::MAX_FILE_BYTES;
/// The longest server name accepted.
const MAX_SERVER_NAME_CHARS: usize = 120;

/// The transport a private server speaks. Omitted in the file, it is derived
/// from `command` (stdio) or `url` (http).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum PrivateMcpTransport {
    Stdio,
    Http,
    Sse,
}

/// One private MCP server entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrivateMcpServer {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<PrivateMcpTransport>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
}

impl PrivateMcpServer {
    /// The transport this entry uses: the explicit one, or the one its
    /// command / url implies.
    #[must_use]
    pub fn resolved_transport(&self) -> Option<PrivateMcpTransport> {
        self.transport.or_else(|| {
            if self
                .command
                .as_deref()
                .is_some_and(|command| !command.trim().is_empty())
            {
                Some(PrivateMcpTransport::Stdio)
            } else if self
                .url
                .as_deref()
                .is_some_and(|url| !url.trim().is_empty())
            {
                Some(PrivateMcpTransport::Http)
            } else {
                None
            }
        })
    }

    /// Trim the fields and refuse a server a session could not start. Error
    /// messages name fields and server names only, never env / header values.
    fn normalize(mut self) -> Result<Self, BotError> {
        self.name = self.name.trim().to_string();
        if self.name.is_empty() {
            return Err(BotError::InvalidInput(
                "a private MCP server needs a name".into(),
            ));
        }
        if self.name.chars().count() > MAX_SERVER_NAME_CHARS {
            return Err(BotError::InvalidInput(format!(
                "a private MCP server name holds at most {MAX_SERVER_NAME_CHARS} characters"
            )));
        }
        if self.name.chars().any(char::is_control) {
            return Err(BotError::InvalidInput(
                "a private MCP server name cannot contain control characters".into(),
            ));
        }
        if let Some(command) = &self.command {
            self.command = Some(command.trim().to_string());
        }
        if let Some(url) = &self.url {
            self.url = Some(url.trim().to_string());
        }
        let has_command = self
            .command
            .as_deref()
            .is_some_and(|command| !command.is_empty());
        let has_url = self.url.as_deref().is_some_and(|url| !url.is_empty());
        match self.resolved_transport() {
            Some(PrivateMcpTransport::Stdio) if has_command => {}
            Some(PrivateMcpTransport::Http | PrivateMcpTransport::Sse) if has_url => {}
            _ => {
                return Err(BotError::InvalidInput(format!(
                    "private MCP server {:?} needs a command for stdio or a url for http/sse",
                    self.name
                )));
            }
        }
        if self.env.keys().any(|key| key.trim().is_empty()) {
            return Err(BotError::InvalidInput(format!(
                "private MCP server {:?} has an empty env name",
                self.name
            )));
        }
        if self.headers.keys().any(|key| key.trim().is_empty()) {
            return Err(BotError::InvalidInput(format!(
                "private MCP server {:?} has an empty header name",
                self.name
            )));
        }
        Ok(self)
    }

    /// The server in the registry shape OpenCode's `mcp_config` consumes:
    /// `{ name, command, args, env }` or `{ name, url, headers }`.
    #[must_use]
    pub fn to_registry_value(&self) -> Value {
        let mut entry = Map::new();
        entry.insert("name".into(), Value::String(self.name.clone()));
        match self.resolved_transport() {
            Some(PrivateMcpTransport::Stdio) => {
                if let Some(command) = &self.command {
                    entry.insert("command".into(), Value::String(command.clone()));
                }
                if !self.args.is_empty() {
                    entry.insert(
                        "args".into(),
                        Value::Array(
                            self.args
                                .iter()
                                .cloned()
                                .map(Value::String)
                                .collect(),
                        ),
                    );
                }
                if !self.env.is_empty() {
                    entry.insert("env".into(), map_to_value(&self.env));
                }
            }
            Some(PrivateMcpTransport::Http | PrivateMcpTransport::Sse) => {
                if let Some(url) = &self.url {
                    entry.insert("url".into(), Value::String(url.clone()));
                }
                if !self.headers.is_empty() {
                    entry.insert("headers".into(), map_to_value(&self.headers));
                }
            }
            None => {}
        }
        Value::Object(entry)
    }
}

fn map_to_value(map: &BTreeMap<String, String>) -> Value {
    let mut object = Map::new();
    for (key, value) in map {
        object.insert(key.clone(), Value::String(value.clone()));
    }
    Value::Object(object)
}

/// The on-disk `bot-tools.json` body.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PrivateMcpConfig {
    #[serde(default)]
    pub servers: Vec<PrivateMcpServer>,
}

impl PrivateMcpConfig {
    /// Trim and validate every server, rejecting duplicate names. On error no
    /// secret value is included in the message.
    pub fn normalize(mut self) -> Result<Self, BotError> {
        let mut seen: HashSet<String> = HashSet::new();
        let mut servers = Vec::with_capacity(self.servers.len());
        for server in self.servers {
            let server = server.normalize()?;
            if !seen.insert(server.name.to_lowercase()) {
                return Err(BotError::InvalidInput(format!(
                    "private MCP server {:?} is listed more than once",
                    server.name
                )));
            }
            servers.push(server);
        }
        self.servers = servers;
        Ok(self)
    }

    /// How many servers this config carries.
    #[must_use]
    pub fn len(&self) -> usize {
        self.servers.len()
    }

    /// Whether the config names no servers.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.servers.is_empty()
    }
}

/// The path of a bot's private MCP file.
#[must_use]
pub fn config_path(bot_dir: &Path) -> PathBuf {
    bot_dir.join(TRELLIS_DIR).join(PRIVATE_MCP_FILE)
}

/// Read and validate a bot's private MCP config. A missing file reads as an
/// empty list; nothing is created here.
pub fn load(bot_dir: &Path) -> Result<PrivateMcpConfig, BotError> {
    let path = config_path(bot_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PrivateMcpConfig::default());
        }
        Err(error) => return Err(BotError::Io(error.to_string())),
    };
    if bytes.len() > MAX_PRIVATE_MCP_BYTES {
        return Err(BotError::TooLarge);
    }
    let config = serde_json::from_slice::<PrivateMcpConfig>(&bytes).map_err(|error| {
        BotError::InvalidInput(format!(
            "{} is not a valid bot-tools.json: {error}",
            PRIVATE_MCP_PATH
        ))
    })?;
    config.normalize()
}

/// Session-side load: an unreadable or malformed private file is logged by
/// code only and treated as an empty list, so one bad bot config never stops
/// a chat from opening.
#[must_use]
pub fn load_for_session(bot_dir: &Path) -> PrivateMcpConfig {
    match load(bot_dir) {
        Ok(config) => config,
        Err(error) => {
            log::warn!(
                "[bots] ignoring unreadable {} for {}: {}",
                PRIVATE_MCP_PATH,
                bot_dir.display(),
                error.code()
            );
            PrivateMcpConfig::default()
        }
    }
}

/// Save a bot's private MCP config atomically, creating `.trellis/` on the
/// first save. Returns the normalized config actually written.
pub fn save(bot_dir: &Path, config: PrivateMcpConfig) -> Result<PrivateMcpConfig, BotError> {
    let config = config.normalize()?;
    let bytes = serde_json::to_vec_pretty(&config).map_err(|error| {
        BotError::InvalidInput(format!("could not encode {PRIVATE_MCP_PATH}: {error}"))
    })?;
    if bytes.len() > MAX_PRIVATE_MCP_BYTES {
        return Err(BotError::TooLarge);
    }
    let path = config_path(bot_dir);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| BotError::Io(error.to_string()))?;
    }
    crate::acp::atomic_file::replace(&path, &bytes)
        .map_err(|error| BotError::Io(error.to_string()))?;
    log::info!(
        "[bots] saved {} private MCP server(s) in {} for {}",
        config.len(),
        PRIVATE_MCP_PATH,
        bot_dir.display()
    );
    Ok(config)
}

/// How many private servers a bot has; unreadable counts as zero.
#[must_use]
pub fn count(bot_dir: &Path) -> usize {
    load_for_session(bot_dir).len()
}

/// Merge private servers over a list of registry-shaped global servers. A
/// global entry with the same name as a private server is dropped, so the
/// private definition always wins. The global list itself is never modified.
#[must_use]
pub fn merge_registry_values(global: Vec<Value>, private: &PrivateMcpConfig) -> Vec<Value> {
    if private.is_empty() {
        return global;
    }
    let private_names: HashSet<&str> = private
        .servers
        .iter()
        .map(|server| server.name.trim())
        .filter(|name| !name.is_empty())
        .collect();
    let mut merged: Vec<Value> = global
        .into_iter()
        .filter(|entry| {
            entry
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .is_none_or(|name| !private_names.contains(name))
        })
        .collect();
    merged.extend(
        private
            .servers
            .iter()
            .map(PrivateMcpServer::to_registry_value),
    );
    merged
}

#[cfg(test)]
#[path = "private_mcp_tests.rs"]
mod tests;
