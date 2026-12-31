//! Kept in memory only: the config carries the project env and the MCP list
//! can carry headers, so neither is written to disk.

use agent_client_protocol::schema::v1::McpServer;

use super::AcpManager;
use crate::acp::antigravity_agent::AntigravityLaunchAuth;
use crate::acp::claude_agent::ClaudeLaunchAuth;
use crate::acp::codex_agent::CodexLaunchAuth;
use crate::acp::config::{AgentConfig, AgentId, SessionId};

/// The spawn inputs of one agent, before the host added credentials.
#[derive(Debug, Clone)]
pub struct AgentLaunch {
    /// The actual launch config the process was spawned with (including a
    /// derived bot config id and its `extraArgs`).
    pub config: AgentConfig,
    /// The configured base config id: `config.config_id` with a `::bot:<slug>`
    /// derivation suffix stripped. `None` when the launch carried no id.
    pub base_config_id: Option<String>,
    /// The derived config id (`<base>::bot:<slug>`) when the renderer spawned a
    /// bot-derived config, else `None`.
    pub derived_config_id: Option<String>,
    /// The real routing-slot account identity this process was spawned for
    /// (`codex:<id>`, `commandcode:<id>`, `provider:<id>`, ...), if explicit.
    pub account_key: Option<String>,
    pub project_id: Option<String>,
    pub claude: ClaudeLaunchAuth,
    pub codex: CodexLaunchAuth,
    pub antigravity: AntigravityLaunchAuth,
}

