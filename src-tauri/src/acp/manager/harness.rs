//! Programmable in-process ACP agent used by the headless test harness
//! (Item 226A).
//!
//! This is the *only* fake in the harness: it stands in for the external ACP
//! subprocess (the untouchable boundary). Sessions, prompts and lifecycle
//! commands all still flow through the real [`AcpManager`] command channel,
//! `SessionPersistence`, `SessionBindings`, routing stores and SQLite schema.
//!
//! Compiled only under `cfg(test)` or the opt-in `test-harness` feature, so it
//! never ships in a production binary.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    AgentCapabilities, ContentBlock, McpServer, SessionConfigOptionCategory,
    SessionConfigSelectOption, StopReason,
};
use parking_lot::Mutex;

use super::test_driver::{FakeDriver, FakeTurn};
use super::*;
use crate::acp::events;
use crate::acp::session_persistence::SessionRegistration;

/// `config_id` prefix that identifies a harness fake agent spawn config.
pub const HARNESS_CONFIG_PREFIX: &str = "harness-agent:";

/// Env marker carried by a harness template launch config: a spawn of any
/// host-derived config that preserves the base env (instruction overlays,
/// bot processes) creates a fresh fake process from the registered factory.
pub const HARNESS_TEMPLATE_ENV: &str = "TRELLIS_TEST_HARNESS_TEMPLATE";

static SPAWN_FAILURES: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Explicit full config id -> fixed fake process id. Used by tests that keep
/// the process UUID, base config id and derived config id distinct.
static PROCESS_BY_CONFIG: LazyLock<Mutex<HashMap<String, AgentId>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Registered spawn factories: a spawn carrying this token (direct config id
/// or `HARNESS_TEMPLATE_ENV`) mints a fresh process UUID from the script.
static FACTORY_SCRIPTS: LazyLock<Mutex<HashMap<String, HarnessAgentScript>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Number of successful factory spawns per token/config id.
static SPAWN_COUNTS: LazyLock<Mutex<HashMap<String, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Handles of processes minted by a factory token, oldest first.
static FACTORY_SPAWNS: LazyLock<Mutex<HashMap<String, Vec<HarnessAgent>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Scripted outcome of one accepted prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HarnessTurn {
    /// Normal end of turn (`EndTurn`).
    Complete,
    /// Agent RPC failure with this message (e.g. a 429/quota error).
    Fail(String),
    /// Turn idle/hard deadline elapsed (host `timeout` terminator).
    Timeout,
    /// Connection closed mid-turn.
    Crash,
}

impl HarnessTurn {
    /// A quota-exhausted (HTTP 429) turn failure.
    #[must_use]
    pub fn quota_exhausted(message: &str) -> Self {
        Self::Fail(format!("429 Too Many Requests: {message}"))
    }
}

/// Scripted outcome of one `session/new`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HarnessNewSession {
    /// Create a session; `Some(id)` pins the id, `None` mints one.
    Ok(Option<String>),
    /// Fail `session/new` with this message.
    Fail(String),
}

/// Model / reasoning-effort catalog advertised by the fake ACP agent for each
/// session it creates. `None` keeps the historical no-catalog fake (existing
/// model-agnostic dispatch tests keep working untouched).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessModelConfig {
    pub current_model: String,
    pub models: Vec<String>,
    pub current_thinking: Option<String>,
    pub thinking_levels: Vec<String>,
}

/// Programmable script for one fake ACP agent process.
#[derive(Debug, Clone)]
pub struct HarnessAgentScript {
    turns: Vec<HarnessTurn>,
    new_sessions: VecDeque<HarnessNewSession>,
    initial_sessions: Vec<String>,
    initial_ephemeral: Vec<String>,
    emit_chunks: bool,
    model_config: Option<HarnessModelConfig>,
    rejected_models: Vec<String>,
    rejected_thinking: Vec<String>,
    /// Simulates an agent whose thinking-level update resets the model to a
    /// default (used by the Item #246 joint-verification regression).
    thinking_resets_model: Option<String>,
}

impl Default for HarnessAgentScript {
    fn default() -> Self {
        Self {
            turns: Vec::new(),
            new_sessions: VecDeque::new(),
            initial_sessions: Vec::new(),
            initial_ephemeral: Vec::new(),
            emit_chunks: true,
            model_config: None,
            rejected_models: Vec::new(),
            rejected_thinking: Vec::new(),
            thinking_resets_model: None,
        }
    }
}

impl HarnessAgentScript {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Append one scripted prompt turn (successive prompts consume in order).
    #[must_use]
    pub fn turn(mut self, turn: HarnessTurn) -> Self {
        self.turns.push(turn);
        self
    }

    /// Replace the prompt-turn script.
    #[must_use]
    pub fn turns(mut self, turns: Vec<HarnessTurn>) -> Self {
        self.turns = turns;
        self
    }

    /// Script the next `session/new` to succeed with a host-minted id.
    #[must_use]
    pub fn new_session_ok(mut self) -> Self {
        self.new_sessions.push_back(HarnessNewSession::Ok(None));
        self
    }

    /// Script the next `session/new` to succeed with a pinned id.
    #[must_use]
    pub fn new_session_with_id(mut self, id: impl Into<String>) -> Self {
        self.new_sessions
            .push_back(HarnessNewSession::Ok(Some(id.into())));
        self
    }

    /// Script the next `session/new` to fail with `message`.
    #[must_use]
    pub fn new_session_fail(mut self, message: impl Into<String>) -> Self {
        self.new_sessions
            .push_back(HarnessNewSession::Fail(message.into()));
        self
    }

