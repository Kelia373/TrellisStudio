//! `AcpManager`: per-agent dedicated-thread driver + command/event bridge.
//!
//! # Threading model (the central constraint)
//!
//! `agent-client-protocol` 0.12 drives a connection through a scoped
//! `Client.builder()...connect_with(transport, main_fn)` call: the connection
//! and the spawned agent subprocess live only for the duration of `main_fn`.
//! The connection's background actors run concurrently with `main_fn` and are
//! driven by a single `block_on`.
//!
//! Tauri commands run on a multithreaded runtime and must return `Send`
//! futures, so we cannot hold the connection in shared state and `.await` it
//! inside a command. Instead, **each agent owns a dedicated OS thread** running
//! a current-thread Tokio runtime. That thread owns the connection (via
//! `connect_with`) and the child stdio. Tauri commands talk to the thread by
//! sending [`AcpCommand`] variants (each carrying a `tokio::sync::oneshot`
//! reply sender) over a `tokio::sync::mpsc` channel, then `.await` the `Send`
//! oneshot reply. Streaming `session/update` notifications and inbound agent
//! requests (permission, fs) are fanned out to the WS relay (which serves the
//! renderer and any browser/phone) through a cloned `Vec<Arc<dyn EventSink>>` — NOT via a Tauri
//! `AppHandle` directly (Story 1.1 / architecture D2 decoupling).
//!
//! This mirrors how `PtyManager` isolates per-PTY I/O on its own threads.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock};
use std::thread::JoinHandle;
use std::time::Duration;

use agent_client_protocol::schema::v1::{
    AgentCapabilities, AuthMethod, AuthenticateRequest, CancelNotification, CloseSessionRequest,
    ContentBlock, CreateElicitationResponse, DeleteSessionRequest, ElicitationAcceptAction,
    ElicitationAction, ElicitationContentValue, EnvVariable, Implementation, InitializeRequest,
    InitializeResponse, ListSessionsResponse, LoadSessionRequest, LoadSessionResponse,
    LogoutRequest, McpServer, McpServerStdio, Meta, NewSessionRequest, PromptRequest,
    RequestPermissionOutcome, RequestPermissionResponse, ResumeSessionRequest,
    ResumeSessionResponse, SelectedPermissionOutcome, SessionConfigOption,
    SetSessionConfigOptionRequest, SetSessionConfigOptionResponse, SetSessionModeRequest,
    StopReason,
};
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::{Agent, Client, ConnectionTo, LineDirection, UntypedMessage};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};

use crate::acp::client;
use crate::acp::config::{AgentConfig, AgentId, SessionId};
use crate::acp::events::{
    self, AgentDisconnectedEvent, AgentExitReason, AgentSpawnedEvent, AgentSwitchEvent,
    ApiKeyShape, AuthMethodInfo, ConfigOptionsUpdateEvent, PromptCompleteEvent, SessionClosedEvent,
    SessionCreatedEvent, SessionInfoUpdateEvent, SessionModelState,
};
use crate::acp::session::{DriverState, ReopenReservation, ReplayWindowGuard};
use crate::acp::session_persistence::{
    is_protected_title_source, normalize_title, AgentSwitchRecord, PersistedSessionStatus,
    SessionPersistence, SessionPersistenceError, SessionRegistration, TitleSource,
};
use crate::web::EventSink;

mod bot_agent;
pub(crate) use bot_agent::ensure_extra_args;
pub(crate) use bot_agent::is_opencode_agent_config;
mod command_loop;
mod driver;
mod gates;

use bot_agent::{BotOverlays, ProviderAgents};

mod activity;
pub(crate) use activity::{ParentActivity, ParentActivitySource};
mod close;
mod exit;
mod focus;
pub use focus::{AgentPresenceReport, FocusSnapshot};
pub(crate) use gates::{
    expand_mcp_secret_vars, usable_mcp_servers, ApiKey, AuthCredential, ConfigOptionValue,
    GatewayAuthInput,
};
mod history;
mod import_session_history;
mod launch;
mod launch_target;
pub use launch::{AgentLaunch, LaunchRecipe};
pub(crate) use launch_target::{SessionLaunchSnapshot, SessionModelUpdate};
mod import_steps;
mod native_subagents;
mod project_binding;
mod reopen;
mod reopen_gate;
pub use reopen_gate::HostMove;
mod sign_in;
mod spawn_error;
pub(crate) mod stderr_ring;
mod timeouts;
mod turn;
mod wire;
mod worktree_branch;

use close::*;
use command_loop::*;
use driver::*;
use exit::{ExitIntent, ExitSignal};
use gates::*;
use stderr_ring::*;
use turn::*;
use wire::*;

pub(crate) use turn::PromptAcceptHook;
#[cfg(any(test, feature = "test-harness"))]
mod test_driver;
#[cfg(any(test, feature = "test-harness"))]
#[cfg_attr(not(test), allow(unused_imports))]
pub(crate) use test_driver::{FakeAuth, FakeDriver, FakeTurn};
#[cfg(test)]
mod agent_tools_loop_tests;
#[cfg(test)]
mod background_commands_tests;
#[cfg(test)]
mod bot_delivery_tests;
#[cfg(any(test, feature = "test-harness"))]
pub(crate) mod harness;
#[cfg(test)]
mod legacy_model_switch_tests;
#[cfg(test)]
mod native_subagents_loop_tests;
#[cfg(test)]
mod native_subagents_tests;
#[cfg(test)]
mod orchestrated_cards_tests;
#[cfg(test)]
mod orchestrated_origin_tests;
#[cfg(test)]
pub(crate) mod real_loop_tests;

pub(crate) use history::*;
pub use reopen::*;
pub use spawn_error::*;
pub use timeouts::*;
pub(crate) use worktree_branch::*;

/// How long to wait for the agent to answer `initialize` before treating the
/// spawn as failed (and tearing the child down). Slow-starting agents get
/// more; see [`initialize_timeout`].
const INIT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long to wait for `session/new` before returning an error to the caller.
///
/// 60s accommodates agents whose `session/new` handler fetches a model list
/// from a remote service on a cold start (e.g. `pi-acp`, which can exceed the
/// former 30s budget on first launch). Overridable for diagnostics via
/// [`session_new_timeout`].
const SESSION_NEW_TIMEOUT: Duration = Duration::from_secs(60);
/// How long to wait for `session/load` / `session/resume` before returning an
/// error to the caller. Without a bound, a wedged agent parks the renderer's
/// "reconnecting" state forever (the reopened chat can never recover). 60s
/// matches the `session/new` budget: a load replays the full conversation and
/// can legitimately take a while on large histories.
const SESSION_REOPEN_TIMEOUT: Duration = Duration::from_secs(60);
/// How long to wait, after `session/cancel`, for the agent to honor the cancel
/// and reply to the in-flight prompt before we forcibly resolve the turn.
const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// Upper bound on joining a driver thread during `kill`/`kill_all`, so app exit
/// can never hang on a wedged agent.
const JOIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Stable error-code prefix for issue #837's split-brain guard: `resume_session`
/// (and `load_session`) on a session whose owning live agent still has a turn
/// in flight. Conservative rejection — the caller may retry once the original
/// turn completes, or transfer ownership explicitly after stopping the old
/// agent. Renderers and the WS layer prefix-match this string.
pub const ACP_SESSION_OWNED_BY_OTHER: &str = "ACP_SESSION_OWNED_BY_OTHER";

/// Outcome of creating a new session, returned to the command caller.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSessionOutcome {
    pub session_id: SessionId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modes: Option<agent_client_protocol::schema::v1::SessionModeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<SessionModelState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_options: Option<Vec<SessionConfigOption>>,
    /// Canonical quick-chat folder. Absent for a project chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip)]
    pub antigravity_tier: Option<String>,
    /// The live agent that actually carries the new session. A bot session
    /// may be routed to a dedicated host-managed bot process rather than the
    /// agent id the caller passed in; callers must use this id for follow-up
    /// permissions, prompts and release.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<AgentId>,
    /// The authoritative per-session routing binding the host committed for
    /// this new session (when it was created through a route decision). The
    /// renderer mirrors this record locally without a second IPC write.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_binding: Option<crate::routing::SessionActiveBinding>,
}

/// Trusted server-side context attached to durable session registration.
#[derive(Debug, Clone, Default)]
pub struct SessionCreationContext {
    pub project_id: Option<String>,
    pub ephemeral: bool,
    /// When set on an ephemeral session, the host still injects the plan-MCP
    /// server (normally skipped for ephemeral one-shots) so the session can be
    /// promoted to a durable chat later via `promote_session` without losing
    /// the plan tool. Meaningless for non-ephemeral sessions (always injected).
    pub promotable: bool,
    /// A one-shot model-query session: the caller releases it right after the
    /// result (`release_one_shot_session`); the reaper enforces the fallback
    /// timeout if that call never arrives. Only meaningful with `ephemeral`.
    pub one_shot_query: bool,
    /// Route binding resolved at create time for an ephemeral session. Kept
    /// only in the driver's in-memory ephemeral metadata and persisted
    /// atomically by `promote_session` (Item #264 P1-3); never written to
    /// `SessionBindings` while the session is ephemeral.
    pub ephemeral_binding: Option<crate::routing::SessionActiveBinding>,
    /// Set by the subagent orchestrator: this session is an orchestrated
    /// child, routed under the chat named by the origin. The driver seeds
    /// the child route from it inside `session/new`, so the child's
    /// permission requests, questions and transcript surface in the chat.
    /// The host injects the `troupe` MCP server for such a session (it may
    /// recurse while the engine's depth setting allows).
    pub child_origin: Option<ChildOrigin>,
    /// Worktree path the agent runs in (CAP-3). When set, the durable record
    /// carries it so relaunch reattaches without a second `git worktree add`
    /// and the chat indicator (CAP-6) survives reload. State isolation still
    /// keys on `cwd` (the worktree path) — this field is for the indicator +
    /// deleted-worktree fallback only.
    pub worktree_path: Option<String>,
    /// Worktree branch (`chat/{id}`) — paired with `worktree_path`.
    pub worktree_branch: Option<String>,
    /// Extra absolute workspace roots. Applied only when the agent advertises
    /// `additionalDirectories`.
    pub additional_directories: Vec<String>,
    /// The client `commandId` of the creating request, stamped on the durable
    /// record so a resend finds the session after ledger eviction or a host
    /// restart. Ephemeral sessions are live-only and carry no durable stamp.
    pub command_id: Option<String>,
    /// How the host answers an ephemeral session's permission requests.
    /// `None` cancels every request.
    pub tool_allowlist: Option<crate::acp::session::ToolAllowlist>,
    /// Set when this session is a quick chat. The value is the host-minted
    /// folder id. The client does not choose it.
    pub quick_chat_id: Option<String>,
    /// The chat whose agent started this one (`start_chat`).
    pub started_by: Option<String>,
    /// The bot this session runs as: its compiled standing instructions and
    /// where its memory lives. `None` for an unbound chat.
    pub bot: Option<crate::bots::SessionPackage>,
    /// Whether this bot session is a background task (mcp-off isolated
    /// process) rather than the bot's foreground chat process. Independent of
    /// [`Self::ephemeral`]: durability and process isolation are separate axes.
    pub bot_background: bool,
    /// True when this session is that bot's home chat, the row its tree lists
    /// first. Meaningless without `bot`.
    pub bot_home: bool,
    /// Home-chat launch transaction id (renderer placeholder id), correlated
    /// with a restart's home reset.
    pub bot_home_txn: Option<String>,
    /// Bot session lifecycle category; `None` is treated as ordinary chat.
    pub bot_session_kind: Option<crate::acp::session_persistence::BotSessionKind>,
    /// Related item/group/run reference, when the session is layered under one.
    pub ref_id: Option<String>,
    /// Millisecond timestamp; non-null means read-only archived.
    pub archived_at: Option<u64>,
    /// Explicit routing-slot account key for this session's bot process
    /// (`provider:<id>`, `claude:<id>`, `codex:<id>`, ...). When set, the
    /// compiled bot package's engine binding is overridden for this session so
    /// the host spawns the correct provider/agent process and credentials.
    pub account_key: Option<String>,
    /// Target model for this session (slot model on a hot switch).
    pub model_id: Option<String>,
    /// Target reasoning-effort level for this session (slot thinking level on
    /// a routed launch or hot switch).
    pub thinking_level: Option<String>,
}

/// Apply a routing-slot target to a compiled bot package (cloned for this
/// session only). Provider API accounts run through the bot's provider
/// channel; OAuth/ACP accounts pin that account on the ACP body. The target
/// base agent config id comes from the routing decision, never from a process
/// UUID.
pub(crate) fn apply_bot_binding_override(
    bot: &mut crate::bots::SessionPackage,
    account_key: &str,
    model_id: Option<&str>,
) {
    let key = account_key.trim();
    if key.is_empty() {
        return;
    }
    bot.engine_binding.account_id = Some(key.to_string());
    if let Some(provider_id) = key.strip_prefix("provider:").map(str::trim) {
        if !provider_id.is_empty() {
            bot.engine_binding.kind = crate::bots::EngineKind::OpenCodeApi;
            bot.engine_binding.provider_id = Some(provider_id.to_string());
        }
    } else if bot.engine_binding.kind == crate::bots::EngineKind::OpenCodeApi {
        bot.engine_binding.kind = crate::bots::EngineKind::Acp;
        bot.engine_binding.provider_id = None;
    }
    if let Some(model) = model_id.map(str::trim).filter(|model| !model.is_empty()) {
        bot.engine_binding.model = Some(model.to_string());
    }
}

/// Where an orchestrated child session renders: every id the child's route
/// needs, supplied by the engine (no parent walk on the driver).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildOrigin {
    /// The chat the child renders in (never itself a child session).
    pub root_session_id: String,
    /// The session that spawned the child: the chat, or another child.
    pub parent_session_id: String,
    /// The dispatch of the run that spawned this one (nested runs).
    pub parent_dispatch_id: Option<String>,
    /// This run's dispatch tool call id, `termul-subagent:<run id>`.
    pub dispatch_id: String,
    /// 1 = the chat's agent spawned the run directly.
    pub depth: u8,
    /// The user's profile for this run allows every tool: the host answers
    /// the child's own permission requests with their allow-once option
    /// instead of asking in the chat. Never set from an agent's input.
    pub auto_approve: bool,
}

/// Optional strict commit attached to `promote_session`: the host registration
/// lock atomically commits the new bot Home pin, the session binding and the
/// agent-switch relation (marker + `continued_from`). Any failure leaves the
/// old Home/binding untouched and the ephemeral session un-promoted.
#[derive(Debug, Clone, Default)]
pub struct PromoteCommit {
    /// Override the create-time bot-home flag (`Some(true)` claims home).
    pub bot_home: Option<bool>,
    /// Session active binding persisted in the same host transaction.
    pub binding: Option<crate::routing::SessionActiveBinding>,
    /// Agent-switch marker written on the SOURCE session and mirrored as the
    /// new session's `continued_from` edge.
    pub switch_record: Option<crate::acp::session_persistence::AgentSwitchRecord>,
}

