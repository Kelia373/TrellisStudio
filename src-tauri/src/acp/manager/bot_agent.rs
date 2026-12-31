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

use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::{AcpManager, AgentId};
use crate::acp::api_providers::{
    ApiProviders, DEFAULT_AGENT_ID, apply_provider_runtime_env,
};
use crate::acp::config::AgentConfig;
use crate::acp::instruction_overlay::{InstructionEngine, InstructionOverlay};
use crate::acp::opencode_overlay::{self, ChannelOptions, OpenCodeOverlay};
use crate::bots::{EngineKind, SessionPackage};
use crate::secrets::SecretService;

/// Result of resolving a bot's provider-bound live agent: the agent id and
/// whether bot instructions already live in its config (OpenCode overlay) or
/// must still be sent ahead of the first turn (ACP bodies).
pub(crate) struct BotAgentLaunch {
    pub(crate) agent_id: AgentId,
    pub(crate) instructions_in_config: bool,
}

/// The argv a bot's OpenCode process starts with: the ACP subcommand, then
/// the bot's own flags — one entry is one argument, never re-split.
#[must_use]
pub(super) fn bot_agent_args(bot: &SessionPackage) -> Vec<String> {
    let mut args = vec!["acp".to_string()];
    args.extend(bot.extra_args.iter().cloned());
    args
}