impl AgentLaunch {
    /// Build a launch record, deriving the base/derived config relationship
    /// from the actual launch config id and recording the real account scope.
    #[must_use]
    pub(crate) fn recorded(
        config: AgentConfig,
        project_id: Option<String>,
        account_key: Option<String>,
        claude: ClaudeLaunchAuth,
        codex: CodexLaunchAuth,
        antigravity: AntigravityLaunchAuth,
    ) -> Self {
        let (base_config_id, derived_config_id) = match config.config_id.as_deref() {
            Some(id) => match id.split_once("::bot:") {
                Some((base, slug)) if !base.is_empty() && !slug.is_empty() => {
                    (Some(base.to_string()), Some(id.to_string()))
                }
                _ => (Some(id.to_string()), None),
            },
            None => (None, None),
        };
        let account_key = account_key
            .map(|key| key.trim().to_string())
            .filter(|key| !key.is_empty());
        Self {
            config,
            base_config_id,
            derived_config_id,
            account_key,
            project_id,
            claude,
            codex,
            antigravity,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LaunchRecipe {
    /// The agent the chat was last opened on.
    pub agent_id: AgentId,
    pub launch: AgentLaunch,
    pub cwd: String,
    /// The client's last MCP list (without the host plan server). A reopen
    /// without one keeps the list from before; `None` when no open sent one.
    pub mcp_servers: Option<Vec<McpServer>>,
    pub additional_directories: Vec<String>,
}

impl AcpManager {
    pub(super) fn record_agent_launch(&self, agent_id: &AgentId, launch: AgentLaunch) {
        let agents = self.agents.lock();
        let mut launches = self.launches.lock();
        launches.retain(|id, _| agents.contains_key(id));
        if agents.contains_key(agent_id) {
            launches.insert(agent_id.clone(), launch);
        }
    }

    pub(super) fn record_launch_recipe(
        &self,
        agent_id: &AgentId,
        session_id: &str,
        cwd: String,
        mcp_servers: Option<Vec<McpServer>>,
        additional_directories: Vec<String>,
    ) {
        self.remember_session_agent(session_id, agent_id);
        let Some(launch) = self.agent_launch(agent_id) else {
            return;
        };
        let mut recipes = self.recipes.lock();
        let session_id = SessionId(session_id.to_string());
        let mcp_servers = mcp_servers.or_else(|| {
            recipes
                .get(&session_id)
                .and_then(|recipe| recipe.mcp_servers.clone())
        });
        recipes.insert(
            session_id,
            LaunchRecipe {
                agent_id: agent_id.clone(),
                launch,
                cwd,
                mcp_servers,
                additional_directories,
            },
        );
    }

    /// The chat was closed on `agent_id` (`None`: deleted), so the host must
    /// not reopen it. A close on an agent the chat already left (a client
    /// closing the old agent's copy after reopening it elsewhere) changes
    /// nothing.
    pub(super) fn forget_launch_recipe(&self, session_id: &str, agent_id: Option<&AgentId>) {
        let session_id = SessionId(session_id.to_string());
        {
            let mut recipes = self.recipes.lock();
            let current = recipes.get(&session_id).map(|recipe| &recipe.agent_id);
            if agent_id.is_some() && current.is_some() && current != agent_id {
                return;
            }
            recipes.remove(&session_id);
        }
        if let Some(limit) = self.claude_limit.get() {
            limit.chat_closed(session_id.clone(), agent_id.is_none());
        }
        if let Some(limit) = self.codex_limit.get() {
            limit.chat_closed(session_id.clone(), agent_id.is_none());
        }
        if let Some(limit) = self.antigravity_limit.get() {
            limit.chat_closed(session_id, agent_id.is_none());
        }
    }

    /// Forget the recipes of the chats whose agent is no longer live, except
    /// chats either limit supervisor is holding (`keep_launch_recipe`) until a
    /// reset. Closing a tab does not close its chat, so without this every
    /// chat ever opened would keep its recipe, MCP headers included. A limit
    /// only arrives from a live agent, which recorded the recipe when it
    /// opened the chat.
    pub fn forget_recipes_without_agent(&self) {
        let agents = self.agents.lock();
        // Held for the whole prune, so a hold registered now is visible.
        let held = self.kept_recipes.lock();
        let mut recipes = self.recipes.lock();
        let before = recipes.len();
        recipes.retain(|session_id, recipe| {
            agents.contains_key(&recipe.agent_id) || held.contains(&session_id.0)
        });
        let forgotten = before - recipes.len();
        if forgotten > 0 {
            log::info!(
                "[acp] forgot the launch recipes of {forgotten} chat(s) whose agent stopped"
            );
        }
    }

    #[must_use]
    pub fn launch_recipe(&self, session_id: &SessionId) -> Option<LaunchRecipe> {
        self.recipes.lock().get(session_id).cloned()
    }

    /// Record a host-authored event in the session's log and deliver it to
    /// every sink. A session whose log takes no record now (no durable
    /// writer) still gets it live.
    pub fn record_session_event<P: serde::Serialize>(
        &self,
        session_id: &str,
        type_: &'static str,
        payload: &P,
    ) {
        use crate::web::sink::{record_host_event, HostRecordFanout};
        if let Err(error) = record_host_event(
            &self.sinks,
            session_id,
            type_,
            payload,
            HostRecordFanout::AllSinks,
        ) {
            log::warn!(
                "[acp] {type_} for session {} not recorded ({error}); delivered live only",
                crate::logging::redact_session_id(session_id)
            );
            crate::acp::events::fan_out(&self.sinks, Some(session_id), type_, payload);
        }
    }

    /// The launch of a live agent; `None` once it stopped or when the host
    /// spawned it for itself.
    #[must_use]
    pub fn agent_launch(&self, agent_id: &AgentId) -> Option<AgentLaunch> {
        let agents = self.agents.lock();
        if !agents.contains_key(agent_id) {
            return None;
        }
        self.launches.lock().get(agent_id).cloned()
    }

    /// Resolve the live agent for a routed session from the actual launch
    /// record of the process the client named, never by comparing a base
    /// config id with a process UUID.
    ///
    /// The client's `process_agent_id` is reused only when its recorded launch
    /// matches the route target's base config id, the real account identity,
    /// and the derived-config relationship (including the bot's `extra_args`).
    /// Otherwise the target is spawned from the launch/registry config while
    /// preserving derived args, and the replaced process is reclaimed when it
    /// is unused.
    pub async fn resolve_route_agent(
        &self,
        process_agent_id: &AgentId,
        target_config_id: &str,
        account_key: Option<&str>,
        project_id: Option<&str>,
        bot_slug: Option<&str>,
        extra_args: &[String],
    ) -> Result<AgentId, String> {
        let target = target_config_id.trim();
        if target.is_empty() {
            return Ok(process_agent_id.clone());
        }
        let launch = self.agent_launch(process_agent_id);
        if launch
            .as_ref()
            .is_some_and(|launch| route_launch_matches(launch, target, account_key, extra_args))
        {
            return Ok(process_agent_id.clone());
        }
        let launch_same_base = launch.as_ref().is_some_and(|launch| {
            launch
                .base_config_id
                .as_deref()
                .or(launch.config.config_id.as_deref())
                == Some(target)
        });
        let Some(mut config) = lookup_route_launch_config(target).or_else(|| {
            launch_same_base
                .then(|| launch.as_ref().map(|launch| launch.config.clone()))
                .flatten()
        }) else {
            return Err(format!("agent {target} is not configured"));
        };
        if extra_args.is_empty() {
            if let Some(existing) = config.config_id.as_deref() {
                if let Some((base, _)) = existing.split_once("::bot:") {
                    config.config_id = Some(base.to_string());
                }
            }
        } else {
            crate::acp::manager::bot_agent::ensure_extra_args(&mut config.args, extra_args);
            let base_id = config
                .config_id
                .as_deref()
                .and_then(|id| id.split_once("::bot:").map(|(base, _)| base.to_string()))
                .or_else(|| config.config_id.clone())
                .unwrap_or_else(|| target.to_string());
            if let Some(slug) = bot_slug.map(str::trim).filter(|slug| !slug.is_empty()) {
                config.config_id = Some(format!("{base_id}::bot:{slug}"));
            }
        }
        let outcome = self
            .spawn_with_command_id(
                config,
                None,
                crate::acp::manager::SpawnScope {
                    project_id: project_id.map(str::to_string),
                    account_key: normalize_account_key(account_key).map(str::to_string),
                    ..crate::acp::manager::SpawnScope::default()
                },
            )
            .await?;
        if launch.is_some() && &outcome.agent_id != process_agent_id {
            self.reclaim_agent_if_sessionless(
                process_agent_id,
                "route launch replaced an unused stale process",
            )
            .await;
        }
        Ok(outcome.agent_id)
    }
}

fn normalize_account_key(key: Option<&str>) -> Option<&str> {
    key.map(str::trim).filter(|key| !key.is_empty())
}

fn route_launch_matches(
    launch: &AgentLaunch,
    target_config_id: &str,
    account_key: Option<&str>,
    extra_args: &[String],
) -> bool {
    let base = launch
        .base_config_id
        .as_deref()
        .or(launch.config.config_id.as_deref());
    if base != Some(target_config_id) {
        return false;
    }
    if normalize_account_key(launch.account_key.as_deref()) != normalize_account_key(account_key) {
        return false;
    }
    let expected_derived = !extra_args.is_empty();
    if launch.derived_config_id.is_some() != expected_derived {
        return false;
    }
    if expected_derived && !launch.config.args.ends_with(extra_args) {
        return false;
    }
    true
}

fn lookup_route_launch_config(target_config_id: &str) -> Option<AgentConfig> {
    #[cfg(any(test, feature = "test-harness"))]
    if let Some(config) = crate::test_harness::lookup_harness_launch_config(target_config_id) {
        return Some(config);
    }
    crate::acp::orchestrator::installed()
        .and_then(|engine| engine.launch_config(target_config_id))
}

#[cfg(test)]
#[path = "launch_tests.rs"]
mod tests;

#[cfg(test)]
impl AcpManager {
    /// Fixture: the live test agent `agent_id` was launched with `launch` and
    /// holds the chat `session_id`.
    pub(crate) fn record_launch_for_test(
        &self,
        agent_id: &AgentId,
        session_id: &str,
        launch: AgentLaunch,
    ) {
        self.record_agent_launch(agent_id, launch);
        self.record_launch_recipe(agent_id, session_id, "/work".to_string(), None, Vec::new());
    }
}