    /// Pre-existing sessions owned by this process at spawn time.
    #[must_use]
    pub fn initial_sessions(mut self, sessions: &[&str]) -> Self {
        self.initial_sessions = sessions.iter().map(|id| (*id).to_string()).collect();
        self
    }

    /// Pre-existing sessions that are unpromoted ephemeral.
    #[must_use]
    pub fn initial_ephemeral(mut self, sessions: &[&str]) -> Self {
        self.initial_ephemeral = sessions.iter().map(|id| (*id).to_string()).collect();
        self
    }

    /// Whether a normal turn streams a `message_chunk` event.
    #[must_use]
    pub fn emit_chunks(mut self, emit: bool) -> Self {
        self.emit_chunks = emit;
        self
    }

    /// Make every session this fake creates advertise a Model selector (and
    /// optionally a thought-level selector) with the given defaults/options.
    #[must_use]
    pub fn model_config(
        mut self,
        current_model: &str,
        models: &[&str],
        current_thinking: Option<&str>,
        thinking_levels: &[&str],
    ) -> Self {
        self.model_config = Some(HarnessModelConfig {
            current_model: current_model.to_string(),
            models: models.iter().map(|model| (*model).to_string()).collect(),
            current_thinking: current_thinking.map(str::to_string),
            thinking_levels: thinking_levels
                .iter()
                .map(|level| (*level).to_string())
                .collect(),
        });
        self
    }

    /// Make the fake reject a model target (agent refusal / unavailable).
    #[must_use]
    pub fn reject_model(mut self, model: &str) -> Self {
        self.rejected_models.push(model.to_string());
        self
    }

    /// Make the fake reject a reasoning-effort target.
    #[must_use]
    pub fn reject_thinking(mut self, level: &str) -> Self {
        self.rejected_thinking.push(level.to_string());
        self
    }

    /// Make a thinking-level update reset the advertised model to `model`.
    #[must_use]
    pub fn thinking_resets_model_to(mut self, model: &str) -> Self {
        self.thinking_resets_model = Some(model.to_string());
        self
    }
}

/// The session model/effort state captured when a prompt reaches the fake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessPromptState {
    pub session_id: String,
    pub model: Option<String>,
    pub thinking_level: Option<String>,
}

#[derive(Debug, Clone)]
struct HarnessSessionModels {
    current_model: String,
    models: Vec<String>,
    current_thinking: Option<String>,
    thinking_levels: Vec<String>,
}

fn resolve_fake_model(available: &[String], wanted: &str) -> Option<String> {
    if let Some(exact) = available.iter().find(|model| model.as_str() == wanted) {
        return Some(exact.clone());
    }
    if wanted.contains('/') {
        let bare: Vec<&String> = available
            .iter()
            .filter(|model| !model.contains('/') && wanted.ends_with(&format!("/{model}")))
            .collect();
        if bare.len() == 1 {
            return Some(bare[0].clone());
        }
    } else {
        let prefixed: Vec<&String> = available
            .iter()
            .filter(|model| model.contains('/') && model.ends_with(&format!("/{wanted}")))
            .collect();
        if prefixed.len() == 1 {
            return Some(prefixed[0].clone());
        }
    }
    None
}

fn harness_session_options(
    state: &HarnessSessionModels,
) -> (Vec<SessionConfigOption>, Option<SessionModelState>) {
    let model_option = SessionConfigOption::select(
        "model",
        "Model",
        state.current_model.clone(),
        state
            .models
            .iter()
            .map(|model| SessionConfigSelectOption::new(model.clone(), model.clone()))
            .collect::<Vec<_>>(),
    )
    .category(SessionConfigOptionCategory::Model);
    let mut options = vec![model_option];
    if !state.thinking_levels.is_empty() {
        let current = state
            .current_thinking
            .clone()
            .unwrap_or_else(|| state.thinking_levels[0].clone());
        options.push(
            SessionConfigOption::select(
                "thought_level",
                "Thinking",
                current,
                state
                    .thinking_levels
                    .iter()
                    .map(|level| SessionConfigSelectOption::new(level.clone(), level.clone()))
                    .collect::<Vec<_>>(),
            )
            .category(SessionConfigOptionCategory::ThoughtLevel),
        );
    }
    let models = events::models_from_config_options(Some(options.as_slice()));
    (options, models)
}

/// One MCP server the host attached to a fake `session/new`, reduced to the
/// fields tests inspect: the server name and its stdio environment pairs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessSessionMcpServer {
    pub name: String,
    pub env: Vec<(String, String)>,
}

/// One fake `session/new`'s MCP server list, keyed by the created session id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessSessionMcp {
    pub session_id: String,
    pub servers: Vec<HarnessSessionMcpServer>,
}

fn captured_mcp_servers(mcp_servers: &[McpServer]) -> Vec<HarnessSessionMcpServer> {
    mcp_servers
        .iter()
        .map(|server| match server {
            McpServer::Stdio(stdio) => HarnessSessionMcpServer {
                name: stdio.name.clone(),
                env: stdio
                    .env
                    .iter()
                    .map(|pair| (pair.name.clone(), pair.value.clone()))
                    .collect(),
            },
            McpServer::Http(http) => HarnessSessionMcpServer {
                name: http.name.clone(),
                env: Vec::new(),
            },
            McpServer::Sse(sse) => HarnessSessionMcpServer {
                name: sse.name.clone(),
                env: Vec::new(),
            },
            _ => HarnessSessionMcpServer {
                name: String::new(),
                env: Vec::new(),
            },
        })
        .collect()
}

/// Observable state of one fake ACP agent process.
#[derive(Debug, Clone)]
pub struct HarnessAgent {
    agent_id: AgentId,
    state: Arc<Mutex<HarnessAgentState>>,
}

