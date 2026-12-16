//! The OpenCode 2.x process a bot's chats run on.
//!
//! `OPENCODE_CONFIG_DIR` is process-level, so a bot's standing instructions and
//! provider cannot be swapped per chat inside one process. The host therefore
//! gives each bot its own OpenCode process, keyed by
//! `(bot, provider, mcp posture)`:
//!
//! - every chat of one bot on one provider shares that process, which is what
//!   the reviewer's rule allows;
//! - a different bot, a different provider, or a background task that runs with
//!   MCP off never shares it.
//!
//! The overlay guard lives in [`super::AcpManager::bot_overlays`] for exactly as
//! long as the process: it is removed when the agent is detached, which drops
//! the temporary directory. A bot edited while a process is running keeps that
//! process on the old files; the next process reads the new ones.

use std::collections::HashMap;

use super::{AcpManager, AgentId};
use crate::acp::api_providers::ApiProviders;
use crate::acp::config::AgentConfig;
use crate::acp::opencode_overlay::{self, ChannelOptions, OpenCodeOverlay};
use crate::bots::{EngineKind, SessionPackage};
use crate::secrets::SecretService;

/// The argv a bot's OpenCode process starts with: the ACP subcommand, then
/// the bot's own flags — one entry is one argument, never re-split.
#[must_use]
pub(super) fn bot_agent_args(bot: &SessionPackage) -> Vec<String> {
    let mut args = vec!["acp".to_string()];
    args.extend(bot.extra_args.iter().cloned());
    args
}

/// The process identity of a bot's OpenCode channel.
#[must_use]
pub(super) fn bot_agent_key(bot: &SessionPackage, disable_mcp: bool) -> String {
    let provider = bot
        .engine_binding
        .provider_id
        .as_deref()
        .unwrap_or("none");
    format!(
        "bot:{provider}:{}:{}",
        bot.slug,
        if disable_mcp { "mcp-off" } else { "mcp-on" }
    )
}

impl AcpManager {
    /// The live agent for this bot, spawning it when there is none.
    ///
    /// Refusals are definite and named: an ACP-bound bot, a bot without a
    /// provider, a host without a store, a provider without a key, or a host
    /// without OpenCode 2.x all say why instead of starting a channel that
    /// cannot work.
    pub(super) async fn ensure_bot_agent(
        &self,
        bot: &SessionPackage,
        background: bool,
    ) -> Result<AgentId, String> {
        if bot.engine_binding.kind != EngineKind::OpenCodeApi {
            return Err("BOT_ENGINE_NOT_OPENCODE: this bot runs on an ACP agent".to_string());
        }
        let provider_id = bot
            .engine_binding
            .provider_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| "BOT_PROVIDER_MISSING: this bot has no API provider".to_string())?
            .to_string();
        let key = bot_agent_key(bot, background);
        // A spawn gets its own random agent id, so the reuse key cannot be the
        // id: find the live process that was started for this key instead.
        let candidates: Vec<(AgentId, String)> = self
            .bot_overlays
            .lock()
            .iter()
            .map(|(agent, entry)| (agent.clone(), entry.key.clone()))
            .collect();
        if let Some(agent) = reusable_agent(
            candidates
                .iter()
                .map(|(agent, key)| (agent, key.as_str())),
            &key,
            |agent| self.agents.lock().contains_key(agent),
        ) {
            return Ok(agent);
        }

        let store = crate::web::store::global()
            .ok_or_else(|| "BOT_STORE_UNAVAILABLE: this host has no data directory".to_string())?;
        let providers = ApiProviders::new(store.as_ref(), SecretService::global());
        let config = providers
            .config_of(&provider_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("API_PROVIDER_NOT_FOUND: {provider_id}"))?;
        let api_key = providers
            .api_key_of(&provider_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("API_PROVIDER_KEY_MISSING: {provider_id}"))?;
        let binary = crate::acp::opencode_version::probe_external_opencode_v2().ok_or_else(|| {
            "OPENCODE_2_REQUIRED: install OpenCode 2.0 or newer to run this bot".to_string()
        })?;

        // A background task runs with no MCP server of its own; a chat on an
        // isolated list gets exactly the bot's selection.
        let mcp = if background || bot.mcp_mode != crate::bots::McpMode::Isolated {
            None
        } else {
            Some(opencode_overlay::mcp_config(
                &selected_servers(store.as_ref(), &bot.mcp_server_ids),
                &|owner, name| {
                    // The same resolution the probe uses: the vault under the
                    // server id (or its name), then `mcp:global`, then the host
                    // environment.
                    crate::acp::mcp_probe::vars::lookup(&SecretService::global(), owner, name)
                },
            ))
        };
        let options = ChannelOptions { disable_mcp: background };
        let overlay = OpenCodeOverlay::create_for_bot(
            &std::env::temp_dir(),
            opencode_overlay::user_config_dir().as_deref(),
            &config,
            &api_key,
            options,
            Some(bot),
            mcp.as_ref(),
        )
        .map_err(|error| error.to_string())?;
        let (variable, directory) = overlay.env();