/// Commands sent from Tauri command handlers to an agent's driver thread.
///
/// Every variant that expects a result carries a `oneshot::Sender`; the driver
/// thread fulfills it after performing the protocol exchange. All payloads are
/// `Send`, so the awaiting command future stays `Send`.
///
/// `NewSession` carries the routing-extended `SessionPackage` (Item 222), which
/// nudges this enum just over clippy's size-difference threshold; it lives on a
/// single in-flight command, so the variant size is not a hot-path concern.
#[allow(clippy::large_enum_variant)]
enum AcpCommand {
    NewSession {
        cwd: String,
        mcp_servers: Vec<McpServer>,
        stable_agent_namespace: Option<String>,
        runtime_agent_id: String,
        project_id: Option<String>,
        ephemeral: bool,
        /// One-shot model-query fallback policy (see [`SessionCreationContext`]).
        one_shot_query: bool,
        /// Temporary route binding for an ephemeral session (memory only).
        ephemeral_binding: Option<crate::routing::SessionActiveBinding>,
        /// Canonical real account this process/session actually carries. The
        /// driver remembers it for an ephemeral session so a later promote can
        /// verify the commit binding against the real carrier.
        account_key: Option<String>,
        child_origin: Option<ChildOrigin>,
        worktree_path: Option<String>,
        worktree_branch: Option<String>,
        additional_directories: Vec<PathBuf>,
        command_id: Option<String>,
        tool_allowlist: Option<crate::acp::session::ToolAllowlist>,
        quick_chat_id: Option<String>,
        started_by: Option<String>,
        /// The bot this session runs as, if any.
        bot: Option<crate::bots::SessionPackage>,
        /// The session is that bot's home chat.
        bot_home: bool,
        /// Home-chat launch transaction id (renderer placeholder id).
        bot_home_txn: Option<String>,
        /// Bot session lifecycle category, when layered.
        bot_session_kind: Option<crate::acp::session_persistence::BotSessionKind>,
        /// Related item/group/run reference, when layered.
        ref_id: Option<String>,
        /// Millisecond timestamp; non-null means read-only archived.
        archived_at: Option<u64>,
        /// The bot's instructions arrived in the process's managed
        /// AGENTS.md, so they must not also be sent ahead of the first turn.
        instructions_in_config: bool,
        reply: oneshot::Sender<Result<NewSessionOutcome, String>>,
    },
    LoadSession {
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<PathBuf>,
        /// `None` keeps the historical reopen (no client MCP list). `Some`
        /// attaches that list plus the host plan server. An empty vec still
        /// attaches the plan server — a reload with no project servers.
        mcp_servers: Option<Vec<McpServer>>,
        /// Record the replayed history as durable records of the session
        /// instead of dropping it (see `import_session_history`).
        import_history: bool,
        /// Set when reloading an orchestrated subagent's private session so the
        /// driver marks it ephemeral and seeds its child route once `session/load`
        /// succeeds (after replayed history is dropped).
        child_origin: Option<ChildOrigin>,
        reply: oneshot::Sender<Result<SessionReopenOutcome, String>>,
    },
    ResumeSession {
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<PathBuf>,
        /// See [`AcpCommand::LoadSession`].
        mcp_servers: Option<Vec<McpServer>>,
        reply: oneshot::Sender<Result<SessionReopenOutcome, String>>,
    },
    DeleteSession {
        session_id: SessionId,
        reply: oneshot::Sender<Result<(), String>>,
    },
    CloseSession {
        session_id: SessionId,
        reply: oneshot::Sender<Result<(), String>>,
    },
    DisposeEphemeralSession {
        session_id: SessionId,
        reply: oneshot::Sender<Result<(), String>>,
    },
    ListSessions {
        cwd: Option<String>,
        cursor: Option<String>,
        reply: oneshot::Sender<Result<ListSessionsResponse, String>>,
    },
    SendPrompt {
        session_id: SessionId,
        content: Vec<ContentBlock>,
        /// Story 1.8 T3.2: optional client turn-id (echoed back on
        /// `prompt_complete` for the renderer's `seenTurnIds` idempotent dedup —
        /// FR11). `None` for desktop/older clients (dedup is a no-op).
        turn_id: Option<String>,
        /// Runs on the driver thread right after `try_begin_turn` succeeds and
        /// before the turn task is spawned (see [`PromptAcceptHook`]).
        on_accept: Option<PromptAcceptHook>,
        /// Resolves after the driver has claimed the session turn and
        /// registered its completion task. Callers can then process a
        /// following cancellation without racing prompt startup.
        accepted: oneshot::Sender<Result<(), String>>,
        reply: oneshot::Sender<Result<StopReason, String>>,
    },
    CancelPrompt {
        session_id: SessionId,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Stop one subagent of chat `root_session_id` (`session/cancel` for its
    /// child session when the agent offers it).
    StopSubagent {
        root_session_id: String,
        subagent_id: String,
        reply: oneshot::Sender<
            Result<
                crate::acp::subagents::StopSubagentOutcome,
                crate::acp::subagents::StopSubagentError,
            >,
        >,
    },
    /// Upsert an orchestrated subagent's record into the chat it renders in
    /// and deliver its card (announce, change, resume, or settle + result).
    /// Sent by the orchestrator engine to the chat's agent driver; registers
    /// no route.
    UpsertSubagent {
        record: crate::acp::subagents::Subagent,
        /// The settle result text, when this is the settle card.
        content: Option<String>,
        /// True only for an explicit resume (`subagent_send` on an idle run),
        /// which intentionally transitions `Idle -> Running`. Normal change
        /// cards leave this false so a late pre-settle card cannot undo settle.
        allow_resume: bool,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Session ids whose workspace roots are registered on this agent's
    /// driver — the authoritative "which live agent owns which session" set
    /// (issue #837: `list_agents` payload extension). A session id appears
    /// here exactly when `OwnsSession` for it would answer `true`.
    SessionIds {
        reply: oneshot::Sender<Result<Vec<String>, String>>,
    },
    /// Session ids the agent works in outside a prompt turn now
    /// (`session::unprompted`).
    WorkingSessionIds {
        reply: oneshot::Sender<Result<Vec<String>, String>>,
    },
    /// The commands the agent left running, per owned session that lists any
    /// (`session::background_commands`).
    BackgroundCommands {
        reply: oneshot::Sender<Result<crate::acp::session::BackgroundCommandsSnapshot, String>>,
    },
    /// The canonical workspace root of every session registered on this
    /// agent's driver (`(session id, root)`), for the destructive-operation
    /// guard.
    SessionRoots {
        reply: oneshot::Sender<Result<Vec<(String, PathBuf)>, String>>,
    },
    OwnsSession {
        session_id: SessionId,
        reply: oneshot::Sender<Result<bool, String>>,
    },
    IsEphemeralSession {
        session_id: SessionId,
        reply: oneshot::Sender<Result<bool, String>>,
    },
    /// Promote a backend-ephemeral session to durable: register the
    /// persistence metadata captured at `session/new` and clear the ephemeral
    /// mark. Idempotent for already-durable sessions; unknown sessions error.
    PromoteSession {
        session_id: SessionId,
        /// Home-chat launch transaction id supplied at promotion (overrides
        /// the create-time one when present).
        bot_home_txn: Option<String>,
        /// Strict hot-switch commit (home + binding + switch relation).
        commit: Option<PromoteCommit>,
        bindings: Option<crate::routing::SessionBindings>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    IsTurnActive {
        session_id: SessionId,
        reply: oneshot::Sender<Result<bool, String>>,
    },
    /// Report the activity evidence the idle reaper reads (see
    /// [`crate::acp::AgentActivity`]).
    ActivityProbe {
        reply: oneshot::Sender<Result<crate::acp::AgentActivity, String>>,
    },
    WaitTurnIdle {
        session_id: SessionId,
        reply: oneshot::Sender<Result<(), String>>,
    },
    SetMode {
        session_id: SessionId,
        mode_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Enable/disable the host-level full-access auto-approval switch for a
    /// session (works for engines without a native bypass mode).
    SetSessionFullAccess {
        session_id: SessionId,
        enabled: bool,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Read the session's authoritative permission DTO from `DriverState`.
    SessionPermission {
        session_id: SessionId,
        reply: oneshot::Sender<Result<crate::acp::session::SessionPermissionDto, String>>,
    },
    /// Read the native modes the engine advertised for a session.
    SessionAdvertisedModes {
        session_id: SessionId,
        reply: oneshot::Sender<Result<Vec<String>, String>>,
    },
    SetModel {
        session_id: SessionId,
        model_id: String,
        reply: oneshot::Sender<Result<SessionModelUpdate, String>>,
    },
    SetConfigOption {
        session_id: SessionId,
        config_id: String,
        value: ConfigOptionValue,
        reply: oneshot::Sender<Result<Option<Vec<SessionConfigOption>>, String>>,
    },
    RespondPermission {
        request_id: String,
        outcome: RequestPermissionOutcome,
        reply: oneshot::Sender<Result<(), String>>,
    },
    AnswerQuestion {
        question_id: String,
        values: Option<Vec<String>>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Run the ACP `authenticate` method with the given method id.
    Authenticate {
        method_id: String,
        credential: Option<AuthCredential>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Logout {
        reply: oneshot::Sender<Result<(), String>>,
    },
    RespondElicitation {
        request_id: String,
        action: String,
        content: Option<serde_json::Map<String, Value>>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Ask the driver thread to wind down its connection and exit.
    Shutdown,
}

pub(crate) struct StartedPrompt {
    completion: oneshot::Receiver<Result<StopReason, String>>,
}

/// Result of a successful `initialize` handshake, carried back to the spawning
/// task: the negotiated capabilities plus every advertised authentication
/// method (opaque `id`/`name`/optional `description`). The renderer needs the
/// full method metadata to present a Sign-in action and call
/// `authenticate(methodId)` before `session/new`.
struct InitOutcome {
    capabilities: AgentCapabilities,
    auth_methods: Vec<AuthMethodInfo>,
    /// OS process id of the spawned agent child (0 when the platform could not
    /// report one), logged on the spawn boundary for process-ownership triage.
    pid: u32,
}

/// Authoritative spawn result returned by [`AcpManager::spawn`] and mirrored
/// verbatim by the WS `spawn_agent` handler (CAP-4: metadata delivery cannot depend on a session
/// subscription that does not yet exist). Carries everything the renderer needs
/// to populate the store synchronously: the negotiated capabilities, advertised
/// auth methods, host-auth readiness, and stable namespace. The
/// `acp:agent_spawned` event is still emitted for observers but is no longer the
/// source of truth — the spawn response is. Serialized camelCase on the wire
/// (the `WsReply` payload every carrier shares).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnOutcome {
    pub agent_id: AgentId,
    pub capabilities: AgentCapabilities,
    /// Every authentication method the agent advertised at `initialize`. Always
    /// serialized (as `[]` when empty) so the renderer sees a stable field.
    pub auth_methods: Vec<AuthMethodInfo>,
    /// True only when the host validated and prepared authentication for its
    /// managed Claude ACP installation before starting the agent.
    pub host_auth_ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stable_namespace: Option<String>,
}

/// Host-boundary spawn log line: includes the child process id (for ownership
/// triage when several agents/spawns share a workspace) and the host pid.
fn spawn_log_message(
    agent_id: &AgentId,
    pid: u32,
    ppid: u32,
    host_auth_ready: bool,
    auth_method_ids: &[&str],
) -> String {
    format!(
        "[acp] agent {agent_id} spawned (pid={pid}, ppid={ppid}, host_auth_ready={host_auth_ready}, auth_methods={auth_method_ids:?})"
    )
}

/// What a spawn opens: the Project selects the Claude and Codex Account, and
/// the chat the agent is started for can select its own Account. `account_key`
/// carries an explicit routing-slot account key (`claude:<id>`, `codex:<id>`,
/// `antigravity:<id>`, `commandcode:<id>`) for a bot task bound to that real
/// account.
#[derive(Debug, Clone, Default)]
pub struct SpawnScope {
    pub project_id: Option<String>,
    pub chat: crate::acp::claude_agent::LaunchChat,
    pub account_key: Option<String>,
}

impl SpawnScope {
    /// The `LaunchChat` a provider should open for this scope: an explicit
    /// `<provider>:<account>` key pins that provider, otherwise the scope's
    /// chat choice stands.
    #[must_use]
    pub fn chat_for_provider(&self, provider: &str) -> crate::acp::claude_agent::LaunchChat {
        if let Some(account_id) = self
            .account_key
            .as_deref()
            .and_then(|key| key.trim().strip_prefix(&format!("{provider}:")))
            .filter(|id| !id.is_empty())
        {
            return crate::acp::claude_agent::LaunchChat::New {
                account_id: account_id.to_string(),
            };
        }
        self.chat.clone()
    }

    /// The explicit Command Code account id, when the slot names one.
    #[must_use]
    pub fn commandcode_account_id(&self) -> Option<&str> {
        self.account_key
            .as_deref()
            .and_then(|key| key.trim().strip_prefix("commandcode:"))
            .map(str::trim)
            .filter(|id| !id.is_empty())
    }
}

/// Identity-rich summary of a live agent (CAP-11). Returned by the WS
/// `list_agents` handler so
/// clients can render/agent-route without a second lookup. `configId` and
/// `namespace` are omitted when absent (`skip_serializing_if`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSummary {
    pub id: AgentId,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    pub capabilities: AgentCapabilities,
    /// Session ids whose workspace roots are registered on this agent's
    /// driver — the authoritative ownership set (issue #837). Always
    /// serialized (as `[]` when the agent owns no session) so web clients can
    /// answer "which live agent owns this session" from the `list_agents`
    /// reply alone, without a per-agent round-trip.
    pub owns_session: Vec<String>,
    /// Owned sessions the agent works in outside a prompt turn now, so a
    /// client that opens one later shows it busy. Always serialized.
    pub working_sessions: Vec<String>,
    /// The commands the agent left running, by owned session, so a client
    /// that opens the chat later lists them. Always serialized.
    pub background_commands: crate::acp::session::BackgroundCommandsSnapshot,
    /// The `commandId` of the `spawn_agent` that created this agent. In-process
    /// only: never serialized to clients.
    #[serde(skip)]
    pub command_id: Option<String>,
}

/// Test-only record of what the idle reaper did to a fake agent (issue #837
/// reaper tests): the sessions disposed before the stop, and whether the
/// driver observed the `Shutdown` command.
#[cfg(test)]
pub(crate) struct ReapRecord {
    pub disposed: parking_lot::Mutex<Vec<String>>,
    pub shut_down: parking_lot::Mutex<bool>,
    /// What the fake driver answers to an activity probe; tests edit it.
    pub activity: parking_lot::Mutex<crate::acp::AgentActivity>,
    /// Probes answered so far.
    pub probes: parking_lot::Mutex<usize>,
    /// When `Some(n)`, a turn begins as the n-th probe is answered (that
    /// answer already reports it), modelling activity landing mid-sweep.
    pub turn_begins_at_probe: parking_lot::Mutex<Option<usize>>,
    /// When `Some(n)`, the activity stamp advances as the n-th probe is
    /// answered without adding turn/ticket evidence, modelling a fresh update
    /// landing between the first probe and the pre-stop re-probe.
    pub touch_at_probe: parking_lot::Mutex<Option<usize>>,
}

/// Registry entry for a live agent.
struct AgentEntry {
    command_tx: mpsc::UnboundedSender<AcpCommand>,
    capabilities: AgentCapabilities,
    stable_namespace: Option<String>,
    /// Human-readable agent name + stable config identity captured from the
    /// spawn-time [`AgentConfig`] (surfaced by [`AcpManager::list_agent_summaries`]).
    name: String,
    config_id: Option<String>,
    join_handle: Option<JoinHandle<()>>,
    /// Why the host is stopping this agent, set before the driver is asked to
    /// shut down. The driver thread's teardown reads it to choose the events
    /// every sink receives (see [`ExitSignal`]).
    exit: Arc<ExitSignal>,
    /// The spawn's `commandId` and handshake facts (see [`SpawnStamp`]).
    stamp: SpawnStamp,
}

/// What a spawn stamps on its agent: the client `commandId` (a resent
/// `spawn_agent` finds the live agent by it) plus the handshake facts a
/// resend needs to rebuild the original [`SpawnOutcome`]. Carries no config,
/// env or credential.
#[derive(Debug, Clone, Default)]
struct SpawnStamp {
    command_id: Option<String>,
    auth_methods: Vec<AuthMethodInfo>,
    host_auth_ready: bool,
}

/// Manages all ACP agents, mirroring the `PtyManager` ownership pattern.
///
/// # AppHandle coupling (Story 1.1 / architecture D2)
///
/// `AcpManager` is **transport-neutral**: it holds `Vec<Arc<dyn EventSink>>`
/// and fans every `acp:*` event out through them. It does NOT hold a Tauri
/// `AppHandle`. The desktop app and the standalone `termul-server` binary both
/// construct it with a `WsRelaySink`-backed sink list (see `lib.rs`,
/// `server_main.rs`).
///
/// No code under `src-tauri/src/acp/` may call `app.emit("acp:..")` directly
/// (AC7); all emission goes through [`events::fan_out`] against `self.sinks`.
pub struct AcpManager {
    sinks: Vec<Arc<dyn EventSink>>,
    agents: Arc<Mutex<HashMap<AgentId, AgentEntry>>>,
    /// One OpenCode overlay per live bot process: the guard's lifetime is the
    /// process's, so the generated config and the key it holds are removed when
    /// the agent is detached.
    bot_overlays: BotOverlays,
    /// One live provider-bound non-OpenCode bot process per provider+body+bot:
    /// reused only for the same key and kept apart from default OAuth agents.
    provider_agents: ProviderAgents,
    /// Set by `kill_all_checked` under the `agents` lock before the map is
    /// drained; checked by `spawn_with_sinks` under the same lock at the
    /// insertion point so a spawn that finished initializing after the drain
    /// cannot register a driver `kill_all_checked` will never stop or join
    /// (its session writer would also outlive `shutdown_persistence` without
    /// a closed status). Mirrors the persistence-side `process_shutdown`
    /// flag so the gate also applies when persistence is absent.
    process_shutdown: AtomicBool,
    persistence: Option<Arc<SessionPersistence>>,
    /// Host-injected `troupe` MCP server (exposes the `plan` tool; one shared TCP listener across
    /// all sessions, started EAGERLY in the constructor so the first
    /// `new_session_with_context` doesn't block a Tokio worker thread on the
    /// bind + port-publish handshake). Injects a self-spawned stdio child
    /// into every non-ephemeral session's `mcp_servers`; the child forwards
    /// `plan` calls back here, and `host_mcp::emit_plan_update` emits a
    /// synthetic `acp:plan_update` so the existing renderer `PlanPanel`
    /// renders it. See `host_mcp::mod` + the spec
    /// `spec-acp-host-todo-plan-tool.md`.
    host_plan_server: Arc<crate::acp::host_mcp::parent::HostPlanServer>,
    /// Host-wide Claude auth and managed-install identity. Only the verified
    /// host-installed Claude entrypoint can receive its keychain credential.
    claude_agent: Arc<crate::acp::claude_agent::ClaudeAgentService>,
    /// Host-wide Codex Account homes. Only `acp-registry:codex-acp` receives
    /// a `CODEX_HOME`. Test managers leave this inactive.
    codex_agent: Arc<crate::acp::codex_agent::CodexAgentService>,
    /// Host-wide Antigravity Account homes. Only
    /// `acp-registry:antigravity-acp` receives a `GEMINI_HOME`. Test managers
    /// leave this inactive.
    antigravity_agent: Arc<crate::acp::antigravity_agent::AntigravityAgentService>,
    /// Host-owned ACP install service. Used to prepare the pinned Codex ACP
    /// adapter before an agent spawn (never inside `initialize`) and to scope
    /// npx cache recovery to Trellis's own cache directory.
    acp_install: Option<Arc<crate::acp::install::AcpInstallService>>,
    launches: Mutex<HashMap<AgentId, AgentLaunch>>,
    /// Host session-binding store used by the atomic hot-switch commit.
    /// `None` lets the manager derive it from the persistence root's parent
    /// (desktop/server/test harness app-data dir).
    session_bindings: Option<crate::routing::SessionBindings>,
    recipes: Mutex<HashMap<SessionId, LaunchRecipe>>,
    /// Chats whose launch recipe must survive an idle reap. Both the Claude
    /// and the Codex limit supervisors hold a chat here while it waits for
    /// its limit to reset, and release it when that wait ends.
    kept_recipes: Mutex<std::collections::HashSet<String>>,
    claude_limit: std::sync::OnceLock<crate::acp::claude_limit::ClaudeLimitHandle>,
    codex_limit: std::sync::OnceLock<crate::acp::codex_limit::CodexLimitHandle>,
    antigravity_limit: std::sync::OnceLock<crate::acp::antigravity_limit::AntigravityLimitHandle>,
    reopen_gates: Arc<reopen_gate::ReopenGates>,
    /// The orchestrator's view of the runs each agent parents (issue #2222).
    /// Weak: the engine owns an `Arc` of this manager.
    parent_activity: Mutex<Option<std::sync::Weak<dyn ParentActivitySource>>>,
    /// Main-canvas focus and user-presence state for the idle reaper (see
    /// `web::agent_reaper` and `focus.rs`). Pure in-memory hint.
    focus: Mutex<focus::FocusState>,
    /// Throttle clock for the conservative orphan-binding disk scan (first
    /// sweep after startup runs once; later scans are spaced independently of
    /// the reaper's short deadline wakes).
    orphan_binding_cleanup_last: Mutex<Option<std::time::Instant>>,
    /// Which live agent each known session belongs to (launch recipes and
    /// test fixtures), so a focus switch resolves the old agent synchronously.
    session_agents: Mutex<HashMap<SessionId, AgentId>>,
    /// Lock-protected snapshot of session full-access state shared with the
    /// Comu host for synchronous permission inheritance checks.
    session_access: Arc<crate::acp::session::SessionAccessRegistry>,
}

impl AcpManager {
    /// Loopback port of the in-process host tool listener the agents' MCP
    /// children connect to.
    #[must_use]
    pub fn host_plan_server_port(&self) -> u16 {
        self.host_plan_server.port()
    }

    /// Test seam: plan-MCP tokens still bound to one session.
    #[cfg(test)]
    pub(crate) fn plan_tokens_bound_to_for_test(&self, session_id: &str) -> Vec<String> {
        self.host_plan_server.tokens_bound_to(session_id)
    }

    /// Create a new manager that fans `acp:*` events out to the given sinks.
    ///
    /// Pass a `WsRelaySink`-backed list (the desktop app and the headless
    /// `termul-server` binary both do). An empty `vec![]` is legal (used by unit tests that only
    /// exercise the command channel) — `fan_out` over zero sinks is a no-op.
    #[must_use]
    pub fn new(sinks: Vec<Arc<dyn EventSink>>) -> Self {
        Self::with_claude_agent(
            sinks,
            Arc::new(crate::acp::claude_agent::ClaudeAgentService::without_host_state()),
        )
    }

    /// Create a manager that uses the host-wide Claude auth store and managed
    /// install root. Used by desktop and standalone server; browser sessions
    /// share this manager and can use the credentials but cannot manage them.
    #[must_use]
    pub fn with_claude_agent(
        sinks: Vec<Arc<dyn EventSink>>,
        claude_agent: Arc<crate::acp::claude_agent::ClaudeAgentService>,
    ) -> Self {
        #[cfg(unix)]
        let _ = crate::acp::browser_shim::host_shim_dir();
        let host_plan_server =
            crate::acp::host_mcp::parent::HostPlanServer::start(sinks.clone(), None);
        Self {
            sinks,
            agents: Arc::new(Mutex::new(HashMap::new())),
            bot_overlays: BotOverlays::default(),
            provider_agents: ProviderAgents::default(),
            process_shutdown: AtomicBool::new(false),
            persistence: None,
            host_plan_server,
            claude_agent,
            codex_agent: Arc::new(crate::acp::codex_agent::CodexAgentService::without_host_state()),
            antigravity_agent: Arc::new(
                crate::acp::antigravity_agent::AntigravityAgentService::without_host_state(),
            ),
            acp_install: None,
            launches: Mutex::new(HashMap::new()),
            session_bindings: None,
            recipes: Mutex::new(HashMap::new()),
            kept_recipes: Mutex::new(std::collections::HashSet::new()),
            claude_limit: std::sync::OnceLock::new(),
            codex_limit: std::sync::OnceLock::new(),
            antigravity_limit: std::sync::OnceLock::new(),
            reopen_gates: Arc::default(),
            parent_activity: Mutex::new(None),
            focus: Mutex::new(focus::FocusState::default()),
            orphan_binding_cleanup_last: Mutex::new(None),
            session_agents: Mutex::new(HashMap::new()),
            session_access: Arc::new(crate::acp::session::SessionAccessRegistry::default()),
        }
    }

    /// [`with_claude_agent`](Self::with_claude_agent) plus the host Codex
    /// Account service. Desktop and `troupe-server` pass both.
    #[must_use]
    pub fn with_host_agents(
        sinks: Vec<Arc<dyn EventSink>>,
        claude_agent: Arc<crate::acp::claude_agent::ClaudeAgentService>,
        codex_agent: Arc<crate::acp::codex_agent::CodexAgentService>,
    ) -> Self {
        let mut manager = Self::with_claude_agent(sinks, claude_agent);
        manager.codex_agent = codex_agent;
        manager
    }

    /// Create the standalone manager sharing one durable store with the relay.
    #[must_use]
    pub fn with_persistence(
        sinks: Vec<Arc<dyn EventSink>>,
        persistence: Arc<SessionPersistence>,
    ) -> Self {
        Self::with_persistence_and_claude_agent(
            sinks,
            persistence,
            Arc::new(crate::acp::claude_agent::ClaudeAgentService::without_host_state()),
        )
    }

    /// Create the standalone manager with durable event storage and the shared
    /// host Claude auth/install state.
    #[must_use]
    pub fn with_persistence_and_claude_agent(
        sinks: Vec<Arc<dyn EventSink>>,
        persistence: Arc<SessionPersistence>,
        claude_agent: Arc<crate::acp::claude_agent::ClaudeAgentService>,
    ) -> Self {
        // Host start: claim this process's browser-shim dir and sweep the dirs
        // that killed hosts left behind. `with_claude_agent` does the same for
        // a desktop host whose session store failed to open.
        #[cfg(unix)]
        let _ = crate::acp::browser_shim::host_shim_dir();
        let host_plan_server = crate::acp::host_mcp::parent::HostPlanServer::start(
            sinks.clone(),
            Some(Arc::clone(&persistence)),
        );
        Self {
            sinks,
            agents: Arc::new(Mutex::new(HashMap::new())),
            bot_overlays: BotOverlays::default(),
            provider_agents: ProviderAgents::default(),
            process_shutdown: AtomicBool::new(false),
            persistence: Some(persistence),
            host_plan_server,
            claude_agent,
            codex_agent: Arc::new(crate::acp::codex_agent::CodexAgentService::without_host_state()),
            antigravity_agent: Arc::new(
                crate::acp::antigravity_agent::AntigravityAgentService::without_host_state(),
            ),
            acp_install: None,
            launches: Mutex::new(HashMap::new()),
            session_bindings: None,
            recipes: Mutex::new(HashMap::new()),
            kept_recipes: Mutex::new(std::collections::HashSet::new()),
            claude_limit: std::sync::OnceLock::new(),
            codex_limit: std::sync::OnceLock::new(),
            antigravity_limit: std::sync::OnceLock::new(),
            reopen_gates: Arc::default(),
            parent_activity: Mutex::new(None),
            focus: Mutex::new(focus::FocusState::default()),
            orphan_binding_cleanup_last: Mutex::new(None),
            session_agents: Mutex::new(HashMap::new()),
            session_access: Arc::new(crate::acp::session::SessionAccessRegistry::default()),
        }
    }

    /// Use an explicit host session-binding store for atomic commits.
    #[must_use]
    pub fn with_session_bindings(
        mut self,
        session_bindings: crate::routing::SessionBindings,
    ) -> Self {
        self.session_bindings = Some(session_bindings);
        self
    }

    /// [`with_persistence_and_claude_agent`](Self::with_persistence_and_claude_agent)
    /// plus the host Codex Account service.
    #[must_use]
    pub fn with_persistence_and_host_agents(
        sinks: Vec<Arc<dyn EventSink>>,
        persistence: Arc<SessionPersistence>,
        claude_agent: Arc<crate::acp::claude_agent::ClaudeAgentService>,
        codex_agent: Arc<crate::acp::codex_agent::CodexAgentService>,
    ) -> Self {
        let mut manager = Self::with_persistence_and_claude_agent(sinks, persistence, claude_agent);
        manager.codex_agent = codex_agent;
        manager
    }

    /// Use the host Antigravity Account service. Desktop and `troupe-server`
    /// chain this after [`with_host_agents`](Self::with_host_agents) or
    /// [`with_persistence_and_host_agents`](Self::with_persistence_and_host_agents).
    #[must_use]
    pub fn with_antigravity_agent(
        mut self,
        antigravity_agent: Arc<crate::acp::antigravity_agent::AntigravityAgentService>,
    ) -> Self {
        self.antigravity_agent = antigravity_agent;
        self
    }

    /// Test seam: install host-managed Codex/Antigravity services (backed by
    /// test probes over real account stores) so `prepare_spawn_config` can be
    /// exercised end to end without external CLI probes.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn with_test_host_account_agents(
        mut self,
        codex_agent: Arc<crate::acp::codex_agent::CodexAgentService>,
        antigravity_agent: Arc<crate::acp::antigravity_agent::AntigravityAgentService>,
    ) -> Self {
        self.codex_agent = codex_agent;
        self.antigravity_agent = antigravity_agent;
        self
    }

    /// Use the host-owned ACP install service for fixed-version adapter
    /// preparation and app-owned npx cache recovery.
    #[must_use]
    pub fn with_acp_install(
        mut self,
        acp_install: Arc<crate::acp::install::AcpInstallService>,
    ) -> Self {
        self.acp_install = Some(acp_install);
        self
    }

    /// Set or clear the host-owned ACP install service (for constructor chains
    /// where the service is optional, such as degraded startup).
    #[must_use]
    pub fn with_optional_acp_install(
        mut self,
        acp_install: Option<Arc<crate::acp::install::AcpInstallService>>,
    ) -> Self {
        self.acp_install = acp_install;
        self
    }

    #[must_use]
    pub fn persistence(&self) -> Option<Arc<SessionPersistence>> {
        self.persistence.clone()
    }

    /// The canvas call router renderers report their mounts and replies to.
    #[must_use]
    pub fn canvas_router(&self) -> Arc<crate::acp::host_mcp::canvas::CanvasRouter> {
        self.host_plan_server.canvas_router()
    }
    /// Host-authored durable agent-switch marker (CAP-2): the relay numbers,
    /// persists and delivers it through this manager's sinks, then the flush
    /// is the durability boundary. The relay is the only sink on desktop and on
    /// the standalone server.
    pub async fn record_agent_switch(
        &self,
        session_id: String,
        record: AgentSwitchRecord,
    ) -> Result<(), String> {
        let persistence = self
            .persistence
            .as_ref()
            .ok_or_else(|| "session persistence unavailable".to_string())?;
        // The runtime agent id on the event is the OLD session's agent (the
        // marker lands on the old transcript before teardown).
        let agent_id = persistence
            .metadata(&session_id)
            .ok()
            .and_then(|metadata| metadata.runtime_agent_id)
            .map(AgentId)
            .unwrap_or_default();
        record_agent_switch(persistence, &self.sinks, agent_id, session_id, record).await
    }

    /// Rename a worktree's branch by hand (story 16, CAP-5): git rename, rewrite
    /// every session on the worktree (source flips to `user`) and fan out
    /// `worktree_branch_renamed` through this manager's sinks. Shared by the
    /// Tauri command and the write-gated web route; callers own the outcome
    /// log. See [`rename_and_record`].
    pub async fn rename_worktree_branch(
        &self,
        worktree_path: &str,
        old_branch: &str,
        new_branch: &str,
    ) -> Result<(), RenameBranchError> {
        rename_and_record(
            self.persistence.as_deref(),
            &self.sinks,
            worktree_path,
            old_branch,
            new_branch,
            crate::acp::session_persistence::WorktreeBranchSource::User,
        )
        .await
    }

    /// The host's Claude auth and Account service.
    #[must_use]
    pub fn claude_agent(&self) -> &Arc<crate::acp::claude_agent::ClaudeAgentService> {
        &self.claude_agent
    }

    /// The host's Codex Account service.
    #[must_use]
    pub fn codex_agent(&self) -> &Arc<crate::acp::codex_agent::CodexAgentService> {
        &self.codex_agent
    }

    /// The host's Antigravity Account service.
    #[must_use]
    pub fn antigravity_agent(
        &self,
    ) -> &Arc<crate::acp::antigravity_agent::AntigravityAgentService> {
        &self.antigravity_agent
    }

    /// Spawn the Antigravity ACP agent against one Account's home without the
    /// signed-out gate. The client then calls `authenticate` with a Google
    /// sign-in method. `host_auth_ready` is false so that call is not skipped.
    /// A resent `command_id` returns the agent already stamped with it.
    pub async fn spawn_antigravity_sign_in(
        &self,
        mut config: AgentConfig,
        account_id: &str,
        command_id: Option<String>,
    ) -> Result<SpawnOutcome, String> {
        if let Some(command_id) = command_id.as_deref() {
            if let Some(outcome) = self.spawn_outcome_by_command_id(command_id) {
                log::info!(
                    "[antigravity-accounts] sign-in spawn reused the agent for this command"
                );
                return Ok(outcome);
            }
        }
        crate::acp::factory_key::normalize_launch_args(&mut config);
        crate::acp::factory_key::inject(&mut config)?;
        self.antigravity_agent
            .prepare_sign_in_config(&mut config, account_id)
            .await?;
        let lease = self.antigravity_agent.acquire_sign_in_lease(account_id)?;
        self.spawn_with_sinks(config, false, self.sinks.clone(), command_id, vec![lease])
            .await
    }

    /// Spawn the Codex ACP agent against one Account's home without the
    /// signed-out gate. The client then calls `authenticate`. `host_auth_ready`
    /// is false so that call is not skipped. A resent `command_id` returns the
    /// agent already stamped with it.
    pub async fn spawn_codex_sign_in(
        &self,
        mut config: AgentConfig,
        account_id: &str,
        command_id: Option<String>,
    ) -> Result<SpawnOutcome, String> {
        if let Some(command_id) = command_id.as_deref() {
            if let Some(outcome) = self.spawn_outcome_by_command_id(command_id) {
                log::info!("[codex-accounts] sign-in spawn reused the agent for this command");
                return Ok(outcome);
            }
        }
        crate::acp::factory_key::normalize_launch_args(&mut config);
        crate::acp::factory_key::inject(&mut config)?;
        self.codex_agent
            .prepare_sign_in_config(&mut config, account_id)
            .await?;
        self.prepare_codex_adapter(&mut config).await?;
        self.configure_app_npx_cache(&mut config);
        let lease = self.codex_agent.acquire_sign_in_lease(account_id)?;
        self.spawn_with_sinks(config, false, self.sinks.clone(), command_id, vec![lease])
            .await
    }

    /// Spawn an ACP agent: launch the subprocess, complete `initialize`, and
    /// register the agent. Emits `acp:agent_spawned` on success. Returns a
    /// [`SpawnOutcome`] carrying the authoritative capabilities, auth methods,
    /// host-auth readiness, and stable namespace so the renderer can populate the store
    /// synchronously from the response (CAP-4: the spawn response — not the
    /// async event — is the source of truth).
    pub async fn spawn(&self, config: AgentConfig) -> Result<SpawnOutcome, String> {
        self.spawn_with_command_id(config, None, SpawnScope::default())
            .await
    }

    /// [`spawn`](Self::spawn) stamping the client `commandId` on the agent, so
    /// a resent `spawn_agent` finds it ([`Self::spawn_outcome_by_command_id`]).
    /// `scope` selects the Claude Account of a managed Claude agent and the
    /// Codex Account of `acp-registry:codex-acp`. The renderer reuse key
    /// already includes the project id, and the chat id when the agent opens
    /// one chat, and `renewAgentCredentials` bumps the credential epoch after
    /// a project account switch so a warm process is not reused.
    pub async fn spawn_with_command_id(
        &self,
        mut config: AgentConfig,
        command_id: Option<String>,
        mut scope: SpawnScope,
    ) -> Result<SpawnOutcome, String> {
        self.canonicalize_spawn_scope_account_key(&mut scope).await;
        let launch_config = config.clone();
        let launch_project_id = scope.project_id.clone();
        let launch_account_key = scope.account_key.clone();
        // Headless test harness: configs named `harness-agent:<id>` (or a
        // registered process/factory config identity) resolve to an in-process
        // fake agent instead of launching a real subprocess. The launch record
        // is written exactly as for a real spawn, including base/derived config
        // identity and account scope, so tests exercise the same verification.
        #[cfg(any(test, feature = "test-harness"))]
        if let Some(result) = harness::intercept_spawn(self, &config) {
            let outcome = result?;
            self.record_agent_launch(
                &outcome.agent_id,
                AgentLaunch::recorded(
                    launch_config,
                    launch_project_id,
                    launch_account_key,
                    crate::acp::claude_agent::ClaudeLaunchAuth::Unmanaged,
                    crate::acp::codex_agent::CodexLaunchAuth::Unmanaged,
                    crate::acp::antigravity_agent::AntigravityLaunchAuth::Unmanaged,
                ),
            );
            return Ok(outcome);
        }
        let (host_auth_ready, claude, codex, antigravity) =
            self.prepare_spawn_config(&mut config, &scope).await?;
        // A plain OpenCode start picks up the user's enabled API providers
        // through an isolated overlay, merged over their own config file. A bot
        // process already carries its overlay, so this leaves it alone.
        let provider_overlay = self.provider_overlay(&mut config);
        // A damaged app-owned npx cache entry may be repaired and the spawn
        // retried once. Never retry more than once or touch a user cache.
        let mut npx_retried = false;
        let outcome = loop {
            let leases = self.acquire_launch_leases(&claude, &codex, &antigravity)?;
            let attempt = self
                .spawn_with_sinks(
                    config.clone(),
                    host_auth_ready,
                    self.sinks.clone(),
                    command_id.clone(),
                    leases,
                )
                .await;
            match attempt {
                Ok(outcome) => break outcome,
                Err(error)
                    if !npx_retried
                        && self
                            .repair_app_npx_cache_after_failure(&config, &error)
                            .await =>
                {
                    npx_retried = true;
                }
                Err(error) => return Err(error),
            }
        };
        if let Some(overlay) = provider_overlay {
            self.bot_overlays.lock().insert(
                outcome.agent_id.clone(),
                bot_agent::BotEntry {
                    slug: String::new(),
                    key: "opencode-providers".to_string(),
                    account_key: None,
                    _overlay: bot_agent::BotOverlayGuard::OpenCode(overlay),
                },
            );
        }
        self.record_agent_launch(
            &outcome.agent_id,
            AgentLaunch::recorded(
                launch_config,
                launch_project_id,
                launch_account_key,
                claude,
                codex,
                antigravity,
            ),
        );
        Ok(outcome)
    }

    pub fn set_claude_limit(&self, handle: crate::acp::claude_limit::ClaudeLimitHandle) {
        if self.claude_limit.set(handle).is_err() {
            log::warn!("[claude-limit] supervisor already installed; kept the first");
        }
    }

    #[must_use]
    pub fn claude_limit(&self) -> Option<&crate::acp::claude_limit::ClaudeLimitHandle> {
        self.claude_limit.get()
    }

    pub fn set_codex_limit(&self, handle: crate::acp::codex_limit::CodexLimitHandle) {
        if self.codex_limit.set(handle).is_err() {
            log::warn!("[codex-limit] supervisor already installed; kept the first");
        }
    }

    #[must_use]
    pub fn codex_limit(&self) -> Option<&crate::acp::codex_limit::CodexLimitHandle> {
        self.codex_limit.get()
    }

    pub fn set_antigravity_limit(
        &self,
        handle: crate::acp::antigravity_limit::AntigravityLimitHandle,
    ) {
        if self.antigravity_limit.set(handle).is_err() {
            log::warn!("[antigravity-limit] supervisor already installed; kept the first");
        }
    }

    #[must_use]
    pub fn antigravity_limit(
        &self,
    ) -> Option<&crate::acp::antigravity_limit::AntigravityLimitHandle> {
        self.antigravity_limit.get()
    }

    /// Keep or drop the launch recipe of a chat whose agent may be reaped
    /// while it waits, for example for a Codex limit to reset.
    pub fn keep_launch_recipe(&self, session_id: &str, keep: bool) {
        let mut held = self.kept_recipes.lock();
        if keep {
            held.insert(session_id.to_string());
        } else {
            held.remove(session_id);
        }
    }

    /// Hold the chat's recipe only while that recipe is still stored. The
    /// check and the hold use the same locks as [`Self::forget_recipes_without_agent`].
    /// The bool is whether this call added the hold. A refusal must release
    /// only a hold it added, so another supervisor's resume stays protected.
    pub fn keep_present_launch_recipe(
        &self,
        session_id: &SessionId,
    ) -> Option<(LaunchRecipe, bool)> {
        let _agents = self.agents.lock();
        let mut held = self.kept_recipes.lock();
        let recipe = self.recipes.lock().get(session_id).cloned()?;
        let added = held.insert(session_id.0.clone());
        Some((recipe, added))
    }

    /// Serve the `start_chat` and `send_to_chat` host tools with `chats`.
    pub fn set_worker_chats(&self, chats: Arc<crate::acp::worker_chats::WorkerChats>) {
        self.host_plan_server.set_worker_chats(chats);
    }

    /// The sinks every host-spawned agent reaches (the orchestrator's
    /// reroute filter forwards re-addressed child traffic to them).
    pub(crate) fn sinks(&self) -> &[Arc<dyn EventSink>] {
        &self.sinks
    }

    /// [`spawn`](Self::spawn) whose agent fans its events out to `sinks`
    /// only, never to this manager's own sinks (the relay): a headless caller
    /// owns the agent's whole event stream and nothing reaches a renderer.
    pub(crate) async fn spawn_private(
        &self,
        config: AgentConfig,
        project_id: Option<&str>,
        chat: &crate::acp::claude_agent::LaunchChat,
        sinks: Vec<Arc<dyn EventSink>>,
    ) -> Result<SpawnOutcome, String> {
        self.spawn_private_scoped(config, project_id, chat, None, sinks)
            .await
    }

    /// [`spawn_private`](Self::spawn_private) with an explicit routing-slot
    /// account key (used by project-bound bot one-shot sessions).
    pub async fn spawn_private_scoped(
        &self,
        mut config: AgentConfig,
        project_id: Option<&str>,
        chat: &crate::acp::claude_agent::LaunchChat,
        account_key: Option<&str>,
        sinks: Vec<Arc<dyn EventSink>>,
    ) -> Result<SpawnOutcome, String> {
        let mut scope = SpawnScope {
            project_id: project_id.map(str::to_string),
            chat: chat.clone(),
            account_key: account_key.map(str::to_string),
        };
        self.canonicalize_spawn_scope_account_key(&mut scope).await;
        let (host_auth_ready, claude, codex, antigravity) =
            self.prepare_spawn_config(&mut config, &scope).await?;
        let mut npx_retried = false;
        loop {
            let leases = self.acquire_launch_leases(&claude, &codex, &antigravity)?;
            let attempt = self
                .spawn_with_sinks(config.clone(), host_auth_ready, sinks.clone(), None, leases)
                .await;
            match attempt {
                Ok(outcome) => return Ok(outcome),
                Err(error)
                    if !npx_retried
                        && self
                            .repair_app_npx_cache_after_failure(&config, &error)
                            .await =>
                {
                    npx_retried = true;
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Materialize CLI credential files only for the Account this managed
    /// launch runs on; the leases live until the agent driver exits.
    fn acquire_launch_leases(
        &self,
        claude: &crate::acp::claude_agent::ClaudeLaunchAuth,
        codex: &crate::acp::codex_agent::CodexLaunchAuth,
        antigravity: &crate::acp::antigravity_agent::AntigravityLaunchAuth,
    ) -> Result<Vec<crate::acp::cli_credential_lifecycle::CredentialLease>, String> {
        let mut leases = Vec::new();
        if let Some(lease) = self.claude_agent.acquire_launch_lease(claude)? {
            leases.push(lease);
        }
        if let Some(lease) = self.codex_agent.acquire_launch_lease(codex)? {
            leases.push(lease);
        }
        if let Some(lease) = self.antigravity_agent.acquire_launch_lease(antigravity)? {
            leases.push(lease);
        }
        Ok(leases)
    }

    /// Resolve a legacy `agent:<configId>` routing-slot alias to the host
    /// snapshot's canonical real account key before it can reach process
    /// spawn, launch metadata or a persisted binding.
    async fn canonicalize_legacy_account_key(&self, raw: &str) -> String {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !trimmed.starts_with("agent:") {
            return trimmed.to_string();
        }
        let app_data = self.persistence.as_ref().map(|persistence| {
            let root = persistence.root();
            root.parent().unwrap_or(root).to_path_buf()
        });
        let accounts = crate::acp::account_availability::snapshot_for_host(
            self,
            crate::web::store::global().as_deref(),
            crate::secrets::SecretService::global(),
            app_data.as_deref(),
        )
        .await;
        accounts
            .canonical_account_key(trimmed)
            .unwrap_or_else(|| trimmed.to_string())
    }

    async fn canonicalize_spawn_scope_account_key(&self, scope: &mut SpawnScope) {
        let Some(raw) = scope
            .account_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string)
        else {
            return;
        };
        scope.account_key = Some(self.canonicalize_legacy_account_key(&raw).await);
    }

    /// Launch-arg normalization, the persisted Factory key, and the managed
    /// Claude or Codex account of `chat` in `project_id`. Returns host-auth
    /// readiness and the account each spawn runs on.
    pub(crate) async fn prepare_spawn_config(
        &self,
        config: &mut AgentConfig,
        scope: &SpawnScope,
    ) -> Result<
        (
            bool,
            crate::acp::claude_agent::ClaudeLaunchAuth,
            crate::acp::codex_agent::CodexLaunchAuth,
            crate::acp::antigravity_agent::AntigravityLaunchAuth,
        ),
        String,
    > {
        crate::acp::factory_key::normalize_launch_args(config);
        crate::acp::factory_key::inject(config)?;
        let project_id = scope.project_id.as_deref();
        let config_provider = crate::acp::account_availability::provider_for_agent_config(
            config.config_id.as_deref(),
            &config.command,
        );
        let requested_managed_provider = scope
            .account_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .and_then(|key| key.split_once(':'))
            .and_then(|(provider, _)| match provider {
                crate::acp::account_availability::PROVIDER_CLAUDE => {
                    Some(crate::acp::account_availability::PROVIDER_CLAUDE)
                }
                crate::acp::account_availability::PROVIDER_CODEX => {
                    Some(crate::acp::account_availability::PROVIDER_CODEX)
                }
                crate::acp::account_availability::PROVIDER_ANTIGRAVITY => {
                    Some(crate::acp::account_availability::PROVIDER_ANTIGRAVITY)
                }
                crate::acp::account_availability::PROVIDER_COMMANDCODE => {
                    Some(crate::acp::account_availability::PROVIDER_COMMANDCODE)
                }
                _ => None,
            })
            .or(match &scope.chat {
                crate::acp::claude_agent::LaunchChat::New { .. } => config_provider,
                _ => None,
            });
        let claude_chat =
            scope.chat_for_provider(crate::acp::account_availability::PROVIDER_CLAUDE);
        let codex_chat =
            scope.chat_for_provider(crate::acp::account_availability::PROVIDER_CODEX);
        let antigravity_chat =
            scope.chat_for_provider(crate::acp::account_availability::PROVIDER_ANTIGRAVITY);
        let commandcode_account = scope.commandcode_account_id().map(str::to_string);
        let claude = self
            .claude_agent
            .prepare_managed_launch(config, project_id, &claude_chat)
            .await?;
        let codex = self
            .codex_agent
            .prepare_managed_launch(config, project_id, &codex_chat)
            .await?;
        let antigravity = self
            .antigravity_agent
            .prepare_managed_launch(config, project_id, &antigravity_chat)
            .await?;
        // Command Code has no home variable; the selected Account's key goes in
        // `COMMAND_CODE_API_KEY`, which the CLI reads before its auth file.
        // A routed launch carries the canonical account key resolved by the
        // routing decision; never select a default account at process start.
        match commandcode_account.as_deref() {
            Some(account_id) => {
                crate::acp::commandcode_accounts::prepare_config_for(config, Some(account_id))?
            }
            None
                if config_provider
                    == Some(crate::acp::account_availability::PROVIDER_COMMANDCODE)
                    && scope
                        .account_key
                        .as_deref()
                        .is_some_and(|key| !key.trim().is_empty()) =>
            {
                return Err(
                    "COMMAND_CODE_ACCOUNT_REQUIRED: the routed account key is not a Command Code account"
                        .to_string(),
                );
            }
            None => crate::acp::commandcode_accounts::prepare_config(config)?,
        }
        // A requested OAuth/managed account must be proven isolated by its
        // managed provider layer. An `Unmanaged` result (for example a custom
        // or derived config identity the layer did not recognize) cannot
        // guarantee the account's home/credential cleanup, so fail closed
        // instead of launching and claiming the account matched.
        if let Some(provider) = requested_managed_provider {
            let applied = match provider {
                crate::acp::account_availability::PROVIDER_CLAUDE => claude.host_auth_ready(),
                crate::acp::account_availability::PROVIDER_CODEX => codex.applied(),
                crate::acp::account_availability::PROVIDER_ANTIGRAVITY => antigravity.applied(),
                crate::acp::account_availability::PROVIDER_COMMANDCODE => {
                    config_provider == Some(crate::acp::account_availability::PROVIDER_COMMANDCODE)
                }
                _ => true,
            };
            if !applied {
                return Err(format!(
                    "MANAGED_ACCOUNT_ISOLATION_REQUIRED: cannot prove isolated credentials for the requested {provider} account on config {}",
                    config.config_id.as_deref().unwrap_or(config.command.as_str())
                ));
            }
        }
        self.prepare_codex_adapter(config).await?;
        self.configure_app_npx_cache(config);
        Ok((
            claude.host_auth_ready() || codex.applied() || antigravity.applied(),
            claude,
            codex,
            antigravity,
        ))
    }

    /// Resolve the Codex ACP adapter before any process reaches `initialize`.
    /// Prefer a local compatible `codex-acp` executable; otherwise prepare the
    /// pinned host-managed package (outside the initialize timeout). A Codex
    /// CLI named `codex` and `npx` by themselves are never accepted as an
    /// installed adapter.
    async fn prepare_codex_adapter(&self, config: &mut AgentConfig) -> Result<(), String> {
        let is_codex_config =
            config.base_config_id() == Some(crate::acp::codex_agent::CODEX_ACP_CONFIG_ID);
        let uses_npx = crate::acp::codex_adapter::uses_codex_acp_npx_launcher(config);
        let command_leaf = config
            .command
            .trim()
            .replace('\\', "/")
            .rsplit('/')
            .next()
            .unwrap_or("")
            .trim_end_matches(".cmd")
            .trim_end_matches(".bat")
            .trim_end_matches(".exe")
            .to_ascii_lowercase();
        let bare_adapter_command = command_leaf == crate::acp::codex_adapter::CODEX_ACP_AGENT_ID
            && !config.command.contains('/')
            && !config.command.contains('\\');
        let resolves_to_adapter = uses_npx
            || (is_codex_config
                && (command_leaf == "npx" || command_leaf == "codex" || bare_adapter_command));
        if !resolves_to_adapter {
            return Ok(());
        }
        let local =
            tokio::task::spawn_blocking(crate::acp::codex_adapter::probe_external_codex_adapter)
        .await
        .unwrap_or_else(|_| {
            log::warn!("[acp-codex] local adapter probe task failed");
            None
        });
        if let Some(adapter) = local {
            config.command = adapter.path.to_string_lossy().into_owned();
            config.args.clear();
            log::info!("[acp-codex] reusing the local compatible codex-acp adapter");
            return Ok(());
        }
        let Some(install) = self.acp_install.as_ref() else {
            return Ok(());
        };
        let outcome = install.ensure_codex_adapter().await.map_err(|error| {
            log::warn!(
                "[acp-codex] could not prepare the pinned Codex ACP adapter code={} reason={}",
                error.code(),
                error.message
            );
            format!(
                "Could not prepare the Codex ACP adapter in the host cache: {}",
                error.message
            )
        })?;
        config.command = outcome.command;
        config.args = outcome.args;
        log::info!("[acp-codex] prepared the pinned Codex ACP adapter before initialize");
        Ok(())
    }

    /// Redirect npx launches to Trellis's own cache under the ACP install root
    /// so cache recovery can identify and repair only app-owned `_npx`
    /// entries, never the user's npm cache.
    fn configure_app_npx_cache(&self, config: &mut AgentConfig) {
        let Some(install) = self.acp_install.as_ref() else {
            return;
        };
        if !crate::acp::npx_cache::is_npx_command(&config.command) {
            return;
        }
        let cache_root = install.root().join(".npm-cache");
        config
            .env
            .retain(|key, _| !key.eq_ignore_ascii_case("npm_config_cache"));
        config.env.insert(
            "npm_config_cache".to_string(),
            cache_root.to_string_lossy().into_owned(),
        );
    }

    fn app_npx_cache_root(&self, config: &AgentConfig) -> Option<PathBuf> {
        let install = self.acp_install.as_ref()?;
        if !crate::acp::npx_cache::is_npx_command(&config.command) {
            return None;
        }
        let expected = install.root().join(".npm-cache");
        let configured = config
            .env
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("npm_config_cache"))
            .map(|(_, value)| PathBuf::from(value))?;
        if configured != expected {
            return None;
        }
        Some(expected)
    }

    /// After an initialize failure shaped like damaged npx cache, remove only
    /// matching entries under Trellis's app-owned cache. Returns true when a
    /// caller may retry the spawn exactly once.
    async fn repair_app_npx_cache_after_failure(&self, config: &AgentConfig, error: &str) -> bool {
        if !crate::acp::npx_cache::is_damaged_npx_cache_error(error) {
            return false;
        }
        let Some(spec) = crate::acp::npx_cache::npx_package_spec(config) else {
            return false;
        };
        let Some(cache_root) = self.app_npx_cache_root(config) else {
            return false;
        };
        let removed =
            crate::acp::npx_cache::repair_app_owned_npx_cache(&cache_root, &spec, error).await;
        if removed.is_empty() {
            log::info!("[acp-npx-cache] damaged cache error matched no app-owned entry; no retry");
            false
        } else {
            log::info!(
                "[acp-npx-cache] removed {} app-owned damaged entr{}; retrying spawn once",
                removed.len(),
                if removed.len() == 1 { "y" } else { "ies" }
            );
            true
        }
    }

    /// The [`SpawnOutcome`] of the live agent spawned under `command_id`, or
    /// `None` when no live agent carries it (never spawned, or since gone).
    #[must_use]
    pub fn spawn_outcome_by_command_id(&self, command_id: &str) -> Option<SpawnOutcome> {
        self.agents.lock().iter().find_map(|(id, entry)| {
            (entry.stamp.command_id.as_deref() == Some(command_id)).then(|| SpawnOutcome {
                agent_id: id.clone(),
                capabilities: entry.capabilities.clone(),
                auth_methods: entry.stamp.auth_methods.clone(),
                host_auth_ready: entry.stamp.host_auth_ready,
                stable_namespace: entry.stable_namespace.clone(),
            })
        })
    }

    /// Candidate validation bypasses the persisted-key overlay.
    pub(crate) async fn spawn_factory_candidate(
        &self,
        mut config: AgentConfig,
    ) -> Result<SpawnOutcome, String> {
        crate::acp::factory_key::normalize_launch_args(&mut config);
        self.spawn_with_sinks(config, false, vec![], None, Vec::new())
            .await
    }

    /// Same as [`spawn`](Self::spawn) but lets the caller supply the sink list
    /// the background driver threads into. The public [`spawn`](Self::spawn)
    /// forwards `self.sinks` unchanged.
    async fn spawn_with_sinks(
        &self,
        config: AgentConfig,
        host_auth_ready: bool,
        sinks: Vec<Arc<dyn EventSink>>,
        command_id: Option<String>,
        leases: Vec<crate::acp::cli_credential_lifecycle::CredentialLease>,
    ) -> Result<SpawnOutcome, String> {
        // Fail fast once process shutdown began: the agent would register
        // (or worse, miss registration ordering) after `kill_all_checked`
        // already drained the map, leaving a driver nobody stops or joins.
        // The authoritative check is repeated under the `agents` lock at the
        // insertion point below so the drain cannot race past a concurrent
        // insert.
        if self.process_shutdown.load(Ordering::Acquire) {
            log::warn!("[acp] spawn refused at admission: process is shutting down");
            return Err("agent spawn refused: process is shutting down".to_string());
        }

        let spawn_sinks = sinks.clone();
        let agent_id = AgentId::new();
        let (command_tx, command_rx) = mpsc::unbounded_channel::<AcpCommand>();
        let (init_tx, init_rx) = oneshot::channel::<Result<InitOutcome, String>>();

        // Shared flag serialized by the `agents` lock: set true when the driver
        // thread removes itself (reaps) so a late `spawn` insert can't recreate
        // a ghost entry for an agent that already exited.
        let reaped = Arc::new(AtomicBool::new(false));
        // Set by `kill`/`reap_agent`/`kill_all` before the driver is asked to
        // stop; lets the driver teardown announce the right reason (or stay
        // silent on process shutdown) instead of reporting a crash.
        let exit = Arc::new(ExitSignal::default());
        // Carries the connection-level failure reason (e.g. the subprocess could
        // not be spawned) back to this await path. When `connect_with` fails,
        // `init_tx` is dropped without ever being sent, so `init_rx` resolves to
        // `Err(_)` with no detail; the driver records the real error here so we
        // can surface it instead of a generic "did not initialize" message.
        let start_error = Arc::new(Mutex::new(None::<String>));
        // The last lines the agent wrote to stderr. A profile that redacts
        // agent output (Factory Droid) captures nothing.
        let stderr_ring = Arc::new(StderrRing::new(
            !AgentRuntimeProfile::resolve(&config).redact_output,
        ));
        // Filled by TreeKillAgent right after the child process spawns, so the
        // host-boundary spawn log can name the concrete OS process (pid/ppid).
        let agent_pid = Arc::new(AtomicU32::new(0));

        let thread_agent_id = agent_id.clone();
        let thread_config = config.clone();
        let thread_agents = self.agents.clone();
        let thread_reaped = reaped.clone();
        let thread_exit = exit.clone();
        let thread_start_error = start_error.clone();
        let thread_stderr_ring = stderr_ring.clone();
        let thread_persistence = self.persistence.clone();
        let thread_host_plan_server = self.host_plan_server.clone();
        let thread_session_access = self.session_access.clone();
        let thread_agent_pid = agent_pid.clone();
        let stable_namespace = stable_agent_namespace(&config);
        let join_handle = std::thread::Builder::new()
            .name(format!("acp-agent-{agent_id}"))
            .spawn(move || {
                // Held until this driver thread exits (normal teardown, kill,
                // early crash, initialize failure); then the last release
                // captures refreshed credentials encrypted and removes files.
                let _credential_leases = leases;
                run_agent(
                    thread_config,
                    sinks,
                    thread_host_plan_server,
                    thread_agent_id,
                    command_rx,
                    init_tx,
                    thread_agents,
                    thread_reaped,
                    thread_exit,
                    thread_start_error,
                    thread_stderr_ring,
                    thread_persistence,
                    thread_session_access,
                    thread_agent_pid,
                );
            })
            .map_err(|e| format!("failed to spawn agent thread: {e}"))?;

        // Wait for the handshake to complete (or fail) on the driver thread.
        let (capabilities, auth_methods, pid) = match init_rx.await {
            Ok(Ok(outcome)) => (outcome.capabilities, outcome.auth_methods, outcome.pid),
            Ok(Err(e)) => {
                // Initialize failed; the driver thread is exiting. Join it off
                // the async runtime so we never block a Tauri worker.
                join_thread_bounded(join_handle).await;
                if crate::acp::factory_key::is_factory_droid(&config) {
                    // The renderer gets the generic message (agents may echo
                    // env values); the host log keeps the specific detail.
                    log::warn!("[acp] Factory Droid initialize failed: {e}");
                    return Err("Factory Droid initialize failed".to_string());
                }
                log_agent_failure(
                    "spawn failed",
                    agent_kind(&config),
                    &config.command,
                    &format!("agent initialize failed: {e}"),
                    &stderr_ring,
                );
                return Err(with_stderr_tail(
                    format!("agent initialize failed: {e}"),
                    &stderr_ring,
                ));
            }
            Err(_) => {
                // Driver thread dropped the sender without initializing (e.g.
                // the subprocess failed to spawn). Join and report failure,
                // preferring the concrete connection error the driver recorded
                // (e.g. "program not found") over the generic fallback.
                join_thread_bounded(join_handle).await;
                let reason = start_error.lock().take();
                // Only a concrete launch refusal (missing / non-executable
                // program) is a definite rejection; any other start failure
                // may be transient and stays untagged so it can be retried.
                let definite = reason.as_deref().is_some_and(is_launch_refusal);
                let message = match reason {
                    Some(detail) => format!("agent failed to start: {detail}"),
                    None => "agent failed to start (process did not initialize)".to_string(),
                };
                if crate::acp::factory_key::is_factory_droid(&config) {
                    // Same redaction convention as the initialize path: generic
                    // toward the renderer, specific detail in the host log.
                    log::warn!("[acp] Factory Droid start failed: {message}");
                    let generic = "Factory Droid start failed";
                    return Err(if definite {
                        agent_unavailable(generic)
                    } else {
                        generic.to_string()
                    });
                }
                log_agent_failure(
                    "spawn failed",
                    agent_kind(&config),
                    &config.command,
                    &message,
                    &stderr_ring,
                );
                let message = with_stderr_tail(message, &stderr_ring);
                return Err(if definite {
                    agent_unavailable(message)
                } else {
                    message
                });
            }
        };

        // Register the agent, unless the driver thread already exited (e.g. the
        // agent crashed in the gap between init and registration) or process
        // shutdown began while init was in flight. The `process_shutdown` /
        // `reaped` checks and the insert are serialized by the same `agents`
        // lock `kill_all_checked` drains under, so a spawn that lands after
        // the drain is refused and shut down here instead of leaking.
        {
            let mut agents = self.agents.lock();
            if self.process_shutdown.load(Ordering::Acquire) {
                // `kill_all_checked` already drained the map and will never
                // see this agent. Mark the stop as process shutdown (silent
                // teardown), wind the driver down, and join it — same cleanup
                // as an init failure.
                exit.set(ExitIntent::Shutdown);
                let _ = command_tx.send(AcpCommand::Shutdown);
                drop(command_tx);
                drop(agents);
                log::warn!(
                    "[acp] spawn refused for agent {agent_id}: process is shutting down; driver shut down without registration"
                );
                join_thread_bounded(join_handle).await;
                return Err("agent spawn refused: process is shutting down".to_string());
            }
            if reaped.load(Ordering::Acquire) {
                drop(agents);
                join_thread_bounded(join_handle).await;
                let reason = "agent exited before it could be registered";
                log_agent_failure(
                    "spawn failed",
                    agent_kind(&config),
                    &config.command,
                    reason,
                    &stderr_ring,
                );
                return Err(with_stderr_tail(reason.to_string(), &stderr_ring));
            }
            self.host_plan_server.name_agent(&agent_id.0, &config.name);
            agents.insert(
                agent_id.clone(),
                AgentEntry {
                    command_tx,
                    capabilities: capabilities.clone(),
                    stable_namespace: stable_namespace.clone(),
                    name: config.name.clone(),
                    config_id: config.config_id.clone(),
                    join_handle: Some(join_handle),
                    exit,
                    stamp: SpawnStamp {
                        command_id,
                        auth_methods: auth_methods.clone(),
                        host_auth_ready,
                    },
                },
            );
        }

        let event = AgentSpawnedEvent {
            agent_id: agent_id.clone(),
            capabilities: capabilities.clone(),
            auth_methods: auth_methods.clone(),
            host_auth_ready,
        };
        // `agent_spawned` is agent-level (no session yet) → sid = None. The event
        // stays for observers; the spawn response is now the authoritative source
        // of capabilities + authMethods + stableNamespace.
        events::fan_out(&spawn_sinks, None, events::EVENT_AGENT_SPAWNED, &event);

        // Log success at the host boundary with the agent id and auth-method ids
        // (never credentials). One line per spawn so a missing method list or an
        // unexpected auth-required agent is observable in the runtime log.
        let auth_method_ids: Vec<&str> = auth_methods.iter().map(|m| m.id.as_str()).collect();
        log::info!(
            "{}",
            spawn_log_message(
                &agent_id,
                pid,
                std::process::id(),
                host_auth_ready,
                &auth_method_ids
            )
        );

        Ok(SpawnOutcome {
            agent_id,
            capabilities,
            auth_methods,
            host_auth_ready,
            stable_namespace,
        })
    }

    /// Return the ids of all currently registered agents.
    #[must_use]
    pub fn list_agents(&self) -> Vec<AgentId> {
        self.agents.lock().keys().cloned().collect()
    }

    /// Return identity-rich summaries of all currently registered agents
    /// (CAP-11): `{ id, name, configId?, namespace?, capabilities }`. The WS
    /// `list_agents` handler serves these (clients that only need ids map
    /// `.id`).
    #[must_use]
    pub fn list_agent_summaries(&self) -> Vec<AgentSummary> {
        self.agents
            .lock()
            .iter()
            .map(|(id, entry)| AgentSummary {
                id: id.clone(),
                name: entry.name.clone(),
                config_id: entry.config_id.clone(),
                namespace: entry.stable_namespace.clone(),
                capabilities: entry.capabilities.clone(),
                owns_session: Vec::new(),
                working_sessions: Vec::new(),
                background_commands: Default::default(),
                command_id: entry.stamp.command_id.clone(),
            })
            .collect()
    }

    /// Session ids owned by one live agent's driver, via the authoritative
    /// `AcpCommand::SessionIds` round-trip (issue #837: web reload must reuse
    /// the host agent that owns the session instead of spawning a duplicate).
    /// `Ok(vec![])` when the agent owns no session.
    pub async fn agent_session_ids(&self, agent_id: &AgentId) -> Result<Vec<String>, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SessionIds { reply }).await
    }

    /// `(session id, canonical workspace root)` for every session registered
    /// on one live agent's driver, via the authoritative
    /// `AcpCommand::SessionRoots` round-trip.
    pub async fn agent_session_roots(
        &self,
        agent_id: &AgentId,
    ) -> Result<Vec<(String, PathBuf)>, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SessionRoots { reply }).await
    }

    /// Identity-rich summaries enriched with each agent's owned-session set
    /// (issue #837). Answers "which live agent owns session X" in one call —
    /// the web client's `ensureLiveAgent` uses it to reuse the original agent
    /// process after a reload instead of spawning a duplicate. An agent whose
    /// driver stopped mid-query degrades to an empty set (logged) rather than
    /// failing the whole listing.
    pub async fn list_agent_summaries_with_ownership(&self) -> Vec<AgentSummary> {
        self.host_moves_settled().await;
        let mut summaries = self.list_agent_summaries();
        for summary in &mut summaries {
            match self.agent_session_ids(&summary.id).await {
                Ok(ids) => summary.owns_session = ids,
                Err(error) => {
                    // The agent's driver may legitimately vanish between the
                    // registry snapshot and the query (crash, kill). An empty
                    // set only means "no reuse candidate from this agent" —
                    // never a failed listing.
                    log::warn!(
                        "[acp] session-ownership query failed for agent {}: {error}",
                        summary.id.0
                    );
                    continue;
                }
            }
            // Best effort like ownership: a failed query shows no session busy.
            if let Ok(tx) = self.command_tx(&summary.id) {
                if let Ok(ids) =
                    send_command(&tx, |reply| AcpCommand::WorkingSessionIds { reply }).await
                {
                    summary.working_sessions = ids;
                }
                if let Ok(commands) =
                    send_command(&tx, |reply| AcpCommand::BackgroundCommands { reply }).await
                {
                    summary.background_commands = commands;
                }
            }
        }
        summaries
    }

    /// Clone the command sender for an agent, or return a typed error.
    fn command_tx(&self, agent_id: &AgentId) -> Result<mpsc::UnboundedSender<AcpCommand>, String> {
        self.agents
            .lock()
            .get(agent_id)
            .map(|entry| entry.command_tx.clone())
            .ok_or_else(|| format!("unknown agent: {agent_id}"))
    }

    /// Clone an agent's negotiated capabilities, or return a typed error.
    pub(crate) fn capabilities(&self, agent_id: &AgentId) -> Result<AgentCapabilities, String> {
        self.agents
            .lock()
            .get(agent_id)
            .map(|entry| entry.capabilities.clone())
            .ok_or_else(|| format!("unknown agent: {agent_id}"))
    }

    /// Resolve the stable agent namespace (config id or safe fallback) for a
    /// live agent. Returns `Ok(Some(namespace))` when the agent has a stable
    /// namespace, `Ok(None)` when it has none, or `Err` when the agent is
    /// unknown. A discovered session registered for this agent records the
    /// namespace so a later resume finds the same agent identity.
    pub fn stable_agent_namespace(&self, agent_id: &AgentId) -> Result<Option<String>, String> {
        self.agents
            .lock()
            .get(agent_id)
            .map(|entry| entry.stable_namespace.clone())
            .ok_or_else(|| format!("unknown agent: {agent_id}"))
    }

    /// Create a new session on the given agent.
    pub async fn new_session(
        &self,
        agent_id: &AgentId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
    ) -> Result<NewSessionOutcome, String> {
        self.new_session_with_context(
            agent_id,
            cwd,
            mcp_servers,
            SessionCreationContext::default(),
        )
        .await
    }

    #[allow(clippy::too_many_lines)]
    pub async fn new_session_with_context(
        &self,
        agent_id: &AgentId,
        cwd: String,
        mcp_servers: Vec<McpServer>,
        mut context: SessionCreationContext,
    ) -> Result<NewSessionOutcome, String> {
        if context.quick_chat_id.is_some() && context.bot.is_some() {
            return Err("a quick chat cannot be bound to a bot".to_string());
        }
        if context.quick_chat_id.is_some() {
            let bot_overlay = self
                .bot_overlays
                .lock()
                .get(agent_id)
                .is_some_and(|entry| !entry.slug.is_empty());
            let provider_bot = self.provider_agents.lock().contains_key(agent_id);
            if bot_overlay || provider_bot {
                return Err("a quick chat cannot run on a bot process".to_string());
            }
        }
        if let Some(raw) = context
            .account_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string)
        {
            context.account_key = Some(self.canonicalize_legacy_account_key(&raw).await);
        }
        if let (Some(bot), Some(account_key)) =
            (context.bot.as_mut(), context.account_key.as_deref())
        {
            apply_bot_binding_override(bot, account_key, context.model_id.as_deref());
        }
        // A bot bound to the OpenCode channel runs on a host-started process:
        // its overlay env is process-level, so the chat must land on that
        // process, not on whichever agent the client named.
        let bot_agent;
        let instructions_in_config;
        let agent_id = match &context.bot {
            Some(bot) if bot.engine_binding.kind == crate::bots::EngineKind::OpenCodeApi => {
                let launch = self.ensure_bot_agent(bot, context.bot_background).await?;
                bot_agent = launch.agent_id;
                instructions_in_config = launch.instructions_in_config;
                &bot_agent
            }
            Some(bot) if bot.engine_binding.kind == crate::bots::EngineKind::Acp => {
                let current_launch = self.agent_launch(agent_id).map(|launch| launch.config);
                let opencode_launch = current_launch
                    .as_ref()
                    .filter(|config| is_opencode_agent_config(config))
                    .cloned();
                if let Some(base) = opencode_launch {
                    let launch = self
                        .ensure_acp_opencode_bot_agent(bot, base, context.bot_background)
                        .await?;
                    bot_agent = launch.agent_id;
                    instructions_in_config = launch.instructions_in_config;
                    &bot_agent
                } else if let Some((base, engine)) = current_launch.and_then(|config| {
                    let engine = AgentRuntimeProfile::resolve(&config).instruction_engine()?;
                    Some((config, engine))
                }) {
                    let launch = self
                        .ensure_acp_instruction_overlay_bot_agent(
                            bot,
                            base,
                            engine,
                            context.bot_background,
                        )
                        .await?;
                    bot_agent = launch.agent_id;
                    instructions_in_config = launch.instructions_in_config;
                    &bot_agent
                } else {
                    instructions_in_config = false;
                    agent_id
                }
            }
            _ => {
                instructions_in_config = false;
                agent_id
            }
        };
        let actual_agent_id = agent_id.clone();
        let agent_id = &actual_agent_id;
        let (caps, stable_agent_namespace) = self
            .agents
            .lock()
            .get(agent_id)
            .map(|entry| (entry.capabilities.clone(), entry.stable_namespace.clone()))
            .ok_or_else(|| format!("unknown agent: {agent_id}"))?;

        // A bot with an isolated MCP posture gets exactly its selected servers
        // on the ACP `session/new` request too, not just in the OpenCode
        // overlay. The shared pure filter maps stored ids to wire names and
        // returns an empty set for an empty selection (zero external MCP).
        let stored_mcp_entries = crate::web::store::global()
            .and_then(|store| {
                store
                    .peek(crate::web::mcp_registry::STORE_KEY)
                    .ok()
                    .flatten()
            })
            .and_then(|value| value.get("data").and_then(Value::as_array).cloned())
            .unwrap_or_default();
        let mcp_servers =
            gates::bot_mcp_servers(context.bot.as_ref(), mcp_servers, &stored_mcp_entries);

        // Host-injected `plan` MCP tool: prepend a self-spawned stdio
        // child to every non-ephemeral session's mcp_servers so the agent
        // discovers + calls it as a first-class tool (see `host_mcp::mod` +
        // spec `spec-acp-host-todo-plan-tool.md`). The real ACP session_id
        // isn't known until the response, so register with a provisional id
        // now + bind after `session/new` returns. If session creation fails,
        // evict the token so it doesn't leak (CodeRabbit #6).
        // Story 8: a promotable ephemeral session (warm pool) still gets the
        // plan tool — it becomes a durable chat on promotion, and plan-MCP
        // injection is `session/new`-time only. An orchestrated child session
        // gets it too: it may spawn subagents of its own while the engine's
        // depth setting allows, and its own tool calls route through the
        // same host.
        let recipe_mcp = mcp_servers.clone();
        let recipe_cwd = cwd.clone();
        let recipe_directories = context.additional_directories.clone();
        let inject_host_tools =
            !context.ephemeral || context.promotable || context.child_origin.is_some();
        let (combined_mcp_servers, plan_token): (Vec<McpServer>, Option<String>) =
            if inject_host_tools {
                let (port, token, provisional_sid) = self
                    .host_plan_server
                    .register_session_for(&agent_id.0, context.bot.clone());
                // No client subscribes to a child's private session: its
                // `ask_user` and `mcp_install` cards show on its chat.
                if let Some(origin) = &context.child_origin {
                    self.host_plan_server
                        .route_cards_to_chat(&token, &origin.root_session_id);
                }
                let internal = build_internal_plan_stdio(
                    &agent_id.0,
                    port,
                    &token,
                    &provisional_sid,
                    context
                        .bot
                        .as_ref()
                        .is_some_and(crate::acp::host_mcp::bot_tools::memory_enabled),
                    context.bot.is_some(),
                    context.bot.as_ref().is_some_and(|bot| {
                        crate::bots::connectors::composio_tools_enabled(&bot.bot_dir)
                    }),
                );
                // Prepend so the internal server is first in the agent's tool list.
                let mut combined = internal;
                combined.extend(mcp_servers);
                (combined, Some(token))
            } else {
                (mcp_servers, None)
            };

        let context_ephemeral = context.ephemeral;
        let target_model = context.model_id.clone();
        let target_thinking = context.thinking_level.clone();
        // The canonical real account this temporary/durable session actually
        // carries: explicit creation target, the bot's routed binding, else
        // the carrier process launch account.
        let session_account_key = context
            .account_key
            .clone()
            .or_else(|| {
                context
                    .bot
                    .as_ref()
                    .and_then(|bot| bot.engine_binding.account_id.clone())
            })
            .or_else(|| {
                self.agent_launch(agent_id)
                    .and_then(|launch| launch.account_key)
            })
            .map(|key| key.trim().to_string())
            .filter(|key| !key.is_empty());
        let outcome = async {
            // Inject OAuth Bearer tokens into HTTP/SSE MCP server configs so
            // authenticated servers (e.g., Mobbin) work in agent sessions.
            let combined_mcp_servers = inject_oauth_tokens(combined_mcp_servers).await;

            // A server this agent cannot speak (HTTP/SSE when it advertises
            // neither) is left out with a warning instead of failing the whole
            // session: one unusable server must not cost the chat.
            let (combined_mcp_servers, skipped) = usable_mcp_servers(&caps, combined_mcp_servers);
            if !skipped.is_empty() {
                log::warn!(
                    "[acp] {} not offered to {}: it does not advertise those MCP transports",
                    skipped.join(", "),
                    agent_id.0
                );
            }
            let tx = self.command_tx(agent_id)?;
            let additional_directories =
                filter_additional_directories(&caps, &cwd, &context.additional_directories);
            send_command(&tx, |reply| AcpCommand::NewSession {
                cwd,
                mcp_servers: combined_mcp_servers,
                stable_agent_namespace,
                runtime_agent_id: agent_id.0.clone(),
                project_id: context.project_id,
                ephemeral: context.ephemeral,
                one_shot_query: context.one_shot_query,
                ephemeral_binding: context.ephemeral_binding,
                account_key: session_account_key,
                child_origin: context.child_origin,
                worktree_path: context.worktree_path,
                worktree_branch: context.worktree_branch,
                additional_directories,
                command_id: context.command_id,
                tool_allowlist: context.tool_allowlist,
                quick_chat_id: context.quick_chat_id,
                started_by: context.started_by,
                bot: context.bot,
                bot_home: context.bot_home,
                bot_home_txn: context.bot_home_txn,
                bot_session_kind: context.bot_session_kind,
                ref_id: context.ref_id,
                archived_at: context.archived_at,
                instructions_in_config,
                reply,
            })
            .await
        }
        .await;

        match outcome {
            Ok(mut outcome) => {
                outcome.agent_id = Some(actual_agent_id.clone());
                // Bind the real session_id to the plan token so the parent can
                // emit plan_update for the right session when the agent calls
                // plan.
                if let Some(token) = plan_token {
                    self.host_plan_server
                        .bind_session(&token, &outcome.session_id.0);
                }
                self.antigravity_agent.record_session_tier(
                    self.agent_launch(agent_id).map(|launch| launch.antigravity),
                    outcome.antigravity_tier.clone(),
                );
                if target_model.is_some() || target_thinking.is_some() {
                    let snapshot = SessionLaunchSnapshot {
                        models: outcome.models.clone(),
                        config_options: outcome.config_options.clone(),
                    };
                    match self
                        .apply_and_verify_launch_target(
                            &actual_agent_id,
                            &outcome.session_id,
                            snapshot,
                            target_model.as_deref(),
                            target_thinking.as_deref(),
                        )
                        .await
                    {
                        Ok(applied) => {
                            outcome.models = applied.models;
                            outcome.config_options = applied.config_options;
                        }
                        Err(error) => {
                            self.rollback_created_session(
                                &actual_agent_id,
                                outcome.session_id.clone(),
                                context_ephemeral,
                            )
                            .await;
                            return Err(error);
                        }
                    }
                }
                self.record_launch_recipe(
                    agent_id,
                    &outcome.session_id.0,
                    recipe_cwd,
                    Some(recipe_mcp),
                    recipe_directories,
                );
                Ok(outcome)
            }
            Err(e) => {
                // Evict the registered token on failure so it doesn't leak +
                // the provisional id can't be reused by a later session.
                if let Some(token) = plan_token {
                    self.host_plan_server.unregister_by_token(&token);
                }
                // An interactive sign-in reply needs the live agent so the
                // renderer can advertise its methods and authenticate. Every
                // other failed session creation (a failed warm prepare or a
                // failed first chat) leaves an idle process behind, so stop it
                // when no other session remains.
                if !error_keeps_agent_for_sign_in(&e) {
                    self.reclaim_agent_if_sessionless(
                        &actual_agent_id,
                        if context_ephemeral {
                            "ephemeral session creation failed"
                        } else {
                            "session creation failed"
                        },
                    )
                    .await;
                }
                Err(e)
            }
        }
    }

    /// Load an existing session. Gated on the agent's `loadSession` capability.
    ///
    /// `mcp_servers`: `None` reopens as before (no client MCP list). `Some`
    /// connects those servers and the host plan server on this session.
    pub async fn load_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<String>,
        mcp_servers: Option<Vec<McpServer>>,
    ) -> Result<SessionReopenOutcome, String> {
        self.load_session_with(
            agent_id,
            session_id,
            cwd,
            additional_directories,
            mcp_servers,
            false,
            None,
            None,
        )
        .await
    }

    /// Reopen a durable peer-mail task session on a fresh private agent while
    /// keeping its bot tools bound to `bot`.
    pub(crate) async fn load_task_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        bot: &crate::bots::SessionPackage,
    ) -> Result<SessionReopenOutcome, String> {
        self.load_session_with(
            agent_id,
            session_id,
            cwd,
            Vec::new(),
            Some(Vec::new()),
            false,
            None,
            Some(bot),
        )
        .await
    }

    /// [`Self::load_session`] of a chat `moving` holds.
    pub async fn load_session_in_move(
        &self,
        moving: &HostMove,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<String>,
        mcp_servers: Option<Vec<McpServer>>,
    ) -> Result<SessionReopenOutcome, String> {
        self.load_session_with(
            agent_id,
            session_id,
            cwd,
            additional_directories,
            mcp_servers,
            false,
            Some(moving),
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn load_session_with(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<String>,
        mcp_servers: Option<Vec<McpServer>>,
        import_history: bool,
        moving: Option<&HostMove>,
        bot: Option<&crate::bots::SessionPackage>,
    ) -> Result<SessionReopenOutcome, String> {
        let _held = self.hold_unless_moving(moving, &session_id).await;
        self.reject_session_owned_by_other_mid_turn(agent_id, &session_id)
            .await?;
        let caps = self.capabilities(agent_id)?;
        gate_load_session(&caps)?;
        let directories = filter_additional_directories(&caps, &cwd, &additional_directories);
        let session_key = session_id.0.clone();
        let recipe = (cwd.clone(), mcp_servers.clone(), additional_directories);
        // Resolve the command channel BEFORE a new plan token exists, so an
        // unknown agent returns without leaving a registered token behind.
        let tx = self.command_tx(agent_id)?;
        let (mcp_servers, plan_token) = self
            .prepare_reopen_mcp(agent_id, &session_id.0, &caps, mcp_servers, bot)
            .await?;
        let outcome = send_command(&tx, |reply| AcpCommand::LoadSession {
            session_id,
            cwd,
            additional_directories: directories,
            mcp_servers,
            import_history,
            child_origin: None,
            reply,
        })
        .await;
        self.settle_reopen_plan_token(&session_key, plan_token.as_deref(), reached_agent(&outcome));
        if outcome.is_ok() {
            let (cwd, mcp_servers, directories) = recipe;
            self.record_launch_recipe(agent_id, &session_key, cwd, mcp_servers, directories);
        }
        outcome
    }

    /// Reload an orchestrated subagent's private session on a newly spawned
    /// child agent (`session/load`), injecting the host `troupe` MCP server
    /// routed to the child's chat and seeding its child route once the load
    /// succeeds.
    pub(crate) async fn load_child_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        origin: ChildOrigin,
    ) -> Result<SessionReopenOutcome, String> {
        self.reject_session_owned_by_other_mid_turn(agent_id, &session_id)
            .await?;
        let caps = self.capabilities(agent_id)?;
        gate_load_session(&caps)?;
        let tx = self.command_tx(agent_id)?;
        let (port, token, provisional_sid) = self.host_plan_server.register_session(&agent_id.0);
        self.host_plan_server
            .route_cards_to_chat(&token, &origin.root_session_id);
        self.host_plan_server
            .bind_reopen_session(&token, &session_id.0);
        let combined = build_internal_plan_stdio(
            &agent_id.0,
            port,
            &token,
            &provisional_sid,
            false,
            false,
            false,
        );
        if let Err(error) = gate_mcp_servers(&caps, &combined) {
            self.settle_reopen_plan_token(&session_id.0, Some(&token), false);
            return Err(error);
        }
        let session_key = session_id.0.clone();
        let outcome = send_command(&tx, |reply| AcpCommand::LoadSession {
            session_id,
            cwd,
            additional_directories: Vec::new(),
            mcp_servers: Some(combined),
            import_history: false,
            child_origin: Some(origin),
            reply,
        })
        .await;
        self.settle_reopen_plan_token(&session_key, Some(&token), reached_agent(&outcome));
        outcome
    }

    /// Display name of a live agent, if registered.
    pub(crate) fn agent_name(&self, agent_id: &AgentId) -> Option<String> {
        self.agents
            .lock()
            .get(agent_id)
            .map(|entry| entry.name.clone())
    }

    /// Resume a session. Gated on the agent's `sessionCapabilities.resume`.
    ///
    /// Issue #837 split-brain guard: when ANOTHER live agent owns this session
    /// and its driver reports an in-flight prompt turn, reject with the
    /// [`ACP_SESSION_OWNED_BY_OTHER`] prefix instead of letting a second agent
    /// accept prompts on the same session (the reload-duplicate scenario: the
    /// original agent is still streaming, a fresh `spawn_agent` + `resume`
    /// would race it). Same-session-ownership (the agent itself owns it) and
    /// idle owners pass through — the driver-side `ReopenReservation` admission
    /// still rejects overlapping turns on the SAME agent.
    pub async fn resume_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<String>,
        mcp_servers: Option<Vec<McpServer>>,
    ) -> Result<SessionReopenOutcome, String> {
        self.resume_session_with(
            agent_id,
            session_id,
            cwd,
            additional_directories,
            mcp_servers,
            None,
            None,
        )
        .await
    }

    /// Reopen a durable task session for a bot, keeping bot tools bound.
    pub(crate) async fn resume_task_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        bot: &crate::bots::SessionPackage,
    ) -> Result<SessionReopenOutcome, String> {
        self.resume_session_with(
            agent_id,
            session_id,
            cwd,
            Vec::new(),
            Some(Vec::new()),
            None,
            Some(bot),
        )
        .await
    }