#[derive(Debug, Default)]
struct HarnessAgentState {
    sessions: HashSet<String>,
    ephemeral: HashSet<String>,
    session_cwds: HashMap<String, PathBuf>,
    new_session_mcp: Vec<HarnessSessionMcp>,
    prompts: Vec<String>,
    new_session_attempts: usize,
    closed_sessions: Vec<String>,
    disposed_sessions: Vec<String>,
    full_access_calls: Vec<(String, bool)>,
    mode_calls: Vec<(String, String)>,
    /// Authoritative permission projection of each fake session, updated by
    /// the same commands the real `DriverState` handles.
    session_permissions: HashMap<String, crate::acp::session::SessionPermissionDto>,
    /// Captured durable metadata for a promotable ephemeral session, consumed
    /// by the real host promotion/commit transaction.
    registrations: HashMap<String, SessionRegistration>,
    /// Canonical real account each ephemeral session was created carrying.
    ephemeral_accounts: HashMap<String, Option<String>>,
    /// Create-time temporary route binding for an ephemeral session. Mirrors
    /// the real driver's memory-only `ephemeral_bindings` metadata.
    ephemeral_bindings: HashMap<String, crate::routing::SessionActiveBinding>,
    /// Current model/effort selection of each session when the script
    /// advertises a model catalog.
    session_models: HashMap<String, HarnessSessionModels>,
    /// Model/effort observed at the moment each prompt reached the fake.
    prompt_states: Vec<HarnessPromptState>,
    shut_down: bool,
}

impl HarnessAgent {
    #[must_use]
    pub fn agent_id(&self) -> &AgentId {
        &self.agent_id
    }

    #[must_use]
    pub fn session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.state.lock().sessions.iter().cloned().collect();
        ids.sort();
        ids
    }

    #[must_use]
    pub fn ephemeral_session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.state.lock().ephemeral.iter().cloned().collect();
        ids.sort();
        ids
    }

    #[must_use]
    pub fn prompt_count(&self) -> usize {
        self.state.lock().prompts.len()
    }

    #[must_use]
    pub fn prompts(&self) -> Vec<String> {
        self.state.lock().prompts.clone()
    }

    #[must_use]
    pub fn new_session_attempts(&self) -> usize {
        self.state.lock().new_session_attempts
    }

    /// Every accepted fake `session/new`'s attached MCP server list, in call
    /// order. Failed `session/new` attempts are not recorded.
    #[must_use]
    pub fn new_session_mcp_servers(&self) -> Vec<HarnessSessionMcp> {
        self.state.lock().new_session_mcp.clone()
    }

    #[must_use]
    pub fn is_shut_down(&self) -> bool {
        self.state.lock().shut_down
    }

    #[must_use]
    pub fn closed_sessions(&self) -> Vec<String> {
        self.state.lock().closed_sessions.clone()
    }

    #[must_use]
    pub fn disposed_sessions(&self) -> Vec<String> {
        self.state.lock().disposed_sessions.clone()
    }

    /// Every host full-access toggle requested for this fake agent's sessions.
    #[must_use]
    pub fn full_access_calls(&self) -> Vec<(String, bool)> {
        self.state.lock().full_access_calls.clone()
    }

    /// Every mode id requested for this fake agent's sessions.
    #[must_use]
    pub fn mode_calls(&self) -> Vec<(String, String)> {
        self.state.lock().mode_calls.clone()
    }

    /// The session's current model id, when the script advertises models.
    #[must_use]
    pub fn current_model(&self, session_id: &str) -> Option<String> {
        self.state
            .lock()
            .session_models
            .get(session_id)
            .map(|state| state.current_model.clone())
    }

    /// The session's current reasoning-effort level, when advertised.
    #[must_use]
    pub fn current_thinking(&self, session_id: &str) -> Option<String> {
        self.state
            .lock()
            .session_models
            .get(session_id)
            .and_then(|state| state.current_thinking.clone())
    }

    /// The model/effort observed for every prompt that reached this fake.
    #[must_use]
    pub fn prompt_states(&self) -> Vec<HarnessPromptState> {
        self.state.lock().prompt_states.clone()
    }
}

/// Snapshot of the manager's live-agent/bookkeeping maps for leak assertions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessAcpSnapshot {
    pub live_agents: Vec<AgentId>,
    pub launches: usize,
    pub launch_recipes: usize,
}

/// Mark the next spawn of `config_id` as failing with `message` (simulates an
/// initialize-stage failure before any process/session exists).
pub(crate) fn fail_next_spawn(config_id: &str, message: &str) {
    SPAWN_FAILURES
        .lock()
        .insert(config_id.to_string(), message.to_string());
}