/// The real account identity a bot process runs on: the routing-slot account
/// key (`codex:<id>`, `commandcode:<id>`, `provider:<id>`, ...), or `None` for
/// the agent's auto/default account. Two accounts of the same provider must
/// never share a live process or instruction overlay.
#[must_use]
pub(super) fn bot_account_identity(bot: &SessionPackage) -> Option<String> {
    bot.engine_binding
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Append the real account identity to a process reuse key. Kept as a suffix
/// so existing keys for an auto/default-account bot keep their historical
/// shape while any explicit account is isolated.
fn account_key_suffix(account: Option<&str>) -> String {
    match account {
        Some(account) if !account.is_empty() => format!(":account:{account}"),
        _ => String::new(),
    }
}

/// Append `extra` only when the launch args do not already end with it. A
/// derived bot launch config spawned by the renderer already carries the bot's
/// flags; the host overlay paths must preserve them, never duplicate them.
pub(crate) fn ensure_extra_args(args: &mut Vec<String>, extra: &[String]) {
    if extra.is_empty() || args.ends_with(extra) {
        return;
    }
    // A derived config may carry a stale flag set after a bot edit; strip a
    // trailing copy of the new set only when it is already the tail. The base
    // config args stay untouched in every other case.
    args.extend(extra.iter().cloned());
}

/// The process identity of a bot's OpenCode channel. The compiled
/// instructions/skills digest is part of the key, so editing the bot's files
/// makes the next chat start a fresh process instead of reusing a live one
/// that still carries the old instructions. The real account identity is part
/// of the key too: switching the same bot to another account must never reuse
/// the previous account's authenticated process.
#[must_use]
pub(super) fn bot_agent_key(bot: &SessionPackage, disable_mcp: bool) -> String {
    let provider = bot
        .engine_binding
        .provider_id
        .as_deref()
        .unwrap_or("none");
    let account = bot_account_identity(bot);
    format!(
        "bot:{provider}:{}:{}:{}{}",
        bot.fingerprint,
        bot.slug,
        if disable_mcp { "mcp-off" } else { "mcp-on" },
        account_key_suffix(account.as_deref())
    )
}

/// The process identity of a provider-bound non-OpenCode body (Codex / Claude
/// Code / Pi). Provider id + body id in the key keeps a provider's live agent
/// isolated from another key and from the user's default OAuth process; the
/// compiled instructions/skills digest keeps an edited bot from reusing a
/// process started with its old text; the account identity keeps two accounts
/// of the same bot apart.
#[must_use]
pub(super) fn provider_agent_key(
    provider_id: &str,
    agent_id: &str,
    bot: &SessionPackage,
    disable_mcp: bool,
) -> String {
    let account = bot_account_identity(bot);
    format!(
        "provider:{provider_id}:{agent_id}:{}:{}:{}{}",
        bot.slug,
        if disable_mcp { "mcp-off" } else { "mcp-on" },
        bot.fingerprint,
        account_key_suffix(account.as_deref())
    )
}

/// One live provider-bound ACP agent: whose bot it serves, its reuse key, the
/// real account it runs on, and the isolated instruction directory (Pi) it
/// owns for its process lifetime.
pub(super) struct ProviderAgentEntry {
    pub(super) slug: String,
    pub(super) key: String,
    pub(super) account_key: Option<String>,
    pub(super) _overlay: Option<InstructionOverlay>,
}

/// One entry per live provider-bound non-OpenCode bot process, keyed by the
/// agent id the spawn allocated.
pub(super) type ProviderAgents = parking_lot::Mutex<HashMap<AgentId, ProviderAgentEntry>>;

/// True when an agent launch config is an OpenCode ACP process (the ordinary
/// `engineBinding.kind = acp, agent = opencode` bot path, not only the
/// host-managed API provider channel).
#[must_use]
pub(crate) fn is_opencode_agent_config(config: &AgentConfig) -> bool {
    crate::acp::config::is_opencode_identity(&config.command, config.config_id.as_deref())
}

impl AcpManager {
    /// Spawn a bot runtime in the scope of the bot's bound routing-slot
    /// account so an explicit real account (`claude:<id>`, `codex:<id>`,
    /// `antigravity:<id>`, `commandcode:<id>`) is honored at launch.
    async fn spawn_bot_scoped(
        &self,
        config: AgentConfig,
        bot: &SessionPackage,
    ) -> Result<super::SpawnOutcome, String> {
        self.spawn_with_command_id(
            config,
            None,
            super::SpawnScope {
                account_key: bot.engine_binding.account_id.clone(),
                ..super::SpawnScope::default()
            },
        )
        .await
    }

    /// Start or reuse an isolated OpenCode process for an ordinary ACP OpenCode
    /// bot: `OPENCODE_CONFIG_DIR` carries the bot's `AGENTS.md` (SOUL + host
    /// standing rules) and allowed skills, merged over the user's own config so
    /// model, MCP/connectors and project settings are preserved. The host
    /// never pastes the package ahead of the first prompt for this channel.
    pub(crate) async fn ensure_acp_opencode_bot_agent(
        &self,
        bot: &SessionPackage,
        base: AgentConfig,
        background: bool,
    ) -> Result<BotAgentLaunch, String> {
        let account = bot_account_identity(bot);
        let key = format!(
            "bot:acp-opencode:{}:{}:{}:{}{}",
            bot.fingerprint,
            bot.slug,
            base.config_id.as_deref().unwrap_or("opencode"),
            if background { "mcp-off" } else { "mcp-on" },
            account_key_suffix(account.as_deref())
        );
        let candidates: Vec<(AgentId, String, Option<String>)> = self
            .bot_overlays
            .lock()
            .iter()
            .map(|(agent, entry)| {
                (
                    agent.clone(),
                    entry.key.clone(),
                    entry.account_key.clone(),
                )
            })
            .collect();
        if let Some(agent) = reusable_bot_agent(
            &candidates,
            &key,
            account.as_deref(),
            |agent| self.agents.lock().contains_key(agent),
        ) {
            return Ok(BotAgentLaunch {
                agent_id: agent,
                instructions_in_config: true,
            });
        }
        let mcp = if background {
            None
        } else {
            let private = crate::bots::private_mcp::load_for_session(&bot.bot_dir);
            let store = crate::web::store::global();
            let selected = store.as_deref().and_then(|store| {
                selected_servers(store, bot.mcp_mode, &bot.mcp_server_ids)
            });
            let servers = match selected {
                Some(global) => Some(crate::bots::private_mcp::merge_registry_values(
                    global, &private,
                )),
                None if private.is_empty() => None,
                None => Some(crate::bots::private_mcp::merge_registry_values(
                    Vec::new(),
                    &private,
                )),
            };
            servers.map(|servers| {
                opencode_overlay::mcp_config(&servers, &|owner, name| {
                    crate::acp::mcp_probe::vars::lookup(&SecretService::global(), owner, name)
                })
            })
        };
        let options = ChannelOptions {
            disable_mcp: background,
        };
        let overlay = OpenCodeOverlay::create_for_bot_acp(
            &std::env::temp_dir(),
            opencode_overlay::user_config_dir().as_deref(),
            options,
            bot,
            mcp.as_ref(),
        )
        .map_err(|error| error.to_string())?;
        let (variable, directory) = overlay.env();
        let mut config = base;
        let trusted_base = config.base_config_id().map(str::to_string);
        config.trusted_base_config_id = trusted_base;
        config.env.insert(variable, directory);
        config.config_id = Some(key.clone());
        config.name = format!("{} (OpenCode)", bot.name);
        ensure_extra_args(&mut config.args, &bot.extra_args);
        let outcome = self.spawn_bot_scoped(config, bot).await?;
        log::info!(
            "[bots] started isolated OpenCode ACP runtime for bot {}",
            bot.slug
        );
        self.bot_overlays.lock().insert(
            outcome.agent_id.clone(),
            BotEntry {
                slug: bot.slug.clone(),
                key,
                account_key: account,
                _overlay: BotOverlayGuard::OpenCode(overlay),
            },
        );
        Ok(BotAgentLaunch {
            agent_id: outcome.agent_id,
            instructions_in_config: true,
        })
    }

    /// Start or reuse a per-bot isolated process for a config-file engine
    /// (Command Code / Pi / Gemini CLI) reached through an ordinary ACP bot:
    /// the generated directory carries the bot's compiled instructions and the
    /// process env points that engine at it. The guard lives in `bot_overlays`
    /// exactly as long as the process, so editing the bot starts a fresh
    /// process and stopping it removes the temporary directory.
    pub(crate) async fn ensure_acp_instruction_overlay_bot_agent(
        &self,
        bot: &SessionPackage,
        base: AgentConfig,
        engine: InstructionEngine,
        background: bool,
    ) -> Result<BotAgentLaunch, String> {
        let account = bot_account_identity(bot);
        let key = format!(
            "bot:acp-{}:{}:{}:{}{}",
            engine.tag(),
            bot.fingerprint,
            bot.slug,
            if background { "mcp-off" } else { "mcp-on" },
            account_key_suffix(account.as_deref())
        );
        let candidates: Vec<(AgentId, String, Option<String>)> = self
            .bot_overlays
            .lock()
            .iter()
            .map(|(agent, entry)| {
                (
                    agent.clone(),
                    entry.key.clone(),
                    entry.account_key.clone(),
                )
            })
            .collect();
        if let Some(agent) = reusable_bot_agent(
            &candidates,
            &key,
            account.as_deref(),
            |agent| self.agents.lock().contains_key(agent),
        ) {
            return Ok(BotAgentLaunch {
                agent_id: agent,
                instructions_in_config: true,
            });
        }
        let overlay = InstructionOverlay::create(&std::env::temp_dir(), engine, bot)
            .map_err(|error| format!("BOT_INSTRUCTION_OVERLAY_FAILED: {error}"))?;
        let mut config = base;
        let trusted_base = config.base_config_id().map(str::to_string);
        config.trusted_base_config_id = trusted_base;
        overlay.apply_to_env(&mut config.env);
        config.config_id = Some(key.clone());
        config.name = format!("{} ({})", bot.name, engine.tag());
        ensure_extra_args(&mut config.args, &bot.extra_args);
        let outcome = self.spawn_bot_scoped(config, bot).await?;
        log::info!(
            "[bots] started isolated {} ACP runtime for bot {}",
            engine.tag(),
            bot.slug
        );
        self.bot_overlays.lock().insert(
            outcome.agent_id.clone(),
            BotEntry {
                slug: bot.slug.clone(),
                key,
                account_key: account,
                _overlay: BotOverlayGuard::Instruction(overlay),
            },
        );
        Ok(BotAgentLaunch {
            agent_id: outcome.agent_id,
            instructions_in_config: true,
        })
    }

    /// The live agent for this bot, spawning it when there is none.
    ///
    /// The provider's bound body decides the process: `opencode` keeps the
    /// host-managed OpenCode 2.x overlay path; `codex-acp` / `claude-acp` /
    /// `pi-acp` start that ACP body with the provider's protocol env injected.
    ///
    /// Refusals are definite and named: an ACP-bound bot, a bot without a
    /// provider, a host without a store, a provider without a key, a missing
    /// agent launch config, or a host without OpenCode 2.x all say why instead
    /// of starting a channel that cannot work.
    pub(crate) async fn ensure_bot_agent(
        &self,
        bot: &SessionPackage,
        background: bool,
    ) -> Result<BotAgentLaunch, String> {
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
        let store = crate::web::store::global()
            .ok_or_else(|| "BOT_STORE_UNAVAILABLE: this host has no data directory".to_string())?;
        let providers = ApiProviders::new(store.as_ref(), SecretService::global());
        let config = providers.schedulable_config(&provider_id).map_err(|error| {
            match &error {
                crate::acp::api_providers::ApiProviderError::NotFound(id) => {
                    format!("API_PROVIDER_NOT_FOUND: {id}")
                }
                crate::acp::api_providers::ApiProviderError::Disabled(id) => {
                    format!("API_PROVIDER_DISABLED: {id}")
                }
                crate::acp::api_providers::ApiProviderError::KeyMissing(id) => {
                    format!("API_PROVIDER_KEY_MISSING: {id}")
                }
                other => other.to_string(),
            }
        })?;
        let api_key = providers
            .api_key_of(&provider_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("API_PROVIDER_KEY_MISSING: {provider_id}"))?;
        let effective_agent = config.effective_agent_id().to_string();

        if effective_agent != DEFAULT_AGENT_ID {
            return self
                .ensure_provider_body_agent(bot, background, &provider_id, &effective_agent, &config, &api_key)
                .await;
        }

        let key = bot_agent_key(bot, background);
        let account = bot_account_identity(bot);
        // A spawn gets its own random agent id, so the reuse key cannot be the
        // id: find the live process that was started for this key instead.
        let candidates: Vec<(AgentId, String, Option<String>)> = self
            .bot_overlays
            .lock()
            .iter()
            .map(|(agent, entry)| {
                (
                    agent.clone(),
                    entry.key.clone(),
                    entry.account_key.clone(),
                )
            })
            .collect();
        if let Some(agent) = reusable_bot_agent(
            &candidates,
            &key,
            account.as_deref(),
            |agent| self.agents.lock().contains_key(agent),
        ) {
            return Ok(BotAgentLaunch {
                agent_id: agent,
                instructions_in_config: true,
            });
        }

        let binary = crate::acp::opencode_version::probe_external_opencode_v2().ok_or_else(|| {
            "OPENCODE_2_REQUIRED: install OpenCode 2.0 or newer to run this bot".to_string()
        })?;

        // A background task runs with no MCP server of its own; a chat on an
        // isolated list gets exactly the bot's selection (an empty selection
        // writes an explicit empty mcp map: zero external servers). The bot's
        // private `.trellis/bot-tools.json` entries are merged over the
        // selected globals, private winning same-name clashes; with an
        // inherited posture and no private servers the mcp key stays absent so
        // OpenCode keeps its own list.
        let mcp = if background {
            None
        } else {
            let private = crate::bots::private_mcp::load_for_session(&bot.bot_dir);
            let selected =
                selected_servers(store.as_ref(), bot.mcp_mode, &bot.mcp_server_ids);
            let servers = match selected {
                Some(global) => Some(
                    crate::bots::private_mcp::merge_registry_values(global, &private),
                ),
                None if private.is_empty() => None,
                None => Some(crate::bots::private_mcp::merge_registry_values(
                    Vec::new(),
                    &private,
                )),
            };
            servers.map(|servers| {
                opencode_overlay::mcp_config(&servers, &|owner, name| {
                    // The same resolution the probe uses: the vault under the
                    // server id (or its name), then `mcp:global`, then the host
                    // environment.
                    crate::acp::mcp_probe::vars::lookup(&SecretService::global(), owner, name)
                })
            })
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
            trusted_base_config_id: None,
            config_id: Some(key.clone()),
            name: format!("{} (OpenCode)", bot.name),
            command: binary.display().to_string(),
            args: bot_agent_args(bot),
            env,
            allow_terminal: false,
        };
        let outcome = self.spawn_bot_scoped(agent, bot).await?;
        log::info!(
            "[bots] started OpenCode for bot {} on provider {provider_id}",
            bot.slug
        );
        self.bot_overlays.lock().insert(
            outcome.agent_id.clone(),
            BotEntry {
                slug: bot.slug.clone(),
                key,
                account_key: account,
                _overlay: BotOverlayGuard::OpenCode(overlay),
            },
        );
        Ok(BotAgentLaunch {
            agent_id: outcome.agent_id,
            instructions_in_config: true,
        })
    }

    /// Start or reuse a provider-bound Codex / Claude Code / Pi process.
    /// `provider_runtime_env` (via `apply_provider_runtime_env`) injects the
    /// protocol env into the child launch and scopes its config id; the reuse
    /// key includes the provider id so it never shares a live agent with a
    /// different provider or the user's default OAuth process.
    async fn ensure_provider_body_agent(
        &self,
        bot: &SessionPackage,
        background: bool,
        provider_id: &str,
        effective_agent: &str,
        config: &crate::acp::api_providers::ApiProviderConfig,
        api_key: &str,
    ) -> Result<BotAgentLaunch, String> {
        let key = provider_agent_key(provider_id, effective_agent, bot, background);
        let account = bot_account_identity(bot);
        let known_engine = InstructionEngine::from_agent_id(effective_agent);
        let candidates: Vec<(AgentId, String, Option<String>)> = self
            .provider_agents
            .lock()
            .iter()
            .map(|(agent, entry)| {
                (
                    agent.clone(),
                    entry.key.clone(),
                    entry.account_key.clone(),
                )
            })
            .collect();
        if let Some(agent) = reusable_bot_agent(
            &candidates,
            &key,
            account.as_deref(),
            |agent| self.agents.lock().contains_key(agent),
        ) {
            return Ok(BotAgentLaunch {
                agent_id: agent,
                instructions_in_config: known_engine.is_some(),
            });
        }

        let engine = crate::acp::orchestrator::installed().ok_or_else(|| {
            "AGENT_REGISTRY_UNAVAILABLE: the host agent registry is not ready".to_string()
        })?;
        let catalog_id = format!("acp-registry:{effective_agent}");
        let mut launch = engine
            .launch_config(&catalog_id)
            .or_else(|| engine.launch_config(effective_agent))
            .ok_or_else(|| {
                format!(
                    "AGENT_NOT_CONFIGURED: {effective_agent} is not installed or configured on this host"
                )
            })?;
        apply_provider_runtime_env(config, api_key, &mut launch)
            .map_err(|error| format!("API_PROVIDER_RUNTIME_INVALID: {error}"))?;
        ensure_extra_args(&mut launch.args, &bot.extra_args);
        let overlay_engine = known_engine.or_else(|| {
            super::AgentRuntimeProfile::resolve(&launch).instruction_engine()
        });
        let overlay = match overlay_engine {
            Some(engine) => {
                let overlay = InstructionOverlay::create(&std::env::temp_dir(), engine, bot)
                    .map_err(|error| format!("BOT_INSTRUCTION_OVERLAY_FAILED: {error}"))?;
                overlay.apply_to_env(&mut launch.env);
                Some(overlay)
            }
            None => None,
        };
        let outcome = self.spawn_bot_scoped(launch, bot).await?;
        log::info!(
            "[bots] started {effective_agent} for bot {} on provider {provider_id}",
            bot.slug
        );
        self.provider_agents.lock().insert(
            outcome.agent_id.clone(),
            ProviderAgentEntry {
                slug: bot.slug.clone(),
                key,
                account_key: account,
                _overlay: overlay,
            },
        );
        Ok(BotAgentLaunch {
            agent_id: outcome.agent_id,
            instructions_in_config: overlay_engine.is_some(),
        })
    }

    /// Drop the overlay of an agent that is going away: the guard removes its
    /// directory, links included, and the user's own files stay untouched.
    pub(super) fn forget_bot_overlay(&self, agent_id: &AgentId) {
        self.bot_overlays.lock().remove(agent_id);
    }

    /// Drop the provider-bound bookkeeping of an agent that is going away.
    pub(super) fn forget_provider_agent(&self, agent_id: &AgentId) {
        self.provider_agents.lock().remove(agent_id);
    }

    /// Stop every live runtime owned by `slug` (OpenCode overlays and
    /// provider-bound ACP bodies), so the next chat starts from the updated
    /// manifest. Idempotent.
    pub async fn stop_bot_runtime(&self, slug: &str) {
        let agents: Vec<AgentId> = {
            let overlays = self.bot_overlays.lock();
            let provider_agents = self.provider_agents.lock();
            overlays
                .iter()
                .filter(|(_, entry)| entry.slug == slug)
                .map(|(agent, _)| agent.clone())
                .chain(
                    provider_agents
                        .iter()
                        .filter(|(_, entry)| entry.slug == slug)
                        .map(|(agent, _)| agent.clone()),
                )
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
        self.provider_agents.lock().retain(|_, entry| entry.slug != slug);
        if count > 0 {
            log::info!("[bots] stopped {count} old runtime(s) for {slug}");
        }
    }

    /// Stop every live agent owned by the bot being deleted: its OpenCode
    /// overlays, plus every other live ACP agent (Codex, Claude Code,
    /// Antigravity, ...) whose launch recipe/session cwd lies inside `bot_dir`
    /// or whose owned session is bound to `slug`. On Windows an agent holding
    /// the bot folder as its cwd keeps a directory handle open, which makes
    /// `remove_dir_all` fail with `os error 32`; killing the process tree
    /// before deleting releases it. Idempotent.
    pub async fn stop_all_bot_agents(&self, slug: &str, bot_dir: &Path) {
        let slug = slug.trim();
        let mut targets: HashSet<AgentId> = HashSet::new();
        {
            let overlays = self.bot_overlays.lock();
            for (agent, entry) in overlays.iter() {
                if entry.slug == slug {
                    targets.insert(agent.clone());
                }
            }
            let provider_agents = self.provider_agents.lock();
            for (agent, entry) in provider_agents.iter() {
                if entry.slug == slug {
                    targets.insert(agent.clone());
                }
            }
        }
        {
            let recipes = self.recipes.lock();
            for recipe in recipes.values() {
                if path_within_bot_dir(Path::new(&recipe.cwd), bot_dir) {
                    targets.insert(recipe.agent_id.clone());
                }
            }
        }
        for agent_id in self.list_agents() {
            if targets.contains(&agent_id) {
                continue;
            }
            let mut belongs = false;
            if let Ok(roots) = self.agent_session_roots(&agent_id).await {
                belongs = roots.iter().any(|(session_id, root)| {
                    path_within_bot_dir(root, bot_dir)
                        || self.session_belongs_to_bot(session_id, slug, bot_dir)
                });
            }
            if !belongs {
                if let Ok(session_ids) = self.agent_session_ids(&agent_id).await {
                    belongs = session_ids
                        .iter()
                        .any(|session_id| self.session_belongs_to_bot(session_id, slug, bot_dir));
                }
            }
            if !belongs {
                let config_id = self
                    .agents
                    .lock()
                    .get(&agent_id)
                    .and_then(|entry| entry.config_id.clone());
                belongs = config_id
                    .as_deref()
                    .is_some_and(|id| bot_runtime_matches_slug(id, slug));
            }
            if belongs {
                targets.insert(agent_id);
            }
        }
        let count = targets.len();
        for agent in targets {
            if let Err(error) = self.kill(&agent).await {
                log::warn!(
                    "[bots] could not stop the live agent for {slug} (agent {}): {error}",
                    agent.0
                );
            }
        }
        self.bot_overlays.lock().retain(|_, entry| entry.slug != slug);
        self.provider_agents.lock().retain(|_, entry| entry.slug != slug);
        if count > 0 {
            log::info!("[bots] stopped {count} live agent(s) for bot {slug}");
        }
    }

    fn session_belongs_to_bot(&self, session_id: &str, slug: &str, bot_dir: &Path) -> bool {
        let Some(persistence) = &self.persistence else {
            return false;
        };
        let Ok(metadata) = persistence.metadata(session_id) else {
            return false;
        };
        metadata.bot_slug.as_deref() == Some(slug)
            || path_within_bot_dir(Path::new(&metadata.cwd), bot_dir)
    }
}

/// True when `candidate` is `root` itself or a path beneath it. Existing
/// paths are canonicalized so Windows verbatim prefixes and relative segments
/// compare cleanly; the comparison is case-insensitive on Windows.
fn path_within_bot_dir(candidate: &Path, root: &Path) -> bool {
    if candidate.as_os_str().is_empty() || root.as_os_str().is_empty() {
        return false;
    }
    let normalize = |path: &Path| -> String {
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let text = crate::path_validation::strip_verbatim_path(resolved)
            .to_string_lossy()
            .into_owned();
        if cfg!(windows) {
            text.to_lowercase()
        } else {
            text
        }
    };
    let candidate = normalize(candidate);
    let root = normalize(root);
    if candidate == root {
        return true;
    }
    let prefix = if root.ends_with(std::path::MAIN_SEPARATOR) {
        root
    } else {
        format!("{root}{}", std::path::MAIN_SEPARATOR)
    };
    candidate.starts_with(&prefix)
}

/// The OpenCode bot runtime's config id is
/// `bot:<provider>:<digest>:<slug>:mcp-on|off[:account:<account>]`.
fn bot_runtime_matches_slug(config_id: &str, slug: &str) -> bool {
    let Some(rest) = config_id.strip_prefix("bot:") else {
        return false;
    };
    let mut parts = rest.split(':');
    let mut previous: Option<&str> = None;
    for part in &mut parts {
        if matches!(part, "mcp-on" | "mcp-off") {
            return previous == Some(slug);
        }
        previous = Some(part);
    }
    false
}

/// The overlay guard a live bot process owns; dropped with its map entry so
/// the temporary directory is removed when the process ends. The inner
/// handles are held only for their `Drop` cleanup.
#[allow(dead_code)]
pub(super) enum BotOverlayGuard {
    OpenCode(OpenCodeOverlay),
    Instruction(InstructionOverlay),
}

/// One live bot process: the slug it belongs to, the reuse key it was started
/// for, the real account identity it was started on, and the overlay whose
/// guard owns its temporary config directory.
pub(super) struct BotEntry {
    pub(super) slug: String,
    pub(super) key: String,
    pub(super) account_key: Option<String>,
    /// Held, never read: its Drop removes the generated directory when the
    /// process goes away.
    pub(super) _overlay: BotOverlayGuard,
}

/// The host's stored MCP entries selected through the bot's posture. `inherit`
/// returns `None`; `isolated` returns `Some(selected)`, where an empty selection
/// is an explicit zero-server list. An unknown id is skipped.
pub(super) fn selected_servers(
    store: &crate::web::store::WebStore,
    mode: crate::bots::McpMode,
    ids: &[String],
) -> Option<Vec<serde_json::Value>> {
    let value = store.peek(crate::web::mcp_registry::STORE_KEY).ok().flatten()?;
    let entries = value.get("data")?.as_array()?;
    crate::bots::mcp::select_stored_entries(mode, ids, entries)
        .map(|selected| selected.into_iter().cloned().collect())
}

/// The live agent started for `key`, if any: the entry must carry the key and
/// its agent must still be registered.
#[cfg(test)]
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

/// Strict bot-process reuse: the reuse key AND the actual account identity
/// must both match, and the process must still be live. A key collision or an
/// entry recorded without the account can never hand the call to another
/// account's authenticated process.
pub(super) fn reusable_bot_agent(
    entries: &[(AgentId, String, Option<String>)],
    key: &str,
    account_key: Option<&str>,
    is_live: impl Fn(&AgentId) -> bool,
) -> Option<AgentId> {
    entries
        .iter()
        .find(|(agent, candidate_key, candidate_account)| {
            candidate_key == key
                && candidate_account.as_deref() == account_key
                && is_live(agent)
        })
        .map(|(agent, _, _)| agent.clone())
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
        if !crate::acp::config::is_opencode_identity(
            &config.command,
            config.config_id.as_deref(),
        ) {
            return None;
        }
        let store = crate::web::store::global()?;
        let providers = ApiProviders::new(store.as_ref(), SecretService::global());
        let entries: Vec<(crate::acp::api_providers::ApiProviderConfig, String)> = providers
            .list()
            .ok()?
            .into_iter()
            .filter(|view| view.is_schedulable())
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