    /// [`Self::resume_session`] of a chat `moving` holds.
    pub async fn resume_session_in_move(
        &self,
        moving: &HostMove,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<String>,
        mcp_servers: Option<Vec<McpServer>>,
    ) -> Result<SessionReopenOutcome, String> {
        self.resume_session_with(
            agent_id,
            session_id,
            cwd,
            additional_directories,
            mcp_servers,
            Some(moving),
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn resume_session_with(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        cwd: String,
        additional_directories: Vec<String>,
        mcp_servers: Option<Vec<McpServer>>,
        moving: Option<&HostMove>,
        bot: Option<&crate::bots::SessionPackage>,
    ) -> Result<SessionReopenOutcome, String> {
        let _held = self.hold_unless_moving(moving, &session_id).await;
        self.reject_session_owned_by_other_mid_turn(agent_id, &session_id)
            .await?;
        let caps = self.capabilities(agent_id)?;
        gate_resume_session(&caps)?;
        let directories = filter_additional_directories(&caps, &cwd, &additional_directories);
        let session_key = session_id.0.clone();
        let recipe = (cwd.clone(), mcp_servers.clone(), additional_directories);
        // Resolve the command channel BEFORE a new plan token exists, so an
        // unknown agent returns without leaving a registered token behind.
        let tx = self.command_tx(agent_id)?;
        let (mcp_servers, plan_token) = self
            .prepare_reopen_mcp(agent_id, &session_id.0, &caps, mcp_servers, bot)
            .await?;
        let outcome = send_command(&tx, |reply| AcpCommand::ResumeSession {
            session_id,
            cwd,
            additional_directories: directories,
            mcp_servers,
            reply,
        })
        .await;
        self.settle_reopen_plan_token(&session_key, plan_token.as_deref(), reached_agent(&outcome));
        if outcome.is_ok() {
            let (cwd, mcp_servers, directories) = recipe;
            self.record_launch_recipe(agent_id, &session_key, cwd, mcp_servers, directories);
        }
        outcome
    }

    /// Build the MCP list for a reopen.
    ///
    /// `None` leaves the request with no client MCP list and no host plan
    /// server. `Some` prepends the host plan server, injects OAuth headers, and
    /// gates transports. The renderer sends `Some` on every history reopen, not
    /// only Reload this chat, so the agent keeps the `troupe` server and the
    /// user's MCP servers (#1420).
    ///
    /// When this agent already holds a settled plan token for the session, the
    /// reopen passes the same token again and returns no token to settle, so
    /// the session's plan cache, title flags, asks and browser tabs stay.
    /// Otherwise a new pending token is bound to the session right away. The
    /// session's earlier token is NOT removed here; the caller settles both
    /// through `settle_reopen_plan_token` once the reopen's outcome is known.
    /// A reopen the driver answers without the agent (it already holds the
    /// session live) settles as not reopened, so the agent keeps its token.
    async fn prepare_reopen_mcp(
        &self,
        agent_id: &AgentId,
        session_id: &str,
        caps: &AgentCapabilities,
        mcp_servers: Option<Vec<McpServer>>,
        bot: Option<&crate::bots::SessionPackage>,
    ) -> Result<(Option<Vec<McpServer>>, Option<String>), String> {
        let Some(mcp_servers) = mcp_servers else {
            return Ok((None, None));
        };
        // A token from an earlier create or reload on another agent stays
        // valid here: that agent's child can still hold it, and the reopen can
        // fail. `settle_reopen_plan_token` drops it once the reopen succeeds.
        // A bot-bound token stays authoritative for its session even when the
        // reopen caller passed no bot package (a live bot chat reopened as a
        // plain session), so its server name and flags stay identical; a plain
        // token is never reused for a bot-bound reopen.
        let (port, token, provisional_sid, new_token, effective_bot) = match self
            .host_plan_server
            .reuse_session_context(&agent_id.0, session_id)
        {
            Some((port, token, provisional_sid, existing_bot))
                if existing_bot.is_some() || bot.is_none() =>
            {
                (
                    port,
                    token,
                    provisional_sid,
                    None,
                    existing_bot.or_else(|| bot.cloned()),
                )
            }
            _ => {
                let (port, token, provisional_sid) = self
                    .host_plan_server
                    .register_session_for(&agent_id.0, bot.cloned());
                self.host_plan_server
                    .bind_reopen_session(&token, session_id);
                (
                    port,
                    token.clone(),
                    provisional_sid,
                    Some(token),
                    bot.cloned(),
                )
            }
        };
        let bot = effective_bot.as_ref();
        let bot_memory = bot.is_some_and(crate::acp::host_mcp::bot_tools::memory_enabled);
        let bot_items = bot.is_some();
        let bot_composio =
            bot.is_some_and(|bot| crate::bots::connectors::composio_tools_enabled(&bot.bot_dir));
        let mut combined = build_internal_plan_stdio(
            &agent_id.0,
            port,
            &token,
            &provisional_sid,
            bot_memory,
            bot_items,
            bot_composio,
        );
        combined.extend(mcp_servers);
        // Count before OAuth injection. `inject_oauth_tokens` returns servers
        // that can carry bearer tokens. Logging that value, including its
        // length, is clear-text logging of the tokens.
        let server_count = combined.len();
        let combined = inject_oauth_tokens(combined).await;
        if let Err(error) = gate_mcp_servers(caps, &combined) {
            // The failure path of the settle: evict only a new token, so the
            // session's earlier token, plan cache and title flags stay.
            self.settle_reopen_plan_token(session_id, new_token.as_deref(), false);
            return Err(error);
        }
        log::info!(
            "[acp] session {} reopen attaches {} mcp servers (plan token {})",
            crate::logging::redact_session_id(session_id),
            server_count,
            if new_token.is_some() { "new" } else { "kept" }
        );
        Ok((Some(combined), new_token))
    }

    /// Finish the plan-token bookkeeping of a reopen started by
    /// `prepare_reopen_mcp`. On success the session's earlier token(s) are
    /// dropped and the new one kept; on failure the new token is evicted and
    /// the earlier one stays valid for a still-live agent child. A reopen that
    /// kept the agent's token has nothing to settle.
    fn settle_reopen_plan_token(&self, session_id: &str, plan_token: Option<&str>, reopened: bool) {
        if let Some(token) = plan_token {
            self.host_plan_server
                .settle_reopen_token(session_id, token, reopened);
        }
    }

    /// Delete an agent session. Gated on `sessionCapabilities.delete`.
    pub async fn delete_agent_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let caps = self.capabilities(agent_id)?;
        gate_delete_session(&caps)?;
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::DeleteSession { session_id, reply }).await
    }