/// Resolve a harness spawn config against the manager's registered fake
/// agents and factories. Returns `None` for ordinary configs.
pub(crate) fn intercept_spawn(
    manager: &AcpManager,
    config: &AgentConfig,
) -> Option<Result<SpawnOutcome, String>> {
    let config_id = config.config_id.as_deref();
    if let Some(config_id) = config_id {
        if let Some(message) = SPAWN_FAILURES.lock().remove(config_id) {
            return Some(Err(message));
        }
    }
    let template_token = config
        .env
        .get(HARNESS_TEMPLATE_ENV)
        .filter(|token| !token.is_empty())
        .cloned();
    let factory_key = template_token
        .clone()
        .or_else(|| config_id.map(str::to_string));
    if let Some(key) = factory_key.as_deref() {
        let script = FACTORY_SCRIPTS.lock().get(key).cloned();
        if let Some(script) = script {
            let agent_id = AgentId::new();
            let handle = spawn_fake_process(
                manager,
                agent_id.clone(),
                config_id.map(str::to_string),
                script,
            );
            *SPAWN_COUNTS.lock().entry(key.to_string()).or_default() += 1;
            if let Some(config_id) = config_id {
                if config_id != key {
                    *SPAWN_COUNTS
                        .lock()
                        .entry(config_id.to_string())
                        .or_default() += 1;
                }
            }
            FACTORY_SPAWNS
                .lock()
                .entry(key.to_string())
                .or_default()
                .push(handle);
            let capabilities = manager
                .agents
                .lock()
                .get(&agent_id)
                .map(|entry| entry.capabilities.clone())
                .unwrap_or_default();
            return Some(Ok(SpawnOutcome {
                agent_id,
                capabilities,
                auth_methods: Vec::new(),
                host_auth_ready: false,
                stable_namespace: None,
            }));
        }
        if template_token.is_some() {
            return Some(Err(format!(
                "harness factory {key} is not installed; call TestHarness::register_harness_factory first"
            )));
        }
    }
    let config_id = config_id?;
    let mapped = PROCESS_BY_CONFIG.lock().get(config_id).cloned();
    let (agent_id, agent_label) = match mapped {
        Some(agent_id) => (agent_id, config_id.to_string()),
        None => {
            let agent_key = config_id.strip_prefix(HARNESS_CONFIG_PREFIX)?;
            (AgentId(agent_key.to_string()), agent_key.to_string())
        }
    };
    let entry = manager
        .agents
        .lock()
        .get(&agent_id)
        .map(|entry| (entry.capabilities.clone(), entry.name.clone()));
    let Some((capabilities, _name)) = entry else {
        return Some(Err(format!(
            "harness agent {agent_label} is not installed; call TestHarness::install_agent first"
        )));
    };
    *SPAWN_COUNTS
        .lock()
        .entry(config_id.to_string())
        .or_default() += 1;
    Some(Ok(SpawnOutcome {
        agent_id,
        capabilities,
        auth_methods: Vec::new(),
        host_auth_ready: false,
        stable_namespace: None,
    }))
}

/// Register a fixed full config id -> process id mapping.
pub(crate) fn register_process_config(config_id: &str, agent_id: &AgentId) {
    PROCESS_BY_CONFIG
        .lock()
        .insert(config_id.to_string(), agent_id.clone());
}

/// Register a spawn factory token that mints a fresh process UUID per spawn.
pub(crate) fn register_factory(key: &str, script: HarnessAgentScript) {
    FACTORY_SCRIPTS.lock().insert(key.to_string(), script);
}

/// Handles minted by a factory token, oldest first.
pub(crate) fn factory_spawns(key: &str) -> Vec<HarnessAgent> {
    FACTORY_SPAWNS
        .lock()
        .get(key)
        .cloned()
        .unwrap_or_default()
}

/// Successful spawn count for a config id / factory token.
pub(crate) fn spawn_count(key: &str) -> usize {
    SPAWN_COUNTS.lock().get(key).copied().unwrap_or(0)
}

/// Snapshot the manager's live agent registry and launch/recipe tables.
pub(crate) fn snapshot(manager: &AcpManager) -> HarnessAcpSnapshot {
    let mut live_agents: Vec<AgentId> = manager.list_agents();
    live_agents.sort_by(|left, right| left.0.cmp(&right.0));
    HarnessAcpSnapshot {
        live_agents,
        launches: manager.launches.lock().len(),
        launch_recipes: manager.recipes.lock().len(),
    }
}

/// Install one programmable fake ACP agent process into `manager` with the
/// legacy config id derived from the process id.
pub(crate) fn install_agent(
    manager: &AcpManager,
    agent_id: AgentId,
    script: HarnessAgentScript,
) -> HarnessAgent {
    let config_id = Some(format!("{HARNESS_CONFIG_PREFIX}{}", agent_id.0));
    spawn_fake_process(manager, agent_id, config_id, script)
}

/// Install one programmable fake ACP agent process with an explicit launch
/// config id, so the process UUID and config identity can differ.
pub(crate) fn install_process(
    manager: &AcpManager,
    agent_id: AgentId,
    config_id: Option<String>,
    script: HarnessAgentScript,
) -> HarnessAgent {
    spawn_fake_process(manager, agent_id, config_id, script)
}

