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

use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use agent_client_protocol::schema::v1::{AgentCapabilities, ContentBlock, StopReason};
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

/// Programmable script for one fake ACP agent process.
#[derive(Debug, Clone)]
pub struct HarnessAgentScript {
    turns: Vec<HarnessTurn>,
    new_sessions: VecDeque<HarnessNewSession>,
    initial_sessions: Vec<String>,
    initial_ephemeral: Vec<String>,
    emit_chunks: bool,
}

impl Default for HarnessAgentScript {
    fn default() -> Self {
        Self {
            turns: Vec::new(),
            new_sessions: VecDeque::new(),
            initial_sessions: Vec::new(),
            initial_ephemeral: Vec::new(),
            emit_chunks: true,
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
    prompts: Vec<String>,
    new_session_attempts: usize,
    closed_sessions: Vec<String>,
    disposed_sessions: Vec<String>,
    full_access_calls: Vec<(String, bool)>,
    mode_calls: Vec<(String, String)>,
    /// Captured durable metadata for a promotable ephemeral session, consumed
    /// by the real host promotion/commit transaction.
    registrations: HashMap<String, SessionRegistration>,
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
    let persistence = manager.persistence.clone();
    let mut new_session_script = script.new_sessions.clone();
    let mut auto_session_counter = 0usize;

    tokio::spawn(async move {
        while let Some(command) = command_rx.recv().await {
            match command {
                AcpCommand::NewSession {
                    cwd,
                    stable_agent_namespace,
                    runtime_agent_id,
                    project_id,
                    ephemeral,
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
                        if ephemeral {
                            inner.ephemeral.insert(session_id.clone());
                            if let Some(registration) = durable_registration.take() {
                                inner.registrations.insert(session_id.clone(), registration);
                            }
                        }
                    }
                    if !ephemeral {
                        if let (Some(persistence), Some(registration)) =
                            (persistence.as_ref(), durable_registration)
                        {
                            if let Err(error) = persistence.register_session(registration).await {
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
                    events::fan_out(
                        &sinks,
                        Some(session_id.as_str()),
                        events::EVENT_SESSION_CREATED,
                        &events::SessionCreatedEvent {
                            agent_id: task_agent_id.clone(),
                            session_id: SessionId(session_id.clone()),
                            modes: None,
                            models: None,
                            config_options: None,
                        },
                    );
                    let _ = reply.send(Ok(NewSessionOutcome {
                        session_id: SessionId(session_id),
                        modes: None,
                        models: None,
                        config_options: None,
                        cwd: None,
                        antigravity_tier: None,
                        agent_id: None,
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
                    task_state.lock().prompts.push(text);
                    driver.send_prompt(session_id, turn_id, on_accept, accepted, reply);
                }
                AcpCommand::CancelPrompt { session_id, reply } => {
                    driver.cancel(&session_id.0);
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::CloseSession { session_id, reply } => {
                    let mut inner = task_state.lock();
                    inner.sessions.remove(&session_id.0);
                    inner.ephemeral.remove(&session_id.0);
                    inner.closed_sessions.push(session_id.0.clone());
                    drop(inner);
                    emit_session_closed(&sinks, &task_agent_id, &session_id);
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::DisposeEphemeralSession { session_id, reply } => {
                    let mut inner = task_state.lock();
                    if !inner.ephemeral.remove(&session_id.0) {
                        drop(inner);
                        let _ = reply.send(Err("session is not ephemeral".to_string()));
                        continue;
                    }
                    inner.sessions.remove(&session_id.0);
                    inner.disposed_sessions.push(session_id.0.clone());
                    drop(inner);
                    emit_session_closed(&sinks, &task_agent_id, &session_id);
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::PromoteSession {
                    session_id,
                    bot_home_txn,
                    commit,
                    bindings,
                    reply,
                } => {
                    let registration = {
                        let mut inner = task_state.lock();
                        if !inner.sessions.contains(&session_id.0) {
                            drop(inner);
                            let _ = reply
                                .send(Err(format!("unknown session: {}", session_id.0)));
                            continue;
                        }
                        if !inner.ephemeral.contains(&session_id.0) {
                            drop(inner);
                            let _ = reply.send(Ok(()));
                            continue;
                        }
                        inner.registrations.remove(&session_id.0)
                    };
                    let Some(registration) = registration else {
                        let _ = reply.send(Err(format!(
                            "session {} is ephemeral but has no promotable registration (driver bug)",
                            session_id.0
                        )));
                        continue;
                    };
                    let result = match persistence.as_deref() {
                        Some(persistence) => {
                            super::gates::commit_ephemeral_registration(
                                persistence,
                                registration,
                                &session_id,
                                bot_home_txn,
                                commit,
                                &sinks,
                                bindings.as_ref(),
                            )
                            .await
                        }
                        None => Err("session persistence unavailable".to_string()),
                    };
                    match result {
                        Ok(_) => {
                            task_state.lock().ephemeral.remove(&session_id.0);
                            let _ = reply.send(Ok(()));
                        }
                        Err(error) => {
                            let _ = reply.send(Err(error));
                        }
                    }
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
                    task_state
                        .lock()
                        .mode_calls
                        .push((session_id.0.clone(), mode_id));
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::SetSessionFullAccess {
                    session_id,
                    enabled,
                    reply,
                } => {
                    task_state
                        .lock()
                        .full_access_calls
                        .push((session_id.0.clone(), enabled));
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::SetModel { reply, .. }
                | AcpCommand::RespondElicitation { reply, .. } => {
                    let _ = reply.send(Ok(()));
                }
                AcpCommand::SetConfigOption { reply, .. } => {
                    let _ = reply.send(Ok(None));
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