    /// End the agent's authenticated state. Gated on `auth.logout`.
    pub async fn logout(&self, agent_id: &AgentId) -> Result<(), String> {
        let caps = self.capabilities(agent_id)?;
        gate_logout(&caps)?;
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::Logout { reply }).await
    }

    /// Close a session. Gated on the agent's `sessionCapabilities.close`.
    pub async fn close_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        // The client treats the chat as closed whatever the agent answers.
        self.forget_launch_recipe(&session_id.0, Some(agent_id));
        let was_ephemeral = self
            .is_ephemeral_session(agent_id, session_id.clone())
            .await
            .unwrap_or(false);
        let result = self
            .close_session_keeping_recipe(agent_id, session_id)
            .await;
        if was_ephemeral {
            // Reclaim on a failed close too: if the session is truly gone the
            // process would otherwise linger as an orphan; if it still exists
            // the ownership query sees it and keeps the agent alive.
            let reason = if result.is_ok() {
                "un-promoted ephemeral session closed"
            } else {
                "un-promoted ephemeral session close failed"
            };
            self.reclaim_agent_if_sessionless(agent_id, reason).await;
        }
        result
    }

    /// [`close_session`](Self::close_session) for a host move of the chat to
    /// another agent: the move reopens the chat from its launch recipe, so
    /// the recipe stays.
    pub(crate) async fn close_session_keeping_recipe(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let caps = self.capabilities(agent_id)?;
        gate_close_session(&caps)?;
        let tx = self.command_tx(agent_id)?;
        let closed_session = session_id.0.clone();
        let closed =
            send_command(&tx, |reply| AcpCommand::CloseSession { session_id, reply }).await;
        // A closed chat stops its orchestrated subagents, whatever the agent
        // answered: their own agents are private and would otherwise keep
        // running unnoticed.
        if let Some(engine) = crate::acp::orchestrator::installed() {
            engine.chat_closed(&closed_session).await;
        }
        closed?;
        self.release_session_tickets(&closed_session, None);
        Ok(())
    }

    pub async fn dispose_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let session_key = session_id.0.clone();
        let tx = self.command_tx(agent_id)?;
        let result = send_command(&tx, |reply| AcpCommand::DisposeEphemeralSession {
            session_id,
            reply,
        })
        .await;
        if result.is_ok() {
            // A disposed temporary session is proven ephemeral: drop any
            // historical residue binding for its id (memory cleanup happened
            // on the driver in `DisposeEphemeralSession`).
            if let Some(store) = self.session_bindings_store() {
                match store.delete(&session_key) {
                    Ok(true) => log::info!(
                        "[routing] removed temporary session binding for disposed session {}",
                        crate::logging::redact_session_id(&session_key)
                    ),
                    Ok(false) => {}
                    Err(error) => log::warn!(
                        "[routing] could not remove temporary session binding for disposed session {}: {error}",
                        crate::logging::redact_session_id(&session_key)
                    ),
                }
            }
        }
        // Reclaim even when disposal was refused: a sessionless process must
        // not survive a failed cleanup. A session that still exists keeps the
        // agent alive through the ownership check.
        let reason = if result.is_ok() {
            "un-promoted ephemeral session disposed"
        } else {
            "un-promoted ephemeral session disposal failed"
        };
        self.reclaim_agent_if_sessionless(agent_id, reason).await;
        result
    }

    /// Release a one-shot model-query temporary session right after its result
    /// is consumed. The caller owns the immediate release (P1-1); if it never
    /// arrives the idle reaper's 60s warm fallback disposes the session.
    pub async fn release_one_shot_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        self.dispose_ephemeral_session(agent_id, session_id).await
    }

    /// Conservative fallback cleanup for historical ephemeral-residue
    /// bindings: removes a persisted binding only when the session is proven
    /// never durable (absent from the loaded catalog AND no on-disk session
    /// metadata references it, with a clean scan) and no live agent owns it.
    /// Never runs on process exit or a temporarily incomplete index alone.
    pub async fn cleanup_orphaned_session_bindings(&self) -> usize {
        self.cleanup_orphaned_session_bindings_at(std::time::Instant::now())
            .await
    }

    /// [`Self::cleanup_orphaned_session_bindings`] with an explicit clock for
    /// the 10-minute scan throttle (the reaper passes its sweep clock; the
    /// first sweep after startup scans once).
    pub async fn cleanup_orphaned_session_bindings_at(&self, now: std::time::Instant) -> usize {
        let Some(persistence) = self.persistence.as_ref().map(Arc::clone) else {
            return 0;
        };
        let Some(store) = self.session_bindings_store() else {
            return 0;
        };
        let Ok(bindings) = store.list() else {
            return 0;
        };
        if bindings.is_empty() {
            return 0;
        }
        let catalog_ids = persistence.catalog_session_ids();
        let unknown: Vec<String> = bindings
            .keys()
            .filter(|session_id| !catalog_ids.contains(*session_id))
            .cloned()
            .collect();
        if unknown.is_empty() {
            return 0;
        }
        {
            let mut last = self.orphan_binding_cleanup_last.lock();
            let interval = std::time::Duration::from_secs(
                crate::web::config::ORPHAN_BINDING_CLEANUP_INTERVAL_SECS,
            );
            if last.is_some_and(|at| now.saturating_duration_since(at) < interval) {
                return 0;
            }
            *last = Some(now);
        }
        // One full on-disk metadata scan per round, off the async worker.
        let disk_known = tokio::task::spawn_blocking(move || {
            persistence.scan_disk_known_session_ids()
        })
        .await
        .ok()
        .flatten();
        let Some(disk_known) = disk_known else {
            // Scan/parse failure cannot prove anything: keep every binding.
            return 0;
        };
        let candidates: Vec<String> = unknown
            .into_iter()
            .filter(|session_id| !disk_known.contains(session_id))
            .collect();
        if candidates.is_empty() {
            return 0;
        }
        let live_agents = self.list_agents();
        let mut removed = 0usize;
        for session_id in &candidates {
            let mut live = false;
            for agent_id in &live_agents {
                match self
                    .owns_session(agent_id, SessionId(session_id.clone()))
                    .await
                {
                    Ok(true) => {
                        live = true;
                        break;
                    }
                    Ok(false) => {}
                    Err(_) => {
                        // Ownership uncertain: leave the binding untouched.
                        live = true;
                        break;
                    }
                }
            }
            if live {
                continue;
            }
            match store.delete(session_id) {
                Ok(true) => {
                    removed += 1;
                    log::info!(
                        "[routing] removed orphaned temporary session binding for {}",
                        crate::logging::redact_session_id(session_id)
                    );
                }
                Ok(false) => {}
                Err(error) => log::warn!(
                    "[routing] could not remove orphaned session binding for {}: {error}",
                    crate::logging::redact_session_id(session_id)
                ),
            }
        }
        removed
    }

    pub async fn is_ephemeral_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::IsEphemeralSession {
            session_id,
            reply,
        })
        .await
    }

    /// Promote a backend-ephemeral session to durable (story 8 — warm pool):
    /// the driver registers the persistence metadata captured at
    /// `session/new` and clears the ephemeral mark, so the first real prompt
    /// persists. Idempotent for already-durable sessions; errors for sessions
    /// the driver never created.
    pub async fn promote_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        bot_home_txn: Option<String>,
    ) -> Result<(), String> {
        self.promote_session_with_commit(
            agent_id,
            session_id,
            bot_home_txn,
            None,
        )
        .await
        .map(|_| ())
    }

    /// Promote an ephemeral session with an optional strict atomic commit
    /// (bot Home + binding + switch relation) under the host registration lock.
    pub async fn promote_session_with_commit(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        bot_home_txn: Option<String>,
        mut commit: Option<PromoteCommit>,
    ) -> Result<Option<crate::routing::SessionActiveBinding>, String> {
        // Final host-side target-account gate: a pause/cooldown committed while
        // the hot switch was being prepared must refuse the commit before any
        // Home, binding or marker is touched. The binding must already name the
        // real canonical account; this step never reselects a default account.
        self.validate_commit_binding_account(&mut commit).await?;
        let session_key = session_id.0.clone();
        let tx = self.command_tx(agent_id)?;
        let bindings = self.session_bindings_store();
        send_command(&tx, |reply| AcpCommand::PromoteSession {
            session_id,
            bot_home_txn,
            commit,
            bindings,
            reply,
        })
        .await?;
        // Return the binding the host actually persisted (explicit commit or
        // the create-time temporary route binding moved by promotion) so the
        // renderer mirrors the committed truth instead of re-writing its guess.
        Ok(self
            .session_bindings_store()
            .and_then(|store| store.get(&session_key).ok().flatten()))
    }

    /// Re-resolve the bindings' target account against the live host account,
    /// cooldown and pool state immediately before an atomic hot-switch commit.
    async fn validate_commit_binding_account(
        &self,
        commit: &mut Option<PromoteCommit>,
    ) -> Result<(), String> {
        let Some(binding) = commit.as_mut().and_then(|commit| commit.binding.as_mut()) else {
            return Ok(());
        };
        let Some(account_key) = binding
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string)
        else {
            return Ok(());
        };
        let Some(persistence) = self.persistence.as_ref() else {
            return Ok(());
        };
        let root = persistence.root();
        let app_data = root.parent().unwrap_or(root);
        let provider_id = account_key
            .strip_prefix("provider:")
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let engine = crate::bots::EngineBinding {
            kind: if provider_id.is_some() {
                crate::bots::EngineKind::OpenCodeApi
            } else {
                crate::bots::EngineKind::Acp
            },
            agent_id: (!binding.agent_id.trim().is_empty()).then(|| binding.agent_id.clone()),
            provider_id,
            model: binding.model_id.clone(),
            thought_level: binding.thinking_level.clone(),
            pool_id: Some(crate::routing::AUTO_POOL_ID.to_string()),
            account_id: Some(account_key.clone()),
        };
        let decision = crate::routing::decide_host_initial_route(
            self,
            crate::web::store::global().as_deref(),
            crate::secrets::SecretService::global(),
            app_data,
            &engine,
        )
        .await
        .map_err(|error| format!("ROUTE_TARGET_UNAVAILABLE: {}", error.message))?;
        if let Some(canonical) = decision
            .account_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
        {
            if canonical != account_key {
                return Err(format!(
                    "ROUTE_TARGET_UNAVAILABLE: binding account {} is not the canonical target {}",
                    account_key, canonical
                ));
            }
        }
        Ok(())
    }

    fn session_bindings_store(&self) -> Option<crate::routing::SessionBindings> {
        self.session_bindings.clone().or_else(|| {
            let persistence = self.persistence.as_ref()?;
            let root = persistence.root();
            Some(crate::routing::SessionBindings::new(
                root.parent().unwrap_or(root),
            ))
        })
    }

    /// Stop an agent that has no live session left. An idle process left by a
    /// failed warm prepare, an abandoned ephemeral close, or a renderer reload
    /// is an orphan: the host owns the process lifetime and reclaims it. A
    /// failed ownership query leaves the agent alone for the next check.
    pub(crate) async fn reclaim_agent_if_sessionless(&self, agent_id: &AgentId, reason: &str) -> bool {
        if !self.agents.lock().contains_key(agent_id) {
            return false;
        }
        let remaining = match self.agent_session_ids(agent_id).await {
            Ok(ids) => ids,
            Err(error) => {
                log::debug!(
                    "[acp] session listing for agent {agent_id} failed before reclaim ({reason}): {error}"
                );
                return false;
            }
        };
        if !remaining.is_empty() {
            return false;
        }
        log::info!("[acp] stopping agent {agent_id}: {reason} and no session remains");
        if let Err(error) = self.kill(agent_id).await {
            log::warn!("[acp] could not stop sessionless agent {agent_id} ({reason}): {error}");
            return false;
        }
        true
    }

    /// List sessions on the given agent. Gated on the agent's
    /// `sessionCapabilities.list`. Pass `cwd` to filter by working directory;
    /// pass `cursor` for pagination (opaque token from a prior response).
    pub async fn list_sessions(
        &self,
        agent_id: &AgentId,
        cwd: Option<String>,
        cursor: Option<String>,
    ) -> Result<ListSessionsResponse, String> {
        let caps = self.capabilities(agent_id)?;
        gate_list_sessions(&caps)?;
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::ListSessions { cwd, cursor, reply }).await
    }

    /// Register a prompt turn with the driver without awaiting the long agent
    /// completion. Success means the driver's single-flight marker and prompt
    /// task are installed, so a subsequently queued cancellation cannot no-op
    /// before the turn starts. Streaming updates arrive as `acp:*` events; the
    /// turn ends with exactly one `acp:prompt_complete` (an ACP stop reason,
    /// or the host terminators `error`/`timeout`/`crashed`).
    ///
    /// `turn_id` (Story 1.8 T3.2): optional client turn-id, echoed back on the
    /// `prompt_complete` event for the renderer's `seenTurnIds` idempotent dedup
    /// (FR11 — "no duplicate completion on reconnect replay"). `None` for
    /// older clients (dedup is a no-op).
    ///
    /// `on_accept` runs on the driver thread right after the driver admits the
    /// prompt and before the turn task is spawned; it is dropped unrun when the
    /// driver rejects the prompt (e.g. `ACP_TURN_IN_PROGRESS`).
    ///
    /// Title generation is NOT triggered here: the host-injected
    /// `set_session_title` MCP tool (host_mcp) sets the title in-process during
    /// the agent's own turn. If the agent never calls the tool, the title falls
    /// back to `DerivedFirstMessage` (AD-6).
    pub(crate) async fn start_prompt(
        self: &Arc<Self>,
        agent_id: &AgentId,
        session_id: SessionId,
        content: Vec<ContentBlock>,
        turn_id: Option<String>,
        on_accept: Option<PromptAcceptHook>,
    ) -> Result<StartedPrompt, String> {
        if content.is_empty() {
            return Err("prompt content must not be empty".to_string());
        }
        let tx = self.command_tx(agent_id)?;
        // A turn of a durable chat (one with an accept hook) ends its
        // scheduled resume. The driver runs the hook before the agent sees
        // the prompt, so the signal precedes any limit the turn reaches.
        let on_accept = match on_accept {
            Some(hook) => {
                let claude = self.claude_limit.get().cloned();
                let codex = self.codex_limit.get().cloned();
                let antigravity = self.antigravity_limit.get().cloned();
                let session = session_id.clone();
                Some(Box::new(move || {
                    if let Some(limit) = &claude {
                        limit.turn_started(session.clone());
                    }
                    if let Some(limit) = &codex {
                        limit.turn_started(session.clone());
                    }
                    if let Some(limit) = &antigravity {
                        limit.turn_started(session);
                    }
                    hook();
                }) as PromptAcceptHook)
            }
            None => None,
        };
        let (accepted_tx, accepted_rx) = oneshot::channel();
        let (completion_tx, completion_rx) = oneshot::channel();
        tx.send(AcpCommand::SendPrompt {
            session_id: session_id.clone(),
            content,
            turn_id,
            on_accept,
            accepted: accepted_tx,
            reply: completion_tx,
        })
        .map_err(|_| "agent thread is no longer running".to_string())?;
        accepted_rx
            .await
            .map_err(|_| "agent thread dropped the prompt acceptance".to_string())??;
        Ok(StartedPrompt {
            completion: completion_rx,
        })
    }

    pub(crate) async fn wait_prompt(
        self: &Arc<Self>,
        started: StartedPrompt,
    ) -> Result<StopReason, String> {
        let StartedPrompt { completion } = started;
        let stop_reason = completion
            .await
            .map_err(|_| "agent thread dropped the prompt reply".to_string())??;
        Ok(stop_reason)
    }

    /// Release the relay tickets of `session_id` after the driver resolved its
    /// parked approvals and questions as cancelled (turn cancel or session
    /// close). Tickets have no timer, so this frees the session's queue slot.
    /// A turn cancel names `agent_id`: only that agent's approvals were
    /// cancelled, and an orchestrated subagent's under the chat stay.
    fn release_session_tickets(&self, session_id: &str, agent_id: Option<&AgentId>) {
        for sink in &self.sinks {
            if let Some(relay) = sink.as_ws_relay() {
                relay.release_session_tickets(session_id, agent_id);
            }
        }
    }

    /// Cancel the active turn for a session, resolving pending permissions with
    /// the `cancelled` outcome. No-op (Ok) if there is no active turn.
    pub async fn cancel_prompt(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        let cancelled_session = session_id.0.clone();
        // A user cancel ends the turn immediately for recovery purposes; the
        // in-flight marker must not survive a restart as a fake interruption.
        crate::acp::session_recovery::clear_turn_global(&cancelled_session);
        let result =
            send_command(&tx, |reply| AcpCommand::CancelPrompt { session_id, reply }).await;
        // The driver resolved every parked approval and question of the session
        // as cancelled before it replied, whatever the reply says.
        self.release_session_tickets(&cancelled_session, Some(agent_id));
        result
    }

    /// Stop subagent `subagent_id` of chat `root_session_id`. Converges: a
    /// subagent whose work already ended answers `AlreadyEnded` and nothing
    /// is sent. The agent confirms a stop on the subagent's record. An
    /// orchestrated run answers from the orchestrator engine first; only a
    /// run the engine does not know falls through to the agent.
    pub(crate) async fn stop_subagent(
        &self,
        agent_id: &AgentId,
        root_session_id: String,
        subagent_id: String,
    ) -> Result<crate::acp::subagents::StopSubagentOutcome, crate::acp::subagents::StopSubagentError>
    {
        use crate::acp::subagents::StopSubagentError;
        if let Some(engine) = crate::acp::orchestrator::installed() {
            if let Some(result) = engine.stop_from_ui(&root_session_id, &subagent_id).await {
                return result
                    .map(stop_outcome_to_wire)
                    .map_err(stop_error_from_engine);
            }
        }
        let subagent = crate::logging::redact_session_id(&subagent_id);
        let chat = crate::logging::redact_session_id(&root_session_id);
        log::info!("[acp] stop of subagent {subagent} in chat {chat} requested");
        let result = match self.command_tx(agent_id) {
            Err(_) => Err(StopSubagentError::UnknownAgent),
            Ok(tx) => {
                let (reply, reply_rx) = oneshot::channel();
                let command = AcpCommand::StopSubagent {
                    root_session_id,
                    subagent_id,
                    reply,
                };
                match tx.send(command) {
                    Err(_) => Err(StopSubagentError::Failed(
                        "agent thread is no longer running".to_string(),
                    )),
                    Ok(()) => reply_rx.await.unwrap_or_else(|_| {
                        Err(StopSubagentError::Failed(
                            "agent thread dropped the reply".to_string(),
                        ))
                    }),
                }
            }
        };
        match &result {
            Ok(outcome) => {
                log::info!("[acp] stop of subagent {subagent} in chat {chat}: {outcome:?}")
            }
            Err(StopSubagentError::Failed(error)) => {
                log::warn!("[acp] stop of subagent {subagent} in chat {chat} failed: {error}")
            }
            Err(refusal) => {
                log::info!("[acp] stop of subagent {subagent} in chat {chat} refused: {refusal:?}")
            }
        }
        result
    }

    /// Upsert an orchestrated subagent's record into the chat it renders in,
    /// on the chat's agent driver, and deliver its card. The engine's one
    /// write path into a chat: persistence, relay and reopened chats read
    /// the same record.
    pub(crate) async fn upsert_subagent_record(
        &self,
        agent_id: &AgentId,
        record: crate::acp::subagents::Subagent,
        content: Option<String>,
    ) -> Result<(), String> {
        self.upsert_subagent_record_with(agent_id, record, content, false)
            .await
    }

    /// Deliver an orchestrated subagent card that explicitly transitions an
    /// idle run back to running (`subagent_send` resume).
    pub(crate) async fn resume_subagent_record(
        &self,
        agent_id: &AgentId,
        record: crate::acp::subagents::Subagent,
    ) -> Result<(), String> {
        self.upsert_subagent_record_with(agent_id, record, None, true)
            .await
    }

    async fn upsert_subagent_record_with(
        &self,
        agent_id: &AgentId,
        record: crate::acp::subagents::Subagent,
        content: Option<String>,
        allow_resume: bool,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::UpsertSubagent {
            record,
            content,
            allow_resume,
            reply,
        })
        .await
    }

    /// Issue #837 split-brain guard: reject a reopen (`session/load` /
    /// `session/resume`) when a DIFFERENT live agent owns the session and its
    /// driver still has a prompt turn in flight for it. Reusing the same
    /// agent, an owner that went idle, or an unowned session all pass. The
    /// conservative rejection keeps the original agent as the sole prompt
    /// receiver instead of transferring ownership silently.
    async fn reject_session_owned_by_other_mid_turn(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
    ) -> Result<(), String> {
        let other_owners: Vec<AgentId> = {
            let agents = self.agents.lock();
            agents
                .keys()
                .filter(|id| *id != agent_id)
                .cloned()
                .collect()
        };
        for owner in other_owners {
            // Ownership + turn state both come from the owner's own driver —
            // the authoritative sources (`OwnsSession`/`IsTurnActive`).
            let owned = match self.owns_session(&owner, session_id.clone()).await {
                Ok(owned) => owned,
                Err(error) => {
                    // The candidate owner vanished mid-query (crash/kill); it
                    // cannot hold a live turn — skip it.
                    log::debug!(
                        "[acp] ownership query failed for agent {}: {error}",
                        owner.0
                    );
                    continue;
                }
            };
            if !owned {
                continue;
            }
            let turn_active = self
                .is_turn_active(&owner, session_id.clone())
                .await
                .unwrap_or(false);
            if turn_active {
                log::warn!(
                    "[acp] session {} reopen rejected: owned by live agent {} with a turn in \
                     flight ({})",
                    crate::logging::redact_session_id(&session_id.0),
                    owner.0,
                    ACP_SESSION_OWNED_BY_OTHER
                );
                return Err(format!(
                    "{ACP_SESSION_OWNED_BY_OTHER}: session {} is owned by live agent {} with a                      turn in flight; stop that agent or wait for the turn to complete",
                    session_id.0, owner.0
                ));
            }
        }
        Ok(())
    }

    /// Verify that a live agent's authoritative driver owns this session.
    /// Web prompt handling calls this before claiming a turn or mutating replay.
    pub async fn owns_session(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::OwnsSession { session_id, reply }).await
    }

    /// Query the authoritative driver turn state through the agent channel.
    pub async fn is_turn_active(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<bool, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::IsTurnActive { session_id, reply }).await
    }

    /// Await authoritative turn completion without polling or sleeps.
    pub async fn wait_turn_idle(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::WaitTurnIdle { session_id, reply }).await
    }

    /// Set the session's active mode.
    pub async fn set_mode(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        mode_id: String,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SetMode {
            session_id,
            mode_id,
            reply,
        })
        .await
    }

    /// Enable or disable the host-level full-access auto-approval switch for a
    /// session: while enabled every `session/request_permission` of the
    /// session is answered with an allow option by the host instead of
    /// surfacing an approval card. Works for every ACP engine, including ones
    /// that advertise no native bypass mode (e.g. Antigravity).
    pub async fn set_session_full_access(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        enabled: bool,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SetSessionFullAccess {
            session_id,
            enabled,
            reply,
        })
        .await
    }

    /// True when `session_id` is in host-level full access or its engine-native
    /// mode is a bypass/unrestricted mode. Synchronous so the Comu host can
    /// inherit the chat's permission setting without blocking on the driver.
    #[must_use]
    pub fn session_has_full_access(&self, session_id: &str) -> bool {
        self.session_access.has_full_access(session_id)
    }

    /// The authoritative permission DTO of the live agent owning `session_id`
    /// (or the conservative default when no live agent owns it).
    pub async fn session_permission(
        &self,
        session_id: &SessionId,
    ) -> crate::acp::session::SessionPermissionDto {
        for agent_id in self.list_agents() {
            if let Ok(true) = self.owns_session(&agent_id, session_id.clone()).await {
                if let Ok(tx) = self.command_tx(&agent_id) {
                    if let Ok(dto) = send_command(&tx, |reply| AcpCommand::SessionPermission {
                        session_id: session_id.clone(),
                        reply,
                    })
                    .await
                    {
                        return dto;
                    }
                }
            }
        }
        crate::acp::session::SessionPermissionDto::default()
    }

    /// Native modes advertised by the engine for a session on `agent_id`.
    pub async fn session_advertised_modes(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
    ) -> Result<Vec<String>, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SessionAdvertisedModes {
            session_id,
            reply,
        })
        .await
    }

    /// Apply one of the unified permission tiers to a session through the
    /// same native-mode-or-host-managed contract every chat surface uses,
    /// then confirm the host's authoritative DTO matches the requested tier.
    pub async fn apply_session_permission_tier(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        tier: crate::acp::session::PermissionTier,
    ) -> Result<(), String> {
        let advertised = self
            .session_advertised_modes(agent_id, session_id.clone())
            .await?;
        let native = crate::acp::session::native_mode_for_tier(&advertised, tier)
            .map(str::to_string);
        match (native, tier) {
            (Some(mode_id), _) => {
                self.set_mode(agent_id, session_id.clone(), mode_id).await?;
            }
            (None, crate::acp::session::PermissionTier::FullAccess) => {
                self.set_session_full_access(agent_id, session_id.clone(), true)
                    .await?;
            }
            (None, _) => {
                self.set_mode(agent_id, session_id.clone(), tier.as_mode_id().to_string())
                    .await?;
            }
        }
        let tx = self.command_tx(agent_id)?;
        let dto: crate::acp::session::SessionPermissionDto =
            send_command(&tx, |reply| AcpCommand::SessionPermission {
                session_id,
                reply,
            })
            .await?;
        if !dto.confirmed || dto.effective_tier != tier {
            return Err(format!(
                "permission tier {} was not confirmed by the host (effective {}, confirmed {})",
                tier.as_mode_id(),
                dto.effective_tier.as_mode_id(),
                dto.confirmed
            ));
        }
        Ok(())
    }

    /// Enable or disable full access on the live agent that currently owns
    /// `session_id`, for callers that only hold the session id (the desktop
    /// Tauri command). Errors when no live agent owns the session.
    pub async fn set_session_full_access_for_session(
        &self,
        session_id: SessionId,
        enabled: bool,
    ) -> Result<(), String> {
        for agent_id in self.list_agents() {
            if let Ok(true) = self.owns_session(&agent_id, session_id.clone()).await {
                return self
                    .set_session_full_access(&agent_id, session_id, enabled)
                    .await;
            }
        }
        Err(format!(
            "no live agent owns session {}",
            crate::logging::redact_session_id(&session_id.0)
        ))
    }

    /// Set the session's active model.
    pub async fn set_model(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        model_id: String,
    ) -> Result<(), String> {
        self.set_model_with_options(agent_id, session_id, model_id)
            .await
            .map(|_| ())
    }

    /// Set an option, returning its snapshot if the agent supplied one.
    pub(crate) async fn set_config_option(
        &self,
        agent_id: &AgentId,
        session_id: SessionId,
        config_id: String,
        value: ConfigOptionValue,
    ) -> Result<Option<Vec<SessionConfigOption>>, String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::SetConfigOption {
            session_id,
            config_id,
            value,
            reply,
        })
        .await
    }

    /// Route a permission decision back to a waiting agent request.
    ///
    /// `option_id == None` resolves the request with `cancelled`; `Some(id)`
    /// resolves it with the selected option.
    pub async fn respond_permission(
        &self,
        agent_id: &AgentId,
        request_id: String,
        option_id: Option<String>,
    ) -> Result<(), String> {
        let outcome = match option_id {
            Some(id) => RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(id)),
            None => RequestPermissionOutcome::Cancelled,
        };
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::RespondPermission {
            request_id,
            outcome,
            reply,
        })
        .await
    }

    /// Route a chat MCP-install decision to the parked host tool. Secret
    /// values stay inside `decision` and are not logged here. `session_id`
    /// must be the session the install is parked on.
    pub fn answer_mcp_install(
        &self,
        request_id: &str,
        session_id: &str,
        decision: crate::acp::host_mcp::mcp_install::McpInstallDecision,
    ) -> Result<(), crate::acp::host_mcp::mcp_install::McpInstallAnswerError> {
        self.host_plan_server
            .answer_mcp_install(request_id, session_id, decision)
    }

    #[cfg(test)]
    pub fn host_plan_server_for_tests(&self) -> Arc<crate::acp::host_mcp::parent::HostPlanServer> {
        Arc::clone(&self.host_plan_server)
    }

    /// The shared host tool server, for wiring the orchestrator at install.
    pub(crate) fn host_plan_server(&self) -> Arc<crate::acp::host_mcp::parent::HostPlanServer> {
        Arc::clone(&self.host_plan_server)
    }

    /// Route a structured-question answer (issue #411) back to a waiting agent
    /// request.
    ///
    /// `values == None` resolves the question as cancelled; `Some(values)`
    /// resolves it with the selected option values (exactly-once: the first
    /// answer wins; a later `answer_question` for the same id gets
    /// `"unknown question request"`, surfaced as `Ok(())` by the command
    /// wrapper).
    pub async fn answer_question(
        &self,
        agent_id: &AgentId,
        question_id: String,
        values: Option<Vec<String>>,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::AnswerQuestion {
            question_id,
            values,
            reply,
        })
        .await
    }

    /// Run the ACP `authenticate` method for an agent with the given method id
    /// (one of the ids advertised in the `initialize` response).
    pub async fn authenticate(
        &self,
        agent_id: &AgentId,
        method_id: String,
        credential: Option<AuthCredential>,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::Authenticate {
            method_id,
            credential,
            reply,
        })
        .await
    }

    /// Complete a pending elicitation. `action` is `accept`, `decline`, or `cancel`.
    pub async fn respond_elicitation(
        &self,
        agent_id: &AgentId,
        request_id: String,
        action: String,
        content: Option<serde_json::Map<String, Value>>,
    ) -> Result<(), String> {
        let tx = self.command_tx(agent_id)?;
        send_command(&tx, |reply| AcpCommand::RespondElicitation {
            request_id,
            action,
            content,
            reply,
        })
        .await
    }

    /// Replay a user-pasted loopback OAuth redirect against the agent's own
    /// callback listener (the paste-back half of the headless browser-auth
    /// flow, spec-acp-terminal-auth).
    ///
    /// The agent's listener binds the port embedded in the pasted URL, so the
    /// replay needs no port knowledge: `browser_shim::deliver_auth_redirect`
    pub async fn deliver_auth_redirect(
        &self,
        agent_id: &AgentId,
        url: String,
    ) -> Result<u16, String> {
        if !self.agents.lock().contains_key(agent_id) {
            return Err(format!("unknown agent: {agent_id}"));
        }
        crate::acp::browser_shim::deliver_auth_redirect(&url).await
    }

    /// Kill an agent: stop its driver thread and join it. Idempotent. Every
    /// sink sees `session_closed` for each live session, then
    /// `agent_disconnected` with reason `killed`.
    pub async fn kill(&self, agent_id: &AgentId) -> Result<(), String> {
        self.stop_agent(agent_id, ExitIntent::Killed).await
    }

    /// Delete a persisted session. A quick chat stops every live agent that
    /// owns the session, and the agent id stored at create, before the folder
    /// and the record are removed. A project chat and an older unassigned
    /// chat only remove the record.
    pub async fn delete_persisted_session(
        &self,
        persistence: &SessionPersistence,
        session_id: &str,
    ) -> Result<(), SessionPersistenceError> {
        self.forget_launch_recipe(session_id, None);
        self.claude_agent.forget_chat_account(session_id);
        self.codex_agent.forget_chat_account(session_id);
        self.antigravity_agent.forget_chat_account(session_id);
        // The session's persisted routing binding is part of the deleted
        // session's lifecycle: drop it even when the record was already gone
        // so no orphan binding can be revived by a reopened id.
        if let Some(app_data) = persistence.root().parent() {
            match crate::routing::SessionBindings::new(app_data).delete(session_id) {
                Ok(true) => log::info!(
                    "[routing] removed session binding for deleted session {}",
                    crate::logging::redact_session_id(session_id)
                ),
                Ok(false) => {}
                Err(error) => log::warn!(
                    "[routing] could not remove session binding for deleted session {}: {error}",
                    crate::logging::redact_session_id(session_id)
                ),
            }
        }
        if let Ok(metadata) = persistence.metadata(session_id) {
            if metadata.kind == crate::acp::session_persistence::SessionKind::Quick {
                // `runtime_agent_id` is the agent from create. Reopen starts a
                // new agent and does not rewrite that field.
                self.stop_quick_chat_agents(session_id, metadata.runtime_agent_id.as_deref())
                    .await;
            }
        }
        persistence.delete_session(session_id).await
    }

    /// Stop the live owners of a quick chat, then the stored create-time id.
    /// An unknown or already-stopped id is success. The caller removes the
    /// folder only after this returns.
    async fn stop_quick_chat_agents(&self, session_id: &str, recorded_agent_id: Option<&str>) {
        let live: Vec<AgentId> = self.agents.lock().keys().cloned().collect();
        let mut stop = Vec::new();
        for agent_id in live {
            match self
                .owns_session(&agent_id, SessionId::new(session_id))
                .await
            {
                Ok(true) => stop.push(agent_id),
                Ok(false) => {}
                Err(error) => {
                    log::warn!(
                        "[quick-chat] ownership query failed before delete session_id={} \
                         agent_id={} error={error}",
                        crate::logging::redact_session_id(session_id),
                        agent_id.0
                    );
                }
            }
        }
        if let Some(agent_id) = recorded_agent_id.filter(|id| !id.is_empty()) {
            let recorded = AgentId(agent_id.to_string());
            if !stop.contains(&recorded) {
                stop.push(recorded);
            }
        }
        for agent_id in stop {
            log::info!(
                "[quick-chat] stopping agent before delete session_id={} agent_id={}",
                crate::logging::redact_session_id(session_id),
                agent_id.0
            );
            let _ = self.kill(&agent_id).await;
        }
    }

    /// Stop an agent for the idle reaper: same teardown as [`Self::kill`], but
    /// announced with reason `reaped`.
    pub async fn reap_agent(&self, agent_id: &AgentId) -> Result<(), String> {
        self.stop_agent(agent_id, ExitIntent::Reaped).await
    }

    /// [`Self::kill`] without the join, for callers that cannot await (a
    /// `Drop`). The driver still winds down and kills the agent process; only
    /// the wait for its thread is skipped. Idempotent.
    pub(crate) fn kill_detached(&self, agent_id: &AgentId) {
        drop(self.detach_agent(agent_id, ExitIntent::Killed));
    }

    async fn stop_agent(&self, agent_id: &AgentId, intent: ExitIntent) -> Result<(), String> {
        if let Some(handle) = self.detach_agent(agent_id, intent) {
            // Bounded join: a wedged agent must never make `kill` hang.
            join_thread_bounded(handle).await;
        }
        Ok(())
    }

    /// Deregister the agent and ask its driver to shut down. Returns the
    /// driver thread to join, or `None` when the agent is already gone.
    fn detach_agent(&self, agent_id: &AgentId, intent: ExitIntent) -> Option<JoinHandle<()>> {
        // The exit intent is recorded under the same `agents` lock the
        // driver's self-reap removes its entry under, so a teardown that races
        // this stop either removed the entry first (nothing to stop) or reads
        // the intent already set and announces `killed`/`reaped`.
        let entry = {
            let mut agents = self.agents.lock();
            let entry = agents.remove(agent_id);
            if let Some(entry) = &entry {
                entry.exit.set(intent);
            }
            entry
        };
        // The bot's overlay lives exactly as long as its process.
        self.forget_bot_overlay(agent_id);
        self.forget_provider_agent(agent_id);
        self.launches.lock().remove(agent_id);
        // Orchestrated runs whose parent agent is this one stop with it in
        // the driver teardown (`settle_orphaned_runs`), which every exit runs.
        //
        // The agent's prompts can never be answered, so release them and
        // their queue slots now instead of waiting for the teardown's
        // `agent_disconnected` (a wedged driver may take the whole join bound
        // to tear down). This runs even when the agent already reaped itself:
        // an orchestrated child's own disconnect reaches only its private
        // sinks, so the kill its run's settle sends is the only release of
        // the prompts it raised on its chat.
        for sink in &self.sinks {
            if let Some(relay) = sink.as_ws_relay() {
                relay.release_agent_tickets(agent_id);
            }
        }
        let mut entry = entry?;
        log::info!("[acp] stopping agent {agent_id} ({intent:?})");

        // Ask the driver loop to wind down, then drop the sender so the loop
        // ends even if the Shutdown was not observed.
        let _ = entry.command_tx.send(AcpCommand::Shutdown);
        drop(entry.command_tx);
        entry.join_handle.take()
    }

    /// Kill all agents and surface join/persistence durability failures.
    ///
    /// This is the process-exit path (standalone SIGTERM and desktop exit),
    /// not a single-agent kill. It flags process shutdown under the `agents`
    /// lock BEFORE draining so a spawn that finishes init concurrently is
    /// refused at registration rather than inserted past the drain (a driver
    /// nobody stops/joins, and a session writer that would outlive
    /// `shutdown_persistence` without a closed status). The persistence flag
    /// tells each live driver to leave its session writer installed so
    /// `shutdown_persistence` can append the #842 interrupted marker and
    /// persist status `Closed`. [`Self::kill`] sets neither flag.
    pub async fn kill_all_checked(&self) -> Result<(), String> {
        let entries: Vec<(AgentId, AgentEntry)> = {
            let mut agents = self.agents.lock();
            // Both stores happen under the same lock `spawn_with_sinks` checks
            // them under, so a registration cannot interleave between the flag
            // being set and the map being emptied.
            self.process_shutdown.store(true, Ordering::Release);
            if let Some(persistence) = &self.persistence {
                persistence.begin_process_shutdown();
            }
            agents.drain().collect()
        };

        let mut handles = Vec::new();
        for (_, mut entry) in entries {
            entry.exit.set(ExitIntent::Shutdown);
            let _ = entry.command_tx.send(AcpCommand::Shutdown);
            drop(entry.command_tx);
            if let Some(handle) = entry.join_handle.take() {
                handles.push(handle);
            }
        }

        if handles.is_empty() {
            if let Some(persistence) = &self.persistence {
                persistence
                    .flush_all()
                    .await
                    .map_err(|error| error.to_string())?;
            }
            return Ok(());
        }

        // Bounded join across all threads so app exit can't hang on one stuck
        // agent. We join concurrently and cap the total wait at JOIN_TIMEOUT.
        let join_all = tokio::task::spawn_blocking(move || {
            for handle in handles {
                let _ = handle.join();
            }
        });
        tokio::time::timeout(JOIN_TIMEOUT, join_all)
            .await
            .map_err(|_| format!("agent shutdown exceeded {JOIN_TIMEOUT:?}"))?
            .map_err(|error| error.to_string())?;
        if let Some(persistence) = &self.persistence {
            persistence
                .flush_all()
                .await
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn install_test_agent_with_sessions(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
    ) {
        self.install_test_agent_with_turns(agent_id, sessions, Vec::new(), false);
    }

    /// Prompt-flow fake driver: answers the commands `handle_send_prompt`
    /// needs without a real agent binary, and reproduces the real command
    /// loop for `SendPrompt` through [`FakeDriver`] (real `DriverState`
    /// single-flight → `ACP_TURN_IN_PROGRESS`, the accept hook before the
    /// turn starts, and the real terminator helpers). `turns` scripts the
    /// outcome of successive prompts (default: `EndTurn`); `emit_chunk` makes
    /// the driver emit an agent `message_chunk` immediately after accepting.
    #[cfg(test)]
    pub(crate) fn install_test_agent_with_turns(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        turns: Vec<FakeTurn>,
        emit_chunk: bool,
    ) {
        let driver = FakeDriver::new(self.sinks.clone(), agent_id.clone(), turns, emit_chunk);
        self.install_fake_driver_agent(agent_id, sessions, driver);
    }

    /// [`Self::install_test_agent_with_turns`] with the first prompt's accept
    /// ack withheld until `accept_gate` fires: the driver has accepted and runs
    /// the turn, but `start_prompt` stays pending.
    #[cfg(test)]
    pub(crate) fn install_test_agent_with_gated_accept(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        turns: Vec<FakeTurn>,
        accept_gate: oneshot::Receiver<()>,
    ) {
        let driver = FakeDriver::new(self.sinks.clone(), agent_id.clone(), turns, false)
            .with_accept_gate(accept_gate);
        self.install_fake_driver_agent(agent_id, sessions, driver);
    }

    /// [`Self::install_test_agent_with_turns`] plus scripted `authenticate`
    /// outcomes (slow / failing / crashing handler) — the relay-fault harness
    /// fixture. Successive `authenticate` requests consume `auths` in order;
    /// once exhausted they answer `Ok` immediately.
    #[cfg(test)]
    pub(crate) fn install_test_agent_with_scripts(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        turns: Vec<FakeTurn>,
        emit_chunk: bool,
        auths: Vec<FakeAuth>,
    ) {
        let driver = FakeDriver::new(self.sinks.clone(), agent_id.clone(), turns, emit_chunk)
            .with_auths(auths);
        self.install_fake_driver_agent(agent_id, sessions, driver);
    }

    #[cfg(test)]
    fn install_fake_driver_agent(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        driver: FakeDriver,
    ) {
        self.remember_test_sessions(&agent_id, &sessions);
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::OwnsSession { session_id, reply } => {
                        let _ = reply.send(Ok(sessions.contains(&session_id.0)));
                    }
                    AcpCommand::SessionIds { reply } => {
                        let _ = reply.send(Ok(sessions.iter().cloned().collect::<Vec<_>>()));
                    }
                    AcpCommand::IsTurnActive { session_id, reply } => {
                        let _ = reply.send(Ok(driver.is_turn_active(&session_id.0)));
                    }
                    // Story 10 (cross-client continuity): `IsEphemeralSession`
                    // → false (so the accepted `user_prompt` is the durable
                    // transcript the cross-client restore test reads back via
                    // `handle_get_session_payload`).
                    AcpCommand::IsEphemeralSession { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    // Story 8: the fake driver's promote is a no-op Ok — nothing
                    // is ephemeral in this harness, and idempotent Ok is the
                    // contract for an already-durable session.
                    AcpCommand::PromoteSession { reply, .. } => {
                        let _ = reply.send(Ok(()));
                    }
                    AcpCommand::SendPrompt {
                        session_id,
                        turn_id,
                        on_accept,
                        accepted,
                        reply,
                        ..
                    } => driver.send_prompt(session_id, turn_id, on_accept, accepted, reply),
                    AcpCommand::CancelPrompt { session_id, reply } => {
                        driver.cancel(&session_id.0);
                        let _ = reply.send(Ok(()));
                    }
                    AcpCommand::Authenticate { reply, .. } => driver.authenticate(reply),
                    AcpCommand::RespondElicitation { reply, .. } => {
                        let _ = reply.send(Ok(()));
                    }
                    // Unhandled commands are silently dropped (same behavior
                    // as the prior `if let`). A reply-bearing variant dropped
                    // here will cause the caller to hang — future tests that
                    // add new commands should add a dedicated match arm.
                    _ => {}
                }
            }
        });
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities: AgentCapabilities::default(),
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
    }

    /// Issue #837 reaper fixture: a fake driver owning exactly `sessions`,
    /// reporting `active_turn` for every owned session and `ephemeral` for
    /// session membership. Records `DisposeEphemeralSession` + `Shutdown`
    /// deliveries in the returned [`ReapRecord`] so the reaper tests can
    /// observe what the loop did to the agent.
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    pub(crate) fn install_test_agent_with_reap_state(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        active_turn: bool,
        ephemeral: bool,
    ) -> Arc<ReapRecord> {
        self.install_test_agent_with_reap_state_recovery(
            agent_id, sessions, active_turn, ephemeral, true,
        )
    }

    /// Reaper fixture with explicit adapter recovery capability (for the
    /// "durable sessions are never unloaded when the adapter cannot reopen
    /// them" protection).
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    pub(crate) fn install_test_agent_with_reap_state_recovery(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        active_turn: bool,
        ephemeral: bool,
        recoverable: bool,
    ) -> Arc<ReapRecord> {
        let record = Arc::new(ReapRecord {
            disposed: Mutex::new(Vec::new()),
            shut_down: Mutex::new(false),
            activity: Mutex::new(crate::acp::AgentActivity {
                active_turns: usize::from(active_turn),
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
            }),
            probes: Mutex::new(0),
            turn_begins_at_probe: Mutex::new(None),
            touch_at_probe: Mutex::new(None),
        });
        let record_for_task = record.clone();
        self.remember_test_sessions(&agent_id, &sessions);
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::OwnsSession { session_id, reply } => {
                        let _ = reply.send(Ok(sessions.contains(&session_id.0)));
                    }
                    AcpCommand::SessionIds { reply } => {
                        let _ = reply.send(Ok(sessions.iter().cloned().collect::<Vec<_>>()));
                    }
                    AcpCommand::IsTurnActive { reply, .. } => {
                        let _ = reply.send(Ok(record_for_task.activity.lock().active_turns > 0));
                    }
                    AcpCommand::ActivityProbe { reply } => {
                        let probe = {
                            let mut probes = record_for_task.probes.lock();
                            *probes += 1;
                            *probes
                        };
                        if *record_for_task.turn_begins_at_probe.lock() == Some(probe) {
                            record_for_task.activity.lock().active_turns = 1;
                        }
                        if *record_for_task.touch_at_probe.lock() == Some(probe) {
                            record_for_task.activity.lock().last_active_at +=
                                std::time::Duration::from_secs(1);
                        }
                        let _ = reply.send(Ok(*record_for_task.activity.lock()));
                    }
                    AcpCommand::IsEphemeralSession { session_id, reply } => {
                        let _ = reply.send(Ok(ephemeral && sessions.contains(&session_id.0)));
                    }
                    AcpCommand::DisposeEphemeralSession { session_id, reply } => {
                        // Mirrors the real command loop: only an ephemeral
                        // session owned by this driver can be disposed.
                        if !(ephemeral && sessions.contains(&session_id.0)) {
                            let _ = reply.send(Err("session is not ephemeral".to_string()));
                            continue;
                        }
                        record_for_task.disposed.lock().push(session_id.0);
                        let _ = reply.send(Ok(()));
                    }
                    AcpCommand::Shutdown => {
                        *record_for_task.shut_down.lock() = true;
                    }
                    _ => {}
                }
            }
        });
        // The reaper only unloads agents whose durable sessions can be
        // reopened safely; tests choose the capability explicitly.
        let mut capabilities = AgentCapabilities::default();
        if recoverable {
            capabilities.load_session = true;
        }
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities,
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
        record
    }

    /// CAP-11 (VG2): install a test agent whose capabilities pass
    /// `gate_resume_session` (`sessionCapabilities.resume` advertised) and
    /// whose command loop answers `AcpCommand::ResumeSession` with an empty ok
    /// outcome, so `handle_resume_session`'s success path is reachable from
    /// the WS layer. `OwnsSession` behaves like
    /// `install_test_agent_with_sessions`. `session/new` answers with the id
    /// `sess-created`. The returned receiver gets the MCP list of every
    /// `session/new` and `session/resume`, in arrival order.
    #[cfg(test)]
    pub(crate) fn install_test_agent_with_resume(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
    ) -> mpsc::UnboundedReceiver<Option<Vec<McpServer>>> {
        self.install_test_agent_with_resume_inner(agent_id, sessions, false, Vec::new())
    }

    #[cfg(test)]
    pub(crate) fn install_test_agent_with_ephemeral_resume(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        roots: Vec<(String, std::path::PathBuf)>,
    ) -> mpsc::UnboundedReceiver<Option<Vec<McpServer>>> {
        self.install_test_agent_with_resume_inner(agent_id, sessions, true, roots)
    }

    #[cfg(test)]
    fn install_test_agent_with_resume_inner(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        ephemeral_sessions: bool,
        roots: Vec<(String, std::path::PathBuf)>,
    ) -> mpsc::UnboundedReceiver<Option<Vec<McpServer>>> {
        let (sent_tx, sent_rx) = mpsc::unbounded_channel();
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::NewSession {
                        mcp_servers, reply, ..
                    } => {
                        let _ = sent_tx.send(Some(mcp_servers));
                        let _ = reply.send(Ok(NewSessionOutcome {
                            session_id: SessionId("sess-created".to_string()),
                            modes: None,
                            models: None,
                            config_options: None,
                            cwd: None,
                            antigravity_tier: None,
                            agent_id: None,
                            session_binding: None,
                        }));
                    }
                    AcpCommand::OwnsSession { session_id, reply } => {
                        let _ = reply.send(Ok(sessions.contains(&session_id.0)));
                    }
                    AcpCommand::SessionIds { reply } => {
                        let _ = reply.send(Ok(sessions.iter().cloned().collect::<Vec<_>>()));
                    }
                    AcpCommand::SessionRoots { reply } => {
                        let _ = reply.send(Ok(roots.clone()));
                    }
                    AcpCommand::IsTurnActive { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    AcpCommand::IsEphemeralSession { session_id, reply } => {
                        let _ =
                            reply.send(Ok(ephemeral_sessions && sessions.contains(&session_id.0)));
                    }
                    AcpCommand::ResumeSession {
                        mcp_servers, reply, ..
                    } => {
                        let _ = sent_tx.send(mcp_servers);
                        let _ = reply.send(Ok(SessionReopenOutcome {
                            modes: None,
                            models: None,
                            config_options: None,
                            answered_by_host: false,
                        }));
                    }
                    AcpCommand::LoadSession {
                        mcp_servers, reply, ..
                    } => {
                        let _ = sent_tx.send(mcp_servers);
                        let _ = reply.send(Ok(SessionReopenOutcome {
                            modes: None,
                            models: None,
                            config_options: None,
                            answered_by_host: false,
                        }));
                    }
                    _ => {}
                }
            }
        });
        let mut capabilities = AgentCapabilities::default();
        capabilities.session_capabilities.resume =
            Some(agent_client_protocol::schema::v1::SessionResumeCapabilities::default());
        capabilities.load_session = true;
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities,
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
        sent_rx
    }

    /// Fixture for the "agent already resolved it" race: the fake driver
    /// answers every permission response / question / elicitation answer with
    /// the driver's `unknown … request` error (no outstanding `Responder`).
    #[cfg(test)]
    pub(crate) fn install_test_agent_without_responders(&self, agent_id: AgentId) {
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::RespondPermission {
                        request_id, reply, ..
                    } => {
                        let _ =
                            reply.send(Err(format!("unknown permission request: {request_id}")));
                    }
                    AcpCommand::AnswerQuestion {
                        question_id, reply, ..
                    } => {
                        let _ = reply.send(Err(format!("unknown question request: {question_id}")));
                    }
                    AcpCommand::RespondElicitation {
                        request_id, reply, ..
                    } => {
                        let _ =
                            reply.send(Err(format!("unknown elicitation request: {request_id}")));
                    }
                    _ => {}
                }
            }
        });
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities: AgentCapabilities::default(),
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
    }

    /// Destructive-op guard fixture: the fake driver owns `sessions`, each
    /// with its own workspace root and turn state (`(session id, root,
    /// active turn)`). Answers `SessionIds`/`SessionRoots`/`IsTurnActive`.
    #[cfg(test)]
    pub(crate) fn install_test_agent_with_session_roots(
        &self,
        agent_id: AgentId,
        sessions: Vec<(String, PathBuf, bool)>,
    ) {
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::SessionIds { reply } => {
                        let _ =
                            reply.send(Ok(sessions.iter().map(|(id, ..)| id.clone()).collect()));
                    }
                    AcpCommand::SessionRoots { reply } => {
                        let _ = reply.send(Ok(sessions
                            .iter()
                            .map(|(id, root, _)| (id.clone(), root.clone()))
                            .collect()));
                    }
                    AcpCommand::IsTurnActive { session_id, reply } => {
                        let _ = reply.send(Ok(sessions
                            .iter()
                            .any(|(id, _, active)| *id == session_id.0 && *active)));
                    }
                    // The orchestrator engine's card writes answer Ok here;
                    // the cards themselves are asserted through the engine
                    // tests' real spawn paths.
                    AcpCommand::UpsertSubagent { reply, .. } => {
                        let _ = reply.send(Ok(()));
                    }
                    _ => {}
                }
            }
        });
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities: AgentCapabilities::default(),
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
    }

    /// Issue #837 split-brain-guard fixture: the fake driver owns exactly
    /// `sessions` and reports `active_turn` for every owned session. Answers
    /// `SessionIds`/`OwnsSession`/`IsTurnActive`/`IsEphemeralSession` (the
    /// guard's queries) — `ResumeSession` is NOT answered so a guard that
    /// wrongly passes blocks the test instead of silently succeeding.
    #[cfg(test)]
    pub(crate) fn install_test_agent_with_mid_turn_session(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
        active_turn: bool,
    ) {
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::OwnsSession { session_id, reply } => {
                        let _ = reply.send(Ok(sessions.contains(&session_id.0)));
                    }
                    AcpCommand::SessionIds { reply } => {
                        let _ = reply.send(Ok(sessions.iter().cloned().collect::<Vec<_>>()));
                    }
                    AcpCommand::IsTurnActive { reply, .. } => {
                        let _ = reply.send(Ok(active_turn));
                    }
                    AcpCommand::IsEphemeralSession { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    AcpCommand::ResumeSession { reply, .. } => {
                        let _ = reply.send(Err(
                            "guard must reject before reaching session/resume".to_string()
                        ));
                    }
                    _ => {}
                }
            }
        });
        let mut capabilities = AgentCapabilities::default();
        capabilities.session_capabilities.resume =
            Some(agent_client_protocol::schema::v1::SessionResumeCapabilities::default());
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities,
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
    }

    #[cfg(test)]
    pub(crate) fn install_test_agent_with_prompt_gate(
        &self,
        agent_id: AgentId,
        sessions: std::collections::HashSet<String>,
    ) -> (oneshot::Sender<()>, oneshot::Receiver<()>) {
        let (release_tx, release_rx) = oneshot::channel();
        let (entered_tx, entered_rx) = oneshot::channel();
        let (command_tx, mut command_rx) = mpsc::unbounded_channel();
        let driver = FakeDriver::new(
            self.sinks.clone(),
            agent_id.clone(),
            vec![FakeTurn::Hold {
                release: release_rx,
                entered: entered_tx,
            }],
            false,
        );
        tokio::spawn(async move {
            while let Some(command) = command_rx.recv().await {
                match command {
                    AcpCommand::OwnsSession { session_id, reply } => {
                        let _ = reply.send(Ok(sessions.contains(&session_id.0)));
                    }
                    AcpCommand::IsEphemeralSession { reply, .. } => {
                        let _ = reply.send(Ok(false));
                    }
                    AcpCommand::SendPrompt {
                        session_id,
                        turn_id,
                        on_accept,
                        accepted,
                        reply,
                        ..
                    } => driver.send_prompt(session_id, turn_id, on_accept, accepted, reply),
                    AcpCommand::CancelPrompt { session_id, reply } => {
                        driver.cancel(&session_id.0);
                        let _ = reply.send(Ok(()));
                    }
                    _ => {}
                }
            }
        });
        self.agents.lock().insert(
            agent_id,
            AgentEntry {
                command_tx,
                capabilities: AgentCapabilities::default(),
                stable_namespace: None,
                name: "test-agent".to_string(),
                config_id: None,
                join_handle: None,
                exit: Default::default(),
                stamp: SpawnStamp::default(),
            },
        );
        (release_tx, entered_rx)
    }

    /// Desktop compatibility wrapper: logs failures because app-exit callers
    /// cannot return them. Standalone uses `kill_all_checked` directly.
    pub async fn kill_all(&self) {
        if let Err(error) = self.kill_all_checked().await {
            log::error!("[acp] shutdown durability failure: {error}");
        }
    }

    pub async fn shutdown_persistence(&self) -> Result<(), String> {
        match &self.persistence {
            Some(persistence) => persistence
                .shutdown()
                .await
                .map_err(|error| error.to_string()),
            None => Ok(()),
        }
    }
}