        let mut env = std::collections::HashMap::new();
        env.insert(variable, directory);
        let agent = AgentConfig {
            config_id: Some(key.clone()),
            name: format!("{} (OpenCode)", bot.name),
            command: binary.display().to_string(),
            args: bot_agent_args(bot),
            env,
            allow_terminal: false,
        };
        let outcome = self.spawn(agent).await?;
        log::info!(
            "[bots] started OpenCode for bot {} on provider {provider_id}",
            bot.slug
        );
        self.bot_overlays.lock().insert(
            outcome.agent_id.clone(),
            BotEntry {
                slug: bot.slug.clone(),
                key,
                _overlay: overlay,
            },
        );
        Ok(outcome.agent_id)
    }

    /// Drop the overlay of an agent that is going away: the guard removes its
    /// directory, links included, and the user's own files stay untouched.
    pub(super) fn forget_bot_overlay(&self, agent_id: &AgentId) {
        self.bot_overlays.lock().remove(agent_id);
    }

    /// Stop every live OpenCode runtime owned by `slug` and drop its overlay
    /// guard, so the next chat starts from the updated manifest. Also prunes
    /// overlay entries whose process already died, so a cached overlay can
    /// never survive a bot edit or delete. Idempotent.
    pub async fn stop_bot_runtime(&self, slug: &str) {
        let agents: Vec<AgentId> = {
            let overlays = self.bot_overlays.lock();
            overlays
                .iter()
                .filter(|(_, entry)| entry.slug == slug)
                .map(|(agent, _)| agent.clone())
                .collect()
        };
        let count = agents.len();
        for agent in agents {
            if let Err(error) = self.kill(&agent).await {
                log::warn!(
                    "[bots] could not stop the old runtime for {slug} (agent {}): {error}",
                    agent.0
                );
            }
        }
        self.bot_overlays.lock().retain(|_, entry| entry.slug != slug);
        if count > 0 {
            log::info!("[bots] stopped {count} old OpenCode runtime(s) for {slug}");
        }
    }
}

/// One live bot process: the slug it belongs to, the reuse key it was started
/// for, and the overlay whose guard owns its temporary config directory.
pub(super) struct BotEntry {
    pub(super) slug: String,
    pub(super) key: String,
    /// Held, never read: its Drop removes the generated directory when the
    /// process goes away.
    pub(super) _overlay: OpenCodeOverlay,
}

/// The host's MCP entries the bot selected, in the stored shape the registry
/// keeps. An unknown id is skipped: a deleted server must not fail a chat.
pub(super) fn selected_servers(store: &crate::web::store::WebStore, ids: &[String]) -> Vec<serde_json::Value> {
    if ids.is_empty() {
        return Vec::new();
    }
    let Ok(Some(value)) = store.peek(crate::web::mcp_registry::STORE_KEY) else {
        return Vec::new();
    };
    let Some(entries) = value.get("data").and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    entries
        .iter()
        .filter(|server| {
            server
                .get("id")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|id| ids.iter().any(|wanted| wanted == id))
        })
        .cloned()
        .collect()
}

/// The live agent started for `key`, if any: the entry must carry the key and
/// its agent must still be registered.
pub(super) fn reusable_agent<'a>(
    entries: impl IntoIterator<Item = (&'a AgentId, &'a str)>,
    key: &str,
    is_live: impl Fn(&AgentId) -> bool,
) -> Option<AgentId> {
    entries
        .into_iter()
        .find(|(agent, candidate)| *candidate == key && is_live(agent))
        .map(|(agent, _)| agent.clone())
}

/// The map the manager keeps: one entry per live bot process, keyed by the
/// agent id the spawn actually allocated (never the reuse key).
pub(super) type BotOverlays =
    parking_lot::Mutex<HashMap<AgentId, BotEntry>>;

#[cfg(test)]
#[path = "bot_agent_tests.rs"]
mod bot_agent_tests;

impl AcpManager {
    /// The overlay an ordinary OpenCode start needs, when the user enabled at
    /// least one custom provider.
    ///
    /// A bot overlay already set `OPENCODE_CONFIG_DIR`, so this leaves those
    /// processes alone. A host with no store, no enabled provider, or no key
    /// gets `None` and an untouched process: the user's own OpenCode CLI keeps
    /// working exactly as it did.
    pub(super) fn provider_overlay(
        &self,
        config: &mut AgentConfig,
    ) -> Option<OpenCodeOverlay> {
        use crate::acp::opencode_overlay::CONFIG_DIR_ENV;
        if config.env.contains_key(CONFIG_DIR_ENV) {
            return None;
        }
        let command = super::stderr_ring::command_basename(&config.command).to_ascii_lowercase();
        let config_id = config.config_id.as_deref().unwrap_or_default().to_ascii_lowercase();
        if !command.starts_with("opencode") && !config_id.contains("opencode") {
            return None;
        }
        let store = crate::web::store::global()?;
        let providers = ApiProviders::new(store.as_ref(), SecretService::global());
        let entries: Vec<(crate::acp::api_providers::ApiProviderConfig, String)> = providers
            .list()
            .ok()?
            .into_iter()
            .filter(|view| view.config.enabled && view.has_api_key)
            .filter_map(|view| {
                providers
                    .api_key_of(&view.config.id)
                    .ok()
                    .flatten()
                    .map(|key| (view.config, key))
            })
            .collect();
        if entries.is_empty() {
            return None;
        }
        let overlay = OpenCodeOverlay::create_for_providers(
            &std::env::temp_dir(),
            crate::acp::opencode_overlay::user_config_dir().as_deref(),
            &entries,
            ChannelOptions::default(),
        )
        .map_err(|error| log::warn!("[bots] provider overlay not used: {error}"))
        .ok()?;
        let (variable, directory) = overlay.env();
        config.env.insert(variable, directory);
        log::info!(
            "[bots] OpenCode starts with {} custom provider(s) merged into its config",
            entries.len()
        );
        Some(overlay)
    }
}