fn spawn_fake_process(
    manager: &AcpManager,
    agent_id: AgentId,
    config_id: Option<String>,
    script: HarnessAgentScript,
) -> HarnessAgent {
    let state = Arc::new(Mutex::new(HarnessAgentState::default()));
    {
        let mut inner = state.lock();
        for session in &script.initial_sessions {
            inner.sessions.insert(session.clone());
        }
        for session in &script.initial_ephemeral {
            inner.sessions.insert(session.clone());
            inner.ephemeral.insert(session.clone());
        }
    }

    let fake_turns: Vec<FakeTurn> = script
        .turns
        .iter()
        .cloned()
        .map(|turn| match turn {
            HarnessTurn::Complete => FakeTurn::Stop(StopReason::EndTurn),
            HarnessTurn::Fail(message) => FakeTurn::Fail(message),
            HarnessTurn::Timeout => FakeTurn::Timeout,
            HarnessTurn::Crash => FakeTurn::Crash,
        })
        .collect();
    let driver = FakeDriver::new(
        manager.sinks.clone(),
        agent_id.clone(),
        fake_turns,
        script.emit_chunks,
    );

    let (command_tx, mut command_rx) = mpsc::unbounded_channel();
    let task_state = Arc::clone(&state);
    let task_agent_id = agent_id.clone();
    let sinks = manager.sinks.clone();
    let host_plan_server = manager.host_plan_server.clone();
    let persistence = manager.persistence.clone();
    let script_model_config = script.model_config.clone();
    let rejected_models: HashSet<String> = script.rejected_models.iter().cloned().collect();
    let rejected_thinking: HashSet<String> = script.rejected_thinking.iter().cloned().collect();
    let thinking_resets_model = script.thinking_resets_model.clone();
    let mut new_session_script = script.new_sessions.clone();
    let mut auto_session_counter = 0usize;
    // Mirrors the real command loop's session lifecycle gate so a promote
    // commit and close/dispose cannot interleave in the fake driver either.
    let lifecycle = Arc::new(tokio::sync::Mutex::new(()));

    tokio::spawn(async move {
        while let Some(command) = command_rx.recv().await {
            match command {
                AcpCommand::NewSession {
                    cwd,
                    mcp_servers,
                    stable_agent_namespace,
                    runtime_agent_id,
                    project_id,
                    quick_chat_id,
                    ephemeral,
                    ephemeral_binding,
                    account_key,
                    worktree_path,
                    worktree_branch,
                    command_id,
                    started_by,
                    bot,
                    bot_home,
                    bot_home_txn,
                    bot_session_kind,
                    ref_id,
                    archived_at,
                    reply,
                    ..
                } => {
                    task_state.lock().new_session_attempts += 1;
                    let next = new_session_script
                        .pop_front()
                        .unwrap_or(HarnessNewSession::Ok(None));
                    let session_id = match next {
                        HarnessNewSession::Fail(message) => {
                            let _ = reply.send(Err(message));
                            continue;
                        }
                        HarnessNewSession::Ok(explicit) => explicit.unwrap_or_else(|| {
                            auto_session_counter += 1;
                            format!("{}-session-{auto_session_counter}", task_agent_id.0)
                        }),
                    };
                    let registration = SessionRegistration {
                        session_id: session_id.clone(),
                        stable_agent_namespace: stable_agent_namespace.clone(),
                        runtime_agent_id: Some(runtime_agent_id.clone()),
                        project_id: project_id.clone(),
                        cwd: PathBuf::from(&cwd),
                        worktree_path: worktree_path.clone(),
                        worktree_branch: worktree_branch.clone(),
                        model: None,
                        worktree_created: false,
                        command_id: command_id.clone(),
                        started_by: started_by.clone(),
                        bot_slug: bot.as_ref().map(|package| package.slug.clone()),
                        bot_home: bot.as_ref().map(|_| bot_home),
                        bot_home_txn: bot.as_ref().and(bot_home_txn),
                        bot_session_kind,
                        ref_id: ref_id.clone(),
                        archived_at,
                    };
                    let mut durable_registration = Some(registration);
                    {
                        let mut inner = task_state.lock();
                        inner.sessions.insert(session_id.clone());
                        inner
                            .session_cwds
                            .insert(session_id.clone(), PathBuf::from(&cwd));
                        inner.new_session_mcp.push(HarnessSessionMcp {
                            session_id: session_id.clone(),
                            servers: captured_mcp_servers(&mcp_servers),
                        });
                        if ephemeral {
                            inner.ephemeral.insert(session_id.clone());
                            inner.ephemeral_accounts.insert(
                                session_id.clone(),
                                account_key
                                    .map(|key| key.trim().to_string())
                                    .filter(|key| !key.is_empty()),
                            );
                            if let Some(binding) = ephemeral_binding {
                                inner.ephemeral_bindings.insert(session_id.clone(), binding);
                            }
                            if let Some(registration) = durable_registration.take() {
                                inner.registrations.insert(session_id.clone(), registration);
                            }
                        }
                    }
                    if !ephemeral {
                        if let (Some(persistence), Some(registration)) =
                            (persistence.as_ref(), durable_registration)
                        {
                            let registered = match quick_chat_id.clone() {
                                Some(chat_id) => {
                                    persistence
                                        .register_quick_session(registration, chat_id)
                                        .await
                                }
                                None => persistence.register_session(registration).await,
                            };
                            if let Err(error) = registered {
                                let mut inner = task_state.lock();
                                inner.sessions.remove(&session_id);
                                inner.ephemeral.remove(&session_id);
                                drop(inner);
                                let _ = reply
                                    .send(Err(format!("failed to persist new session: {error}")));
                                continue;
                            }
                        }
                    }
                    let (config_options, models) = if let Some(config) = &script_model_config {
                        let session_models = HarnessSessionModels {
                            current_model: config.current_model.clone(),
                            models: config.models.clone(),
                            current_thinking: config.current_thinking.clone(),
                            thinking_levels: config.thinking_levels.clone(),
                        };
                        let (options, models) = harness_session_options(&session_models);
                        task_state
                            .lock()
                            .session_models
                            .insert(session_id.clone(), session_models);
                        (Some(options), models)
                    } else {
                        (None, None)
                    };
                    if let Some(tier) = bot
                        .as_ref()
                        .and_then(|package| package.permission_bias.explicit_tier())
                    {
                        task_state.lock().session_permissions.insert(
                            session_id.clone(),
                            crate::acp::session::SessionPermissionDto {
                                desired_tier: Some(tier),
                                native_mode: None,
                                effective_tier: tier,
                                host_override: Some(tier),
                                confirmed: true,
                                scope: "session".to_string(),
                                blocked_reason: None,
                            },
                        );
                    }
                    events::fan_out(
                        &sinks,
                        Some(session_id.as_str()),
                        events::EVENT_SESSION_CREATED,
                        &events::SessionCreatedEvent {
                            agent_id: task_agent_id.clone(),
                            session_id: SessionId(session_id.clone()),
                            modes: None,
                            models: models.clone(),
                            config_options: config_options.clone(),
                        },
                    );
                    let _ = reply.send(Ok(NewSessionOutcome {
                        session_id: SessionId(session_id),
                        modes: None,
                        models,
                        config_options,
                        cwd: quick_chat_id.map(|_| cwd),
                        antigravity_tier: None,
                        agent_id: None,
                        session_binding: None,
                    }));
                }
                AcpCommand::SendPrompt {
                    session_id,
                    content,
                    turn_id,
                    on_accept,
                    accepted,
                    reply,
                } => {
                    let text = content
                        .iter()
                        .filter_map(|block| match block {
                            ContentBlock::Text(text) => Some(text.text.clone()),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    {
                        let mut inner = task_state.lock();
                        inner.prompts.push(text);
                        let model = inner
                            .session_models
                            .get(&session_id.0)
                            .map(|state| state.current_model.clone());
                        let thinking_level = inner
                            .session_models
                            .get(&session_id.0)
                            .and_then(|state| state.current_thinking.clone());
                        inner.prompt_states.push(HarnessPromptState {
                            session_id: session_id.0.clone(),
                            model,
                            thinking_level,
                        });
                    }
                    driver.send_prompt(session_id, turn_id, on_accept, accepted, reply);
                }
                AcpCommand::CancelPrompt { session_id, reply } => {
                    driver.cancel(&session_id.0);
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::CloseSession { session_id, reply } => {
                    let close_state = Arc::clone(&task_state);
                    let close_lifecycle = Arc::clone(&lifecycle);
                    let close_sinks = sinks.clone();
                    let close_agent = task_agent_id.clone();
                    let close_plan_server = Arc::clone(&host_plan_server);
                    tokio::spawn(async move {
                        let _guard = close_lifecycle.lock().await;
                        let mut inner = close_state.lock();
                        inner.sessions.remove(&session_id.0);
                        inner.ephemeral.remove(&session_id.0);
                        inner.ephemeral_accounts.remove(&session_id.0);
                        inner.ephemeral_bindings.remove(&session_id.0);
                        inner.closed_sessions.push(session_id.0.clone());
                        drop(inner);
                        close_plan_server.unregister_session(&session_id.0);
                        emit_session_closed(&close_sinks, &close_agent, &session_id);
                        let _ = reply.send(Ok(()));
                    });
                }
                AcpCommand::DisposeEphemeralSession { session_id, reply } => {
                    let dispose_state = Arc::clone(&task_state);
                    let dispose_lifecycle = Arc::clone(&lifecycle);
                    let dispose_sinks = sinks.clone();
                    let dispose_agent = task_agent_id.clone();
                    let dispose_plan_server = Arc::clone(&host_plan_server);
                    tokio::spawn(async move {
                        let _guard = dispose_lifecycle.lock().await;
                        let mut inner = dispose_state.lock();
                        if !inner.ephemeral.remove(&session_id.0) {
                            drop(inner);
                            let _ = reply.send(Err("session is not ephemeral".to_string()));
                            return;
                        }
                        inner.sessions.remove(&session_id.0);
                        inner.ephemeral_accounts.remove(&session_id.0);
                        inner.ephemeral_bindings.remove(&session_id.0);
                        inner.disposed_sessions.push(session_id.0.clone());
                        drop(inner);
                        dispose_plan_server.unregister_session(&session_id.0);
                        emit_session_closed(&dispose_sinks, &dispose_agent, &session_id);
                        let _ = reply.send(Ok(()));
                    });
                }
                AcpCommand::PromoteSession {
                    session_id,
                    bot_home_txn,
                    mut commit,
                    bindings,
                    reply,
                } => {
                    let promote_state = Arc::clone(&task_state);
                    let promote_lifecycle = Arc::clone(&lifecycle);
                    let promote_persistence = persistence.clone();
                    let promote_sinks = sinks.clone();
                    tokio::spawn(async move {
                        let _guard = promote_lifecycle.lock().await;
                        let (registration, carried_account_key, stored_binding) = {
                            let inner = promote_state.lock();
                            if !inner.sessions.contains(&session_id.0) {
                                drop(inner);
                                let _ = reply
                                    .send(Err(format!("unknown session: {}", session_id.0)));
                                return;
                            }
                            if !inner.ephemeral.contains(&session_id.0) {
                                drop(inner);
                                let _ = reply.send(Ok(()));
                                return;
                            }
                            (
                                inner.registrations.get(&session_id.0).cloned(),
                                inner
                                    .ephemeral_accounts
                                    .get(&session_id.0)
                                    .cloned()
                                    .flatten(),
                                inner.ephemeral_bindings.get(&session_id.0).cloned(),
                            )
                        };
                        if let Some(binding) = stored_binding {
                            match commit.as_mut() {
                                Some(existing) if existing.binding.is_some() => {}
                                Some(existing) => existing.binding = Some(binding),
                                None => {
                                    commit = Some(crate::acp::manager::PromoteCommit {
                                        binding: Some(binding),
                                        ..crate::acp::manager::PromoteCommit::default()
                                    });
                                }
                            }
                        }
                        let Some(registration) = registration else {
                            let _ = reply.send(Err(format!(
                                "session {} is ephemeral but has no promotable registration (driver bug)",
                                session_id.0
                            )));
                            return;
                        };
                        // Give a concurrent close/dispose a chance to run
                        // between validation and the async commit; the gate
                        // must keep it out until the commit settles.
                        tokio::task::yield_now().await;
                        let result = match promote_persistence.as_deref() {
                            Some(persistence) => {
                                super::gates::commit_ephemeral_registration(
                                    persistence,
                                    registration,
                                    &session_id,
                                    bot_home_txn,
                                    commit,
                                    carried_account_key.as_deref(),
                                    &promote_sinks,
                                    bindings.as_ref(),
                                )
                                .await
                            }
                            None => Err("session persistence unavailable".to_string()),
                        };
                        match result {
                            Ok(_) => {
                                let mut inner = promote_state.lock();
                                inner.ephemeral.remove(&session_id.0);
                                inner.ephemeral_accounts.remove(&session_id.0);
                                inner.ephemeral_bindings.remove(&session_id.0);
                                inner.registrations.remove(&session_id.0);
                                drop(inner);
                                let _ = reply.send(Ok(()));
                            }
                            Err(error) => {
                                let _ = reply.send(Err(error));
                            }
                        }
                    });
                }
                AcpCommand::OwnsSession { session_id, reply } => {
                    let _ = reply.send(Ok(task_state.lock().sessions.contains(&session_id.0)));
                }
                AcpCommand::SessionIds { reply } => {
                    let ids = task_state.lock().sessions.iter().cloned().collect();
                    let _ = reply.send(Ok(ids));
                }
                AcpCommand::SessionRoots { reply } => {
                    let roots = task_state
                        .lock()
                        .session_cwds
                        .iter()
                        .map(|(id, root)| (id.clone(), root.clone()))
                        .collect();
                    let _ = reply.send(Ok(roots));
                }
                AcpCommand::IsTurnActive { session_id, reply } => {
                    let _ = reply.send(Ok(driver.is_turn_active(&session_id.0)));
                }
                AcpCommand::IsEphemeralSession { session_id, reply } => {
                    let _ = reply.send(Ok(task_state.lock().ephemeral.contains(&session_id.0)));
                }
                AcpCommand::ActivityProbe { reply } => {
                    let _ = reply.send(Ok(crate::acp::AgentActivity {
                        active_turns: 0,
                        pending_permissions: 0,
                        pending_questions: 0,
                        pending_elicitations: 0,
                        running_terminals: 0,
                        running_subagents: 0,
                        reopens_in_flight: 0,
                        unprompted_sessions: 0,
                        running_background_commands: 0,
                        running_orchestrated_runs: 0,
                        promotions_in_flight: 0,
                        last_active_at: std::time::Instant::now(),
                    }));
                }
                AcpCommand::WorkingSessionIds { reply } => {
                    let _ = reply.send(Ok(Vec::new()));
                }
                AcpCommand::BackgroundCommands { reply } => {
                    let _ = reply.send(Ok(Default::default()));
                }
                AcpCommand::WaitTurnIdle { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::SetMode {
                    session_id,
                    mode_id,
                    reply,
                } => {
                    let mut inner = task_state.lock();
                    inner
                        .mode_calls
                        .push((session_id.0.clone(), mode_id.clone()));
                    let previous_native = inner
                        .session_permissions
                        .get(&session_id.0)
                        .and_then(|dto| dto.native_mode.clone());
                    let dto = if let Some(tier) =
                        crate::acp::session::PermissionTier::from_mode_id(&mode_id)
                    {
                        crate::acp::session::SessionPermissionDto {
                            desired_tier: Some(tier),
                            native_mode: previous_native,
                            effective_tier: tier,
                            host_override: Some(tier),
                            confirmed: true,
                            scope: "session".to_string(),
                            blocked_reason: None,
                        }
                    } else {
                        let tier = crate::acp::session::native_mode_tier(&mode_id);
                        crate::acp::session::SessionPermissionDto {
                            desired_tier: Some(tier),
                            native_mode: Some(mode_id),
                            effective_tier: tier,
                            host_override: None,
                            confirmed: true,
                            scope: "session".to_string(),
                            blocked_reason: None,
                        }
                    };
                    inner.session_permissions.insert(session_id.0.clone(), dto);
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::SetSessionFullAccess {
                    session_id,
                    enabled,
                    reply,
                } => {
                    let mut inner = task_state.lock();
                    inner
                        .full_access_calls
                        .push((session_id.0.clone(), enabled));
                    let previous = inner
                        .session_permissions
                        .get(&session_id.0)
                        .cloned()
                        .unwrap_or_default();
                    let effective = if enabled {
                        crate::acp::session::PermissionTier::FullAccess
                    } else {
                        previous
                            .native_mode
                            .as_deref()
                            .map(crate::acp::session::native_mode_tier)
                            .unwrap_or(crate::acp::session::PermissionTier::Ask)
                    };
                    let dto = crate::acp::session::SessionPermissionDto {
                        desired_tier: Some(effective),
                        native_mode: previous.native_mode,
                        effective_tier: effective,
                        host_override: enabled.then_some(crate::acp::session::PermissionTier::FullAccess),
                        confirmed: true,
                        scope: "session".to_string(),
                        blocked_reason: None,
                    };
                    inner.session_permissions.insert(session_id.0.clone(), dto);
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::SessionPermission { session_id, reply } => {
                    let dto = task_state
                        .lock()
                        .session_permissions
                        .get(&session_id.0)
                        .cloned()
                        .unwrap_or_default();
                    let _ = reply.send(Ok(dto));
                }
                AcpCommand::SessionAdvertisedModes { reply, .. } => {
                    let _ = reply.send(Ok(Vec::new()));
                }
                AcpCommand::LoadSession {
                    session_id, reply, ..
                }
                | AcpCommand::ResumeSession {
                    session_id, reply, ..
                } => {
                    let exists = task_state.lock().sessions.contains(&session_id.0);
                    if !exists {
                        let _ = reply.send(Err(format!(
                            "session not found: {}",
                            session_id.0
                        )));
                        continue;
                    }
                    let (config_options, models) = if let Some(config) = &script_model_config {
                        let inner = task_state.lock();
                        let state = inner
                            .session_models
                            .get(&session_id.0)
                            .cloned()
                            .unwrap_or_else(|| HarnessSessionModels {
                                current_model: config.current_model.clone(),
                                models: config.models.clone(),
                                current_thinking: config.current_thinking.clone(),
                                thinking_levels: config.thinking_levels.clone(),
                            });
                        let (options, models) = harness_session_options(&state);
                        (Some(options), models)
                    } else {
                        (None, None)
                    };
                    let _ = reply.send(Ok(SessionReopenOutcome {
                        modes: None,
                        models,
                        config_options,
                        answered_by_host: false,
                    }));
                }
                AcpCommand::SetModel {
                    session_id,
                    model_id,
                    reply,
                } => {
                    let outcome = if let Some(config) = &script_model_config {
                        let mut inner = task_state.lock();
                        let state = inner
                            .session_models
                            .entry(session_id.0.clone())
                            .or_insert_with(|| HarnessSessionModels {
                                current_model: config.current_model.clone(),
                                models: config.models.clone(),
                                current_thinking: config.current_thinking.clone(),
                                thinking_levels: config.thinking_levels.clone(),
                            });
                        let resolved = resolve_fake_model(&state.models, &model_id);
                        match resolved {
                            None => Err(format!("model {model_id} is not offered")),
                            Some(resolved) if rejected_models.contains(&resolved) => {
                                Err(format!("model {model_id} was rejected by the fake agent"))
                            }
                            Some(resolved) => {
                                state.current_model = resolved;
                                let (options, models) = harness_session_options(state);
                                Ok(SessionModelUpdate {
                                    config_options: Some(options),
                                    models,
                                })
                            }
                        }
                    } else {
                        Ok(SessionModelUpdate::default())
                    };
                    let _ = reply.send(outcome);
                }
                AcpCommand::SetConfigOption {
                    session_id,
                    config_id,
                    value,
                    reply,
                } => {
                    let outcome = if let Some(config) = &script_model_config {
                        let wanted = match &value {
                            ConfigOptionValue::Text(text) => text.clone(),
                            ConfigOptionValue::Bool(flag) => flag.to_string(),
                        };
                        let mut inner = task_state.lock();
                        let state = inner
                            .session_models
                            .entry(session_id.0.clone())
                            .or_insert_with(|| HarnessSessionModels {
                                current_model: config.current_model.clone(),
                                models: config.models.clone(),
                                current_thinking: config.current_thinking.clone(),
                                thinking_levels: config.thinking_levels.clone(),
                            });
                        if config_id == "model" {
                            let resolved = resolve_fake_model(&state.models, &wanted);
                            match resolved {
                                None => Err(format!("model {wanted} is not offered")),
                                Some(resolved) if rejected_models.contains(&resolved) => {
                                    Err(format!("model {wanted} was rejected by the fake agent"))
                                }
                                Some(resolved) => {
                                    state.current_model = resolved;
                                    let (options, _) = harness_session_options(state);
                                    Ok(Some(options))
                                }
                            }
                        } else if config_id == "thought_level" {
                            if !state.thinking_levels.iter().any(|level| level == &wanted) {
                                Err(format!("thinking level {wanted} is not offered"))
                            } else if rejected_thinking.contains(&wanted) {
                                Err(format!(
                                    "thinking level {wanted} was rejected by the fake agent"
                                ))
                            } else {
                                state.current_thinking = Some(wanted);
                                if let Some(default_model) = &thinking_resets_model {
                                    if state.models.iter().any(|model| model == default_model) {
                                        state.current_model = default_model.clone();
                                    }
                                }
                                let (options, _) = harness_session_options(state);
                                Ok(Some(options))
                            }
                        } else {
                            Ok(None)
                        }
                    } else {
                        Ok(None)
                    };
                    let _ = reply.send(outcome);
                }
                AcpCommand::RespondElicitation { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::RespondPermission { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::AnswerQuestion { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::Authenticate { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::Logout { reply } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::UpsertSubagent { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::Shutdown => {
                    task_state.lock().shut_down = true;
                    break;
                }
                _ => {}
            }
        }
    });

    let mut capabilities = AgentCapabilities::default();
    capabilities.load_session = true;
    capabilities.session_capabilities.close = Some(Default::default());
    capabilities.session_capabilities.resume = Some(Default::default());
    manager.agents.lock().insert(
        agent_id.clone(),
        AgentEntry {
            command_tx,
            capabilities,
            stable_namespace: None,
            name: format!("harness {}", agent_id.0),
            config_id,
            join_handle: None,
            exit: Default::default(),
            stamp: SpawnStamp::default(),
        },
    );

    HarnessAgent { agent_id, state }
}

fn emit_session_closed(
    sinks: &[Arc<dyn crate::web::EventSink>],
    agent_id: &AgentId,
    session_id: &SessionId,
) {
    events::fan_out(
        sinks,
        Some(session_id.0.as_str()),
        events::EVENT_SESSION_CLOSED,
        &events::SessionClosedEvent {
            agent_id: agent_id.clone(),
            session_id: session_id.clone(),
            reason: events::AgentExitReason::Closed,
        },
    );
}

/// Deterministic wait for a fake agent's command loop to observe `Shutdown`.
/// Yields to the runtime and sleeps at most 1ms steps; never a long blind wait.
pub(crate) async fn wait_for_shutdown(handle: &HarnessAgent) -> bool {
    for _ in 0..2000 {
        if handle.is_shut_down() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    handle.is_shut_down()
}