/// Whether a failed session creation is an interactive sign-in reply: the
/// renderer still needs the live agent to advertise and run its auth methods,
/// so the host keeps the process until the user signs in or stops it.
fn error_keeps_agent_for_sign_in(error: &str) -> bool {
    error.starts_with(ACP_AUTH_REQUIRED_PREFIX)
        || error.starts_with("ACP_CLAUDE_ACCOUNT_SIGNED_OUT")
        || error.starts_with("ACP_CODEX_ACCOUNT_SIGNED_OUT")
        || error.starts_with("ACP_ANTIGRAVITY_ACCOUNT_SIGNED_OUT")
}

/// Map the engine's stop outcome onto the wire type `stop_subagent` answers
/// with.
fn stop_outcome_to_wire(
    outcome: crate::acp::orchestrator::StopOutcome,
) -> crate::acp::subagents::StopSubagentOutcome {
    match outcome {
        crate::acp::orchestrator::StopOutcome::Sent => {
            crate::acp::subagents::StopSubagentOutcome::Sent
        }
        crate::acp::orchestrator::StopOutcome::AlreadyEnded => {
            crate::acp::subagents::StopSubagentOutcome::AlreadyEnded
        }
    }
}

/// Map the engine's stop error onto the wire type `stop_subagent` answers
/// with.
fn stop_error_from_engine(
    error: crate::acp::orchestrator::StopError,
) -> crate::acp::subagents::StopSubagentError {
    crate::acp::subagents::StopSubagentError::Failed(error.to_string())
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod worktree_branch_tests;
