//! Per-agent driver-thread state.
//!
//! `DriverState` lives on a single agent's dedicated driver thread and is shared
//! (via `Arc<Mutex<..>>`) between that thread's connection event loop and its
//! inbound message handlers. It tracks:
//!   * pending permission requests, so `acp_respond_permission` /
//!     `acp_cancel_prompt` (and prompt completion / disconnect) can resolve them;
//!   * per-session workspace roots (canonicalized `cwd`), so agent-driven `fs`
//!     reads/writes can be scoped to the workspace; and
//!   * per-session active turns, so concurrent prompts on one session are
//!     rejected and an in-flight turn can be signalled to stop after a cancel.
//!
//! It is wrapped in a `Mutex` purely to satisfy the `Send` bound the ACP
//! handler closures require; in practice all access happens on the one driver
//! thread, so the lock is uncontended.

use agent_client_protocol::schema::v1::{
    AvailableCommand, CreateElicitationResponse, RequestPermissionResponse, ToolCallUpdate, ToolKind,
};
use agent_client_protocol::Responder;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{oneshot, watch};

use crate::acp::events::SessionModelState;
use crate::acp::session_persistence::SessionRegistration;

mod activity;
mod standing;
mod background_commands;
mod commands;
mod quota_hits;
pub(crate) mod replay_import;
mod sign_in;
mod subagents;
mod tool_policy;
mod unprompted;
pub(crate) use activity::ActivityClock;
pub use activity::AgentActivity;
pub use background_commands::{BackgroundCommandList, BackgroundCommandsSnapshot};
pub(crate) use background_commands::{BackgroundCommands, TurnEnd};
pub(crate) use sign_in::{RequestElicitationRoute, SignInPrompt, SignInSlot};
pub(crate) use subagents::ChildRoute;
pub use tool_policy::ToolAllowlist;
pub(crate) use tool_policy::{auto_allow_outcome, ToolDecision, PROTECTED_DIRS, PROTECTED_FILES};
pub(crate) use unprompted::UnpromptedWork;
#[cfg(test)]
pub(crate) use unprompted::UNPROMPTED_QUIET;

/// A permission request awaiting the user's decision.
///
/// The `responder` completes the agent's in-flight `session/request_permission`
/// request once the user responds (or the turn is cancelled / drained).
pub(crate) struct PendingPermission {
    pub session_id: String,
    pub tool_call_id: String,
    pub responder: Responder<RequestPermissionResponse>,
}

/// What `begin_close_session` leaves the caller to announce or resolve.
pub(crate) struct ClosingSession {
    /// Whether the session was ephemeral (captured before the marks clear).
    pub was_ephemeral: bool,
    /// Permissions to resolve as cancelled.
    pub pending: Vec<PendingPermission>,
    /// The session's emptied command list, when it listed any.
    pub cleared_commands: Option<BackgroundCommandList>,
}

/// What `dispose_session` leaves the caller to resolve or announce.
pub(crate) struct DisposedSession {
    pub permissions: Vec<PendingPermission>,
    pub questions: Vec<PendingQuestion>,
    pub elicitations: Vec<PendingElicitation>,
    /// The session's emptied command list, when it listed any.
    pub cleared_commands: Option<BackgroundCommandList>,
}

/// A structured question (issue #411) awaiting the user's answer.
///
/// The `responder` completes the agent's in-flight `_session/question` extension
/// request once the user answers (or the turn is cancelled / drained). The
/// response is an untyped JSON value (the ACP extension surface has no typed
/// question response), so the `serde_json::Value` is `Send` and can cross the
/// driver thread boundary inside `DriverState`'s `Arc<Mutex<..>>`.
pub(crate) struct PendingQuestion {
    pub session_id: String,
    pub question_id: String,
    pub responder: Responder<Value>,
}

/// A form or URL elicitation waiting for the user.
pub(crate) struct PendingElicitation {
    pub session_id: String,
    pub responder: Responder<CreateElicitationResponse>,
}

/// True when an engine-native permission/approval mode grants unrestricted
/// access (native bypass / YOLO / skip-all / dontAsk). The host treats these
/// sessions as full access so every embedded host gate (including Comu) agrees
/// with the engine's own approval policy.
#[must_use]
pub fn is_full_access_mode(mode_id: &str) -> bool {
    let normalized: String = mode_id
        .trim()
        .chars()
        .filter(|c| *c != '-' && *c != '_' && !c.is_whitespace())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    matches!(
        normalized.as_str(),
        "bypasspermissions"
            | "bypasspermission"
            | "bypass"
            | "dontask"
            | "fullaccess"
            | "yolo"
            | "auto"
            | "agentfullaccess"
            | "dangerfullaccess"
            | "fullauto"
            | "unrestricted"
            | "autoapproveall"
            | "approveall"
            | "acceptall"
            | "allowall"
            | "alldangerous"
            | "skipall"
            | "skippermissions"
            | "neverask"
            | "dangerouslyskippermissions"
            | "dangerouslybypasspermissions"
            | "skipapprovals"
    )
}

/// Host-managed permission tier mode ids. Engines that advertise no native
/// mode for a tier (OpenCode reports no permission modes at all) get these
/// synthetic ids through `session/set_mode`; the host intercepts them instead
/// of forwarding to the agent and applies the unified Trellis tier itself.
pub const HOST_ASK_MODE_ID: &str = "__host_permission_ask__";
pub const HOST_ACCEPT_EDITS_MODE_ID: &str = "__host_permission_accept_edits__";
pub const HOST_FULL_ACCESS_MODE_ID: &str = "__host_full_access__";

/// The unified three Trellis permission tiers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostPermissionTier {
    Ask,
    AcceptEdits,
    FullAccess,
}

impl HostPermissionTier {
    /// Parse one of the synthetic host permission mode ids.
    #[must_use]
    pub fn from_mode_id(mode_id: &str) -> Option<Self> {
        match mode_id.trim() {
            HOST_ASK_MODE_ID => Some(Self::Ask),
            HOST_ACCEPT_EDITS_MODE_ID => Some(Self::AcceptEdits),
            HOST_FULL_ACCESS_MODE_ID => Some(Self::FullAccess),
            _ => None,
        }
    }

    /// The synthetic id this tier is selected by.
    #[must_use]
    #[allow(dead_code)]
    pub fn as_mode_id(self) -> &'static str {
        match self {
            Self::Ask => HOST_ASK_MODE_ID,
            Self::AcceptEdits => HOST_ACCEPT_EDITS_MODE_ID,
            Self::FullAccess => HOST_FULL_ACCESS_MODE_ID,
        }
    }

    /// Whether this tier auto-approves file-edit tool requests.
    #[must_use]
    #[allow(dead_code)]
    pub fn allows_edits(self) -> bool {
        matches!(self, Self::AcceptEdits | Self::FullAccess)
    }

    /// Whether this tier auto-approves every permission request.
    #[must_use]
    pub fn is_full_access(self) -> bool {
        matches!(self, Self::FullAccess)
    }
}

/// Lock-protected synchronous snapshot of session access state shared between
/// an agent's driver state and the host (`AcpManager`), so the Comu host can
/// check full access without blocking on the driver command channel.
#[derive(Default)]
pub struct SessionAccessRegistry {
    inner: Mutex<SessionAccessInner>,
}

#[derive(Default)]
struct SessionAccessInner {
    full_access: HashSet<String>,
    modes: HashMap<String, String>,
}

impl SessionAccessRegistry {
    pub(crate) fn set_full_access(&self, session_id: &str, enabled: bool) {
        let mut inner = self.inner.lock();
        if enabled {
            inner.full_access.insert(session_id.to_string());
        } else {
            inner.full_access.remove(session_id);
        }
    }

    pub(crate) fn set_mode(&self, session_id: &str, mode_id: Option<&str>) {
        let mut inner = self.inner.lock();
        match mode_id.map(str::trim).filter(|mode| !mode.is_empty()) {
            Some(mode) => {
                inner.modes.insert(session_id.to_string(), mode.to_string());
            }
            None => {
                inner.modes.remove(session_id);
            }
        }
    }

    pub(crate) fn forget(&self, session_id: &str) {
        let mut inner = self.inner.lock();
        inner.full_access.remove(session_id);
        inner.modes.remove(session_id);
    }

    /// True when `session_id` has the host-level full-access switch on or its
    /// current engine-native mode is a bypass/unrestricted mode.
    #[must_use]
    pub fn has_full_access(&self, session_id: &str) -> bool {
        let inner = self.inner.lock();
        inner.full_access.contains(session_id)
            || inner
                .modes
                .get(session_id)
                .is_some_and(|mode| is_full_access_mode(mode))
    }
}

/// Mutable state shared across a single agent's driver thread.
#[derive(Default)]
pub(crate) struct DriverState {
    /// Permission requests keyed by a globally-unique correlation id.
    pending_permissions: HashMap<String, PendingPermission>,
    /// Structured questions (issue #411) keyed by a globally-unique question id.
    pending_questions: HashMap<String, PendingQuestion>,
    pending_elicitations: HashMap<String, PendingElicitation>,
    /// Canonicalized workspace root per active session, used to sandbox `fs`
    /// reads/writes to the session's `cwd`.
    session_roots: HashMap<String, PathBuf>,
    /// A bot's standing instructions for a session whose engine takes no
    /// system prompt: sent once, ahead of the first user turn, then dropped.
    bot_preambles: HashMap<String, String>,
    /// Per-session standing-instruction version tracking (SOUL + host work
    /// rules) for hot updates on later turns.
    standing: HashMap<String, standing::SessionStanding>,
    /// Authoritative set of non-durable sessions created by the manager.
    ephemeral_sessions: HashSet<String>,
    /// Sessions whose host-injected bot tools (`bot_*`) may be auto-approved
    /// without a user card. Marked for every session bound to a bot.
    bot_sessions: HashSet<String>,
    /// Sessions with the host-level "full access" auto-approval switch on:
    /// every `session/request_permission` is answered with an allow option
    /// instead of surfacing a card. Works even for engines without a native
    /// bypass mode (e.g. Antigravity).
    full_access_sessions: HashSet<String>,
    /// Host-managed permission tier for sessions whose engine does not expose
    /// matching native modes (e.g. OpenCode). Absent means the default Ask
    /// tier (engine-native modes still govern when present).
    permission_tiers: HashMap<String, HostPermissionTier>,
    /// Synchronous access snapshot shared with the host (Comu permission
    /// inheritance) and updated whenever full access or the session mode changes.
    access: Arc<SessionAccessRegistry>,
    /// Sessions with an in-flight prompt turn. The value holds the cancel
    /// signal sender; it is taken (set to `None`) once a cancel has been
    /// signalled, but the key remains until the turn task finishes so a
    /// concurrent turn cannot slip in during the post-cancel grace window.
    active_turns: HashMap<String, Option<oneshot::Sender<()>>>,
    /// Client turn id of each active turn (`None` for turnless callers).
    /// Same lifecycle as `active_turns`; read by the teardown terminator.
    active_turn_ids: HashMap<String, Option<String>>,
    /// In-flight idle-reset signal senders per active turn. The
    /// `session/update`/`tool_call` notification callback fires these
    /// (non-blocking) so the turn task's idle deadline resets on agent
    /// activity — a wedged (silent) turn hits the idle timeout fast, an active
    /// (streaming) turn never does. Mirrors `active_turns`' lifecycle: created
    /// in `try_begin_turn`, dropped in `finish_turn`.
    idle_resets: HashMap<String, watch::Sender<()>>,
    /// One-shot waiters registered by turn-scoped operations. `finish_turn`
    /// removes and resolves the full waiter list exactly once.
    turn_idle_waiters: HashMap<String, Vec<oneshot::Sender<()>>>,
    /// Sessions associated with each tool call id for this connection. ACP tool
    /// call ids are session-scoped, so a set preserves collisions as ambiguous.
    /// Bindings remain for the connection lifetime so delayed updates cannot be
    /// reassigned to a different active turn after their original turn ends.
    tool_call_sessions: HashMap<String, HashSet<String>>,
    /// Per-session configId of the agent-advertised Model selector. ACP 0.14
    /// replaced `session/set_model` with `session/set_config_option`, whose
    /// `configId` is the agent-provided option id (conventionally `"model"` but
    /// not guaranteed). Caching it per session lets `set_model` target the
    /// agent's actual model selector id instead of hardcoding `"model"`.
    model_config_ids: HashMap<String, String>,
    /// Sessions whose model list came only from the legacy `models` field
    /// (issue #822), with that list. `set_model` switches them with the legacy
    /// `session/set_model` request and publishes the updated list.
    legacy_models: HashMap<String, SessionModelState>,
    /// Per-session replay windows for in-flight `session/load` /
    /// `session/resume` requests (story 3: replay contract). While a window is
    /// open, agent-replayed history arrives as `session/update` notifications
    /// that must be dropped before fan-out — never persisted, never forwarded
    /// to subscribers — so the persisted JSONL log stays the sole history
    /// source. The value is a refcount (overlapping reopens of one session
    /// keep the window open until ALL complete) plus a count of suppressed
    /// updates for the close-out summary log.
    /// Replay windows and prompt turns are mutually exclusive per session:
    /// admission goes through one atomic transition each
    /// (`try_begin_replay_window` rejects while a turn is active,
    /// `try_begin_turn` rejects while a window is open), so a live turn's
    /// updates can never be misclassified as replayed history and dropped.
    replay_windows: HashMap<String, ReplayWindow>,
    /// Per-session reopen reservations for admitted `session/load` /
    /// `session/resume` requests (story 3: replay contract). A reservation is
    /// taken at admission time — BEFORE the durable-writer reinstall await —
    /// so a prompt turn cannot slip in while the reopen prepares; the replay
    /// window (which actually suppresses updates) is opened separately,
    /// immediately before the ACP request is sent, so live updates are never
    /// dropped during the preparatory phase. Ref-counted like
    /// `replay_windows` so overlapping reopens of one session hold the
    /// reservation until ALL complete. Released on every outcome via
    /// [`ReopenReservation`]'s `Drop`.
    reopen_reservations: HashMap<String, usize>,
    /// Registration metadata captured at `session/new` for backend-ephemeral
    /// sessions, so `PromoteSession` can register durable metadata without
    /// trusting the client. Dropped on promotion (`unmark_ephemeral`) and on
    /// disposal (`remove_session_root`).
    promotable_sessions: HashMap<String, SessionRegistration>,
    /// Canonical real account key each backend-ephemeral session actually
    /// carries at creation time. Promotion compares the commit binding against
    /// this record and rejects any drift instead of reselecting a default.
    ephemeral_accounts: HashMap<String, Option<String>>,
    /// When this agent last showed host-observed activity (see
    /// [`AgentActivity`]). The idle reaper's only clock.
    last_active: ActivityClock,
    /// Last `available_commands_update` set fanned out per session, so a
    /// repeat is dropped before it takes a seq. Forgotten when a replay
    /// window opens (load/resume) and in `remove_session_root`.
    last_commands: commands::LastCommands,
    /// Native subagent child sessions and the chat each one belongs to.
    subagents: subagents::SubagentRoutes,
    /// Host answers to the permission requests of headless sessions.
    tool_policies: tool_policy::ToolPolicies,
    /// Subagent records per chat (`crate::acp::subagents`), for native child
    /// sessions and tool-mapped dispatches alike.
    subagent_records: crate::acp::subagents::SubagentRecords,
    /// The agent-level sign-in prompt and the `authenticate` requests that
    /// may raise one.
    sign_in: SignInSlot,
    /// Sessions the agent works in outside a prompt turn.
    unprompted: UnpromptedWork,
    /// Commands the agent left running, per session.
    background_commands: BackgroundCommands,
    /// Plan limits reported as turn text (Antigravity).
    quota_hits: quota_hits::QuotaHits,
    /// Serializes promote commit with close/dispose so a promotion cannot be
    /// interleaved with the session disappearing mid-commit.
    lifecycle: Arc<tokio::sync::Mutex<()>>,
}

/// State of one session's replay window: how many reopens are in flight and
/// how many replayed updates have been suppressed since the window opened.
#[derive(Default)]
struct ReplayWindow {
    open_count: usize,
    suppressed: u64,
    /// Set while the reopen imports the replayed history as durable records.
    import: Option<replay_import::ImportWindow>,
}

/// RAII guard keeping a session's replay window open.
///
/// Created by the manager's `session/load` / `session/resume` handlers BEFORE
/// the request future is evaluated and dropped after the response resolves
/// (on success, agent error, or timeout alike), so the window covers exactly
/// the agent's history replay. Ref-counted: overlapping guards for one
/// session keep the window open until the last guard drops.
/// Admission is refused while a prompt turn is active for the session
/// (`try_new` returns `None`): replayed history and a live turn must never
/// overlap, or live updates would be misclassified as replayed history and
/// dropped. The manager holds a [`ReopenReservation`] from reopen admission
/// until the reopen resolves, so in practice this refusal is unreachable on
/// the deferred creation path — it stays as the total admission invariant.
///
/// NEVER drop this guard while holding the `DriverState` lock on the same
/// thread: `Drop` locks the (non-reentrant) `parking_lot` mutex, which would
/// deadlock.
pub(crate) struct ReplayWindowGuard {
    state: Arc<Mutex<DriverState>>,
    session_id: String,
}

impl ReplayWindowGuard {
    /// Open (or add a reference to) the replay window for `session_id`.
    /// Returns `None` — opening no window — when a prompt turn is active for
    /// the session; the caller must fail the reopen instead of replaying
    /// history into a live turn.
    pub(crate) fn try_new(state: Arc<Mutex<DriverState>>, session_id: String) -> Option<Self> {
        if !state.lock().try_begin_replay_window(&session_id) {
            return None;
        }
        Some(Self { state, session_id })
    }

    /// Like [`Self::try_new`], but the window imports the replayed history as
    /// durable records instead of dropping it.
    pub(crate) fn try_new_importing(
        state: Arc<Mutex<DriverState>>,
        session_id: String,
    ) -> Option<Self> {
        if !state.lock().try_begin_import_replay_window(&session_id) {
            return None;
        }
        Some(Self { state, session_id })
    }
}

impl Drop for ReplayWindowGuard {
    fn drop(&mut self) {
        let suppressed = self.state.lock().finish_replay_window(&self.session_id);
        // Summary log only when the window actually suppressed updates — an
        // empty window is normal (e.g. opencode's `session/resume` replays
        // nothing) and must stay silent.
        if suppressed > 0 {
            log::debug!(
                "[acp] session {} replay window closed: {suppressed} replayed update(s) suppressed",
                crate::logging::redact_session_id(&self.session_id)
            );
        }
    }
}

/// RAII guard holding a session's reopen reservation (see
/// [`DriverState::reopen_reservations`]).
///
/// Created by the manager's `session/load` / `session/resume` handlers at
/// admission time — BEFORE the durable-writer reinstall await — so a prompt
/// turn cannot start while the reopen prepares; the replay window (which
/// suppresses replayed updates before fan-out) is opened separately via
/// [`ReplayWindowGuard`] immediately before the ACP request is sent. Dropped
/// when the reopen task finishes (success, agent error, timeout, or early
/// return alike), so the reservation covers exactly the reopen's in-flight
/// lifetime. Ref-counted: overlapping reopens of one session keep the
/// reservation until the last guard drops.
/// Admission is refused while a prompt turn is active for the session
/// (`try_new` returns `None`): the caller must fail the reopen instead of
/// racing history replay against a live turn.
///
/// NEVER drop this guard while holding the `DriverState` lock on the same
/// thread: `Drop` locks the (non-reentrant) `parking_lot` mutex, which would
/// deadlock.
pub(crate) struct ReopenReservation {
    state: Arc<Mutex<DriverState>>,
    session_id: String,
}

impl ReopenReservation {
    /// Reserve `session_id` for an in-flight reopen (or add a reference to an
    /// existing reservation). Returns `None` — no reservation — when a prompt
    /// turn is active for the session.
    pub(crate) fn try_new(state: Arc<Mutex<DriverState>>, session_id: String) -> Option<Self> {
        if !state.lock().try_begin_reopen_reservation(&session_id) {
            return None;
        }
        Some(Self { state, session_id })
    }
}

impl Drop for ReopenReservation {
    fn drop(&mut self) {
        self.state
            .lock()
            .finish_reopen_reservation(&self.session_id);
    }
}

/// Signals handed to the turn task when a turn begins: the cancel receiver
/// (user/system cancel) and the idle-reset receiver (fired on agent activity
/// to push back the idle deadline).
pub(crate) struct TurnHandles {
    pub cancel_rx: oneshot::Receiver<()>,
    pub idle_rx: watch::Receiver<()>,
}

impl DriverState {
    #[allow(dead_code)]
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Driver state backed by the manager-shared access registry.
    pub(crate) fn new_with_access(access: Arc<SessionAccessRegistry>) -> Self {
        Self {
            access,
            ..Self::default()
        }
    }

    pub(crate) fn sign_in(&mut self) -> &mut SignInSlot {
        &mut self.sign_in
    }

    pub(crate) fn quota_hits(&mut self) -> &mut quota_hits::QuotaHits {
        &mut self.quota_hits
    }

    pub(crate) fn unprompted(&mut self) -> &mut UnpromptedWork {
        &mut self.unprompted
    }

    pub(crate) fn background_commands(&mut self) -> &mut BackgroundCommands {
        &mut self.background_commands
    }

    /// A prompt turn of `session_id` ended as `turn`: list the tool calls
    /// that outlive it. Returns the session's new list when it changed.
    pub(crate) fn end_turn_background_commands(
        &mut self,
        session_id: &str,
        turn: TurnEnd,
    ) -> Option<BackgroundCommandList> {
        let records = &self.subagent_records;
        self.background_commands.end_turn(session_id, turn, |call| {
            records.get(session_id, call).is_some()
        })
    }

    /// Register a pending permission request and return its globally-unique
    /// correlation id.
    ///
    /// The id embeds a UUID so it never collides across agents (each agent has
    /// its own `DriverState`, but renderers and logs may key solely on the id).
    pub(crate) fn register_permission(
        &mut self,
        session_id: String,
        tool_call_id: String,
        responder: Responder<RequestPermissionResponse>,
    ) -> String {
        self.last_active.touch();
        let request_id = format!("perm-{}", uuid::Uuid::new_v4());
        self.pending_permissions.insert(
            request_id.clone(),
            PendingPermission {
                session_id,
                tool_call_id,
                responder,
            },
        );
        request_id
    }

    /// Remove and return a pending permission by its correlation id.
    pub(crate) fn take_permission(&mut self, request_id: &str) -> Option<PendingPermission> {
        self.last_active.touch();
        self.pending_permissions.remove(request_id)
    }

    /// Register a pending structured question (issue #411) and return its
    /// globally-unique correlation id.
    ///
    /// The id embeds a UUID (mirroring `register_permission`'s `perm-{uuid}`
    /// style, but with a `q-` prefix) so it never collides across agents.
    pub(crate) fn register_question(
        &mut self,
        session_id: String,
        responder: Responder<Value>,
    ) -> String {
        self.last_active.touch();
        let question_id = format!("q-{}", uuid::Uuid::new_v4());
        self.pending_questions.insert(
            question_id.clone(),
            PendingQuestion {
                session_id,
                question_id: question_id.clone(),
                responder,
            },
        );
        question_id
    }

    /// Remove and return a pending question by its correlation id.
    pub(crate) fn take_question(&mut self, question_id: &str) -> Option<PendingQuestion> {
        self.last_active.touch();
        self.pending_questions.remove(question_id)
    }

    /// Register a pending elicitation and return its correlation id.
    pub(crate) fn register_elicitation(
        &mut self,
        session_id: String,
        responder: Responder<CreateElicitationResponse>,
    ) -> String {
        self.last_active.touch();
        let request_id = format!("elicit-{}", uuid::Uuid::new_v4());
        self.pending_elicitations.insert(
            request_id.clone(),
            PendingElicitation {
                session_id,
                responder,
            },
        );
        request_id
    }

    pub(crate) fn take_elicitation(&mut self, request_id: &str) -> Option<PendingElicitation> {
        self.last_active.touch();
        self.pending_elicitations.remove(request_id)
    }

    pub(crate) fn drain_session_elicitations(
        &mut self,
        session_id: &str,
    ) -> Vec<PendingElicitation> {
        let ids: Vec<String> = self
            .pending_elicitations
            .iter()
            .filter(|(_, item)| self.parked_for(session_id, &item.session_id))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| self.pending_elicitations.remove(&id))
            .collect()
    }

    /// Remove and return all pending questions belonging to a session.
    ///
    /// Used on cancellation and on prompt completion to resolve every
    /// outstanding question for the session (cancelled).
    pub(crate) fn drain_session_questions(&mut self, session_id: &str) -> Vec<PendingQuestion> {
        let ids: Vec<String> = self
            .pending_questions
            .iter()
            .filter(|(_, q)| self.parked_for(session_id, &q.session_id))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| self.pending_questions.remove(&id))
            .collect()
    }

    /// Remove and return every pending question, regardless of session.
    pub(crate) fn drain_all_questions(&mut self) -> Vec<PendingQuestion> {
        self.pending_questions.drain().map(|(_, q)| q).collect()
    }

    /// Remove and return all pending permissions belonging to a session.
    ///
    /// Used on cancellation and on prompt completion to resolve every
    /// outstanding request for the session (cancelled). The tool calls they
    /// gated never run, so no turn end lists them as background commands.
    pub(crate) fn drain_session(&mut self, session_id: &str) -> Vec<PendingPermission> {
        let ids: Vec<String> = self
            .pending_permissions
            .iter()
            .filter(|(_, p)| self.parked_for(session_id, &p.session_id))
            .map(|(id, _)| id.clone())
            .collect();
        let drained: Vec<PendingPermission> = ids
            .into_iter()
            .filter_map(|id| self.pending_permissions.remove(&id))
            .collect();
        for permission in &drained {
            self.background_commands
                .permission_cancelled(&permission.session_id, &permission.tool_call_id);
        }
        drained
    }

    /// Remove and return every pending permission, regardless of session.
    ///
    /// Used on shutdown / disconnect so no responder (and no agent-side
    /// `session/request_permission`) is left dangling.
    pub(crate) fn drain_all(&mut self) -> Vec<PendingPermission> {
        self.pending_permissions.drain().map(|(_, p)| p).collect()
    }

    /// Record the canonicalized workspace root for a session. Agent `fs`
    /// reads/writes for this session must stay within this root.
    pub(crate) fn set_session_root(&mut self, session_id: String, root: PathBuf) {
        self.last_active.touch();
        self.session_roots.insert(session_id, root);
    }

    /// Hold a bot's instructions until the session's first prompt.
    pub(crate) fn set_bot_preamble(&mut self, session_id: &str, preamble: String) {
        self.bot_preambles.insert(session_id.to_string(), preamble);
    }

    /// Take the preamble for a session's first prompt; later prompts get
    /// `None`, so the instructions are sent exactly once.
    pub(crate) fn take_bot_preamble(&mut self, session_id: &str) -> Option<String> {
        self.bot_preambles.remove(session_id)
    }

    /// Start standing-instruction version tracking for a new bot session.
    pub(crate) fn set_session_standing(
        &mut self,
        session_id: &str,
        bot: &crate::bots::SessionPackage,
    ) {
        self.standing.insert(
            session_id.to_string(),
            standing::SessionStanding::new_for_session(bot),
        );
    }

    /// Ensure a bot session's standing state exists (resumed sessions may
    /// outlive the driver state that created them).
    pub(crate) fn ensure_session_standing(
        &mut self,
        session_id: &str,
        persistence: Option<&crate::acp::session_persistence::SessionPersistence>,
    ) {
        if self.standing.contains_key(session_id) {
            return;
        }
        let Some((slug, bot_dir)) = standing_bot_source(persistence, session_id) else {
            return;
        };
        self.standing.insert(
            session_id.to_string(),
            standing::SessionStanding::new_unverified(slug, bot_dir),
        );
    }

    /// Recheck after session resume / process rebuild: deliver the latest
    /// standing instructions again on the next turn.
    pub(crate) fn recheck_session_standing(
        &mut self,
        session_id: &str,
        persistence: Option<&crate::acp::session_persistence::SessionPersistence>,
    ) {
        if !self.standing.contains_key(session_id) {
            if let Some((slug, bot_dir)) = standing_bot_source(persistence, session_id) {
                self.standing.insert(
                    session_id.to_string(),
                    standing::SessionStanding::new_unverified(slug, bot_dir),
                );
                return;
            }
        }
        if let Some(entry) = self.standing.get_mut(session_id) {
            entry.mark_recheck_full();
        }
    }

    /// Context compaction/replay invalidated the model context: force the next
    /// turn to re-deliver the latest standing instructions.
    pub(crate) fn mark_standing_recheck(&mut self, session_id: &str) {
        if let Some(entry) = self.standing.get_mut(session_id) {
            entry.mark_recheck_full();
        }
    }

    /// Compute the standing-instruction prefix for this turn, if changed.
    pub(crate) fn prepare_standing_update(
        &mut self,
        session_id: &str,
    ) -> Option<standing::StandingUpdate> {
        self.standing.get_mut(session_id)?.prepare_update()
    }

    /// Commit the delivered hashes after a turn succeeded.
    pub(crate) fn commit_standing_update(
        &mut self,
        session_id: &str,
        update: &standing::StandingUpdate,
    ) {
        if let Some(entry) = self.standing.get_mut(session_id) {
            entry.commit(update);
        }
    }

    /// The shared lifecycle gate for promoted/closed/disposed session
    /// transitions on this driver.
    pub(crate) fn lifecycle_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        Arc::clone(&self.lifecycle)
    }

    pub(crate) fn mark_ephemeral(&mut self, session_id: String) {
        self.ephemeral_sessions.insert(session_id);
    }

    /// Mark a session as running as a bot: its host-injected collaboration
    /// tools are auto-approved by the host.
    pub(crate) fn mark_bot_session(&mut self, session_id: String) {
        self.bot_sessions.insert(session_id);
    }

    /// Whether `session_id` is bound to a bot (a native subagent inherits its
    /// chat's mark).
    #[must_use]
    pub(crate) fn is_bot_session(&self, session_id: &str) -> bool {
        self.bot_sessions.contains(session_id)
            || self
                .bot_sessions
                .contains(self.subagents.root_of(session_id))
    }

    /// Turn the host-level full-access auto-approval switch on or off for a
    /// session. Enabled: every permission request gets an allow answer from
    /// the host; disabled: requests surface to the user as usual.
    pub(crate) fn set_session_full_access(&mut self, session_id: &str, enabled: bool) {
        self.last_active.touch();
        if enabled {
            self.full_access_sessions.insert(session_id.to_string());
            self.permission_tiers
                .insert(session_id.to_string(), HostPermissionTier::FullAccess);
        } else {
            self.full_access_sessions.remove(session_id);
            if self.permission_tiers.get(session_id) == Some(&HostPermissionTier::FullAccess) {
                self.permission_tiers.remove(session_id);
            }
        }
        self.access.set_full_access(session_id, enabled);
        let root = self.subagents.root_of(session_id).to_string();
        if root != session_id {
            self.access.set_full_access(&root, enabled);
        }
    }

    /// Apply the host-managed unified permission tier for sessions whose
    /// engine advertises no native mode for it (e.g. OpenCode).
    pub(crate) fn set_session_permission_tier(
        &mut self,
        session_id: &str,
        tier: HostPermissionTier,
    ) {
        self.last_active.touch();
        match tier {
            HostPermissionTier::Ask => {
                self.full_access_sessions.remove(session_id);
                self.permission_tiers.remove(session_id);
            }
            HostPermissionTier::AcceptEdits => {
                self.full_access_sessions.remove(session_id);
                self.permission_tiers
                    .insert(session_id.to_string(), HostPermissionTier::AcceptEdits);
            }
            HostPermissionTier::FullAccess => {
                self.full_access_sessions.insert(session_id.to_string());
                self.permission_tiers
                    .insert(session_id.to_string(), HostPermissionTier::FullAccess);
            }
        }
        self.access
            .set_full_access(session_id, tier.is_full_access());
        let root = self.subagents.root_of(session_id).to_string();
        if root != session_id {
            match tier {
                HostPermissionTier::Ask => {
                    self.full_access_sessions.remove(&root);
                    self.permission_tiers.remove(&root);
                }
                HostPermissionTier::AcceptEdits => {
                    self.full_access_sessions.remove(&root);
                    self.permission_tiers
                        .insert(root.clone(), HostPermissionTier::AcceptEdits);
                }
                HostPermissionTier::FullAccess => {
                    self.full_access_sessions.insert(root.clone());
                    self.permission_tiers
                        .insert(root.clone(), HostPermissionTier::FullAccess);
                }
            }
            self.access.set_full_access(&root, tier.is_full_access());
        }
    }

    /// Clear host-managed permission overrides when a native engine mode takes
    /// over the session.
    pub(crate) fn clear_host_permission_tier(&mut self, session_id: &str) {
        self.full_access_sessions.remove(session_id);
        self.permission_tiers.remove(session_id);
        self.access.set_full_access(session_id, false);
        let root = self.subagents.root_of(session_id).to_string();
        if root != session_id {
            self.full_access_sessions.remove(&root);
            self.permission_tiers.remove(&root);
            self.access.set_full_access(&root, false);
        }
    }

    /// The effective host-managed permission tier for a session (inherits its
    /// root chat's tier for native subagents).
    #[must_use]
    pub(crate) fn host_permission_tier(&self, session_id: &str) -> HostPermissionTier {
        if self.is_full_access(session_id) {
            return HostPermissionTier::FullAccess;
        }
        let root = self.subagents.root_of(session_id).to_string();
        self.permission_tiers
            .get(session_id)
            .or_else(|| self.permission_tiers.get(&root))
            .copied()
            .unwrap_or(HostPermissionTier::Ask)
    }

    /// The tool kind a permission request names, falling back to the kind the
    /// preceding `tool_call` update reported.
    #[must_use]
    pub(crate) fn permission_tool_kind(
        &self,
        session_id: &str,
        tool_call: &ToolCallUpdate,
    ) -> Option<ToolKind> {
        self.tool_policies.permission_tool_kind(session_id, tool_call)
    }

    /// Track the session's current engine-native permission/mode id (e.g.
    /// `bypassPermissions`) in both driver state and the shared access snapshot.
    pub(crate) fn set_session_mode(&mut self, session_id: &str, mode_id: &str) {
        self.access.set_mode(session_id, Some(mode_id));
        let root = self.subagents.root_of(session_id).to_string();
        if root != session_id {
            self.access.set_mode(&root, Some(mode_id));
        }
    }

    /// Whether the session has the host-level full-access switch on (a native
    /// subagent inherits its chat's switch).
    #[must_use]
    pub(crate) fn is_full_access(&self, session_id: &str) -> bool {
        self.full_access_sessions.contains(session_id)
            || self
                .full_access_sessions
                .contains(self.subagents.root_of(session_id))
            || self.access.has_full_access(session_id)
            || self
                .access
                .has_full_access(self.subagents.root_of(session_id))
    }

    /// Whether this bot-session permission request names a host-injected
    /// collaboration tool (`bot_reply`, `bot_send`, `bot_item_*`, ...): those
    /// are answered by the host itself and must never wait for a human.
    pub(crate) fn is_host_collab_tool_call(
        &self,
        session_id: &str,
        tool_call: &agent_client_protocol::schema::v1::ToolCallUpdate,
    ) -> bool {
        self.tool_policies.is_host_collab_tool(session_id, tool_call)
    }

    /// A native subagent session takes the mark of the chat it belongs to;
    /// an orchestrated child, whose chat lives on another connection, keeps
    /// its own.
    #[must_use]
    pub(crate) fn is_ephemeral(&self, session_id: &str) -> bool {
        self.ephemeral_sessions.contains(session_id)
            || self
                .ephemeral_sessions
                .contains(self.subagents.root_of(session_id))
    }

    /// Stash the durable registration metadata for a backend-ephemeral session
    /// (captured at `session/new`); consumed by `PromoteSession`.
    pub(crate) fn note_promotable_registration(
        &mut self,
        session_id: String,
        registration: SessionRegistration,
    ) {
        self.promotable_sessions.insert(session_id, registration);
    }

    /// The stashed registration metadata for a backend-ephemeral session.
    pub(crate) fn promotable_registration(&self, session_id: &str) -> Option<SessionRegistration> {
        self.promotable_sessions.get(session_id).cloned()
    }

    /// Remember the canonical real account key an ephemeral session was
    /// created carrying (captured at `session/new`).
    pub(crate) fn note_ephemeral_account(
        &mut self,
        session_id: String,
        account_key: Option<String>,
    ) {
        self.ephemeral_accounts
            .insert(session_id, account_key.filter(|key| !key.trim().is_empty()));
    }

    /// The canonical real account key an ephemeral session carries (`None`
    /// when it was created without an explicit account).
    pub(crate) fn ephemeral_account_key(&self, session_id: &str) -> Option<String> {
        self.ephemeral_accounts
            .get(session_id)
            .cloned()
            .flatten()
    }

    /// Clear the ephemeral mark (the session was promoted to durable). Also
    /// drops the stashed registration metadata. No-op for non-ephemeral
    /// sessions.
    pub(crate) fn unmark_ephemeral(&mut self, session_id: &str) {
        self.ephemeral_sessions.remove(session_id);
        self.promotable_sessions.remove(session_id);
        self.ephemeral_accounts.remove(session_id);
        self.tool_policies.forget(session_id);
    }

    /// Answer the session's permission requests from `allowlist` instead of
    /// cancelling them. Only meaningful for an ephemeral session.
    pub(crate) fn set_tool_allowlist(&mut self, session_id: String, allowlist: ToolAllowlist) {
        self.tool_policies.set(session_id, allowlist);
    }

    /// Answer the orchestrated child session's own permission requests with
    /// their allow-once option, until the session closes.
    pub(crate) fn auto_approve(&mut self, session_id: String) {
        self.tool_policies.auto_approve(session_id);
    }

    /// The host's allow-once answer for an auto-approved session, or `None`
    /// when the request goes to the user.
    pub(crate) fn auto_approval(
        &self,
        session_id: &str,
        tool_call: &agent_client_protocol::schema::v1::ToolCallUpdate,
        options: &[agent_client_protocol::schema::v1::PermissionOption],
    ) -> Option<agent_client_protocol::schema::v1::RequestPermissionOutcome> {
        self.tool_policies
            .auto_approval(session_id, tool_call, options)
    }

    /// Remember a tool call's kind and paths for a later permission request
    /// that omits them.
    pub(crate) fn note_tool_call(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        kind: Option<agent_client_protocol::schema::v1::ToolKind>,
        paths: Option<Vec<PathBuf>>,
        title: Option<String>,
        raw_input: Option<Value>,
    ) {
        self.tool_policies
            .note_auto_call(session_id, tool_call_id, kind);
        let root = self.subagents.root_of(session_id).to_string();
        self.tool_policies
            .note_call(&root, tool_call_id, kind, paths, title, raw_input);
    }

    /// The host's answer to a permission request, or `None` when the session
    /// has no allowlist. A native subagent uses the allowlist of its chat.
    pub(crate) fn answer_permission(
        &self,
        session_id: &str,
        tool_call: &agent_client_protocol::schema::v1::ToolCallUpdate,
        options: &[agent_client_protocol::schema::v1::PermissionOption],
    ) -> Option<ToolDecision> {
        let root = self.session_root(session_id);
        let root = root.map(|r| r.canonicalize().unwrap_or(r));
        self.tool_policies.answer(
            self.subagents.root_of(session_id),
            root.as_deref(),
            tool_call,
            options,
        )
    }

    /// Look up the canonicalized workspace root for a session, if known. A
    /// native subagent session uses the root of the chat it belongs to; an
    /// orchestrated child keeps its own (its worktree).
    pub(crate) fn session_root(&self, session_id: &str) -> Option<PathBuf> {
        self.session_roots
            .get(session_id)
            .or_else(|| self.session_roots.get(self.subagents.root_of(session_id)))
            .cloned()
    }

    /// Begin closing a session: report whether it was ephemeral — captured
    /// BEFORE the marks are cleared, since the CloseSession arm's
    /// finalization gate depends on the pre-removal value — then finish any
    /// active turn, forget the workspace root + marks, and return the pending
    /// permissions to resolve as cancelled.
    pub(crate) fn begin_close_session(&mut self, session_id: &str) -> ClosingSession {
        let was_ephemeral = self.is_ephemeral(session_id);
        let (pending, cleared_commands) = self.release_session(session_id);
        ClosingSession {
            was_ephemeral,
            pending,
            cleared_commands,
        }
    }

    /// Finish the session's turn, then forget its commands and root. The
    /// turn's drained permissions note their calls on the command tracker,
    /// so the forget comes after them.
    fn release_session(
        &mut self,
        session_id: &str,
    ) -> (Vec<PendingPermission>, Option<BackgroundCommandList>) {
        let pending = self.finish_turn(session_id);
        let cleared_commands = self.background_commands.forget(session_id);
        self.bot_preambles.remove(session_id);
        self.standing.remove(session_id);
        self.remove_session_root(session_id);
        (pending, cleared_commands)
    }

    /// Forget a session's workspace root (on explicit close).
    pub(crate) fn remove_session_root(&mut self, session_id: &str) {
        self.session_roots.remove(session_id);
        self.ephemeral_sessions.remove(session_id);
        self.bot_sessions.remove(session_id);
        self.full_access_sessions.remove(session_id);
        self.permission_tiers.remove(session_id);
        self.access.forget(session_id);
        self.model_config_ids.remove(session_id);
        self.legacy_models.remove(session_id);
        self.promotable_sessions.remove(session_id);
        self.ephemeral_accounts.remove(session_id);
        self.tool_policies.forget(session_id);
        self.last_commands.forget(session_id);
        self.subagents.forget_root(session_id);
        self.subagent_records.forget_root(session_id);
        // A closed or deleted session no longer works. A close tells clients
        // with `session_closed`; a delete reports `agent_working` itself.
        // Close, delete and dispose take the command list first.
        self.unprompted.end(session_id);
        self.background_commands.forget(session_id);
    }

    /// Whether an `available_commands_update` repeats the set last fanned
    /// out for the session (order-insensitive). The caller drops a repeat
    /// before it touches the idle clock or allocates a seq.
    pub(crate) fn is_repeated_commands_update(
        &mut self,
        session_id: &str,
        commands: &[AvailableCommand],
    ) -> bool {
        self.last_commands.is_repeat(session_id, commands)
    }

    /// Record the agent-advertised configId of the Model selector for a session
    /// (derived from the session's `config_options`). Updated whenever options
    /// are loaded, resumed, or refreshed via `session/set_config_option`.
    pub(crate) fn set_model_config_id(&mut self, session_id: String, config_id: String) {
        self.model_config_ids.insert(session_id, config_id);
    }

    /// Mark a session whose models came only from the legacy `models` field,
    /// keeping its list.
    pub(crate) fn mark_legacy_models(&mut self, session_id: String, models: SessionModelState) {
        self.legacy_models.insert(session_id, models);
    }

    /// Clear the legacy marker (the session now resolves to config-option models).
    pub(crate) fn clear_legacy_models(&mut self, session_id: &str) {
        self.legacy_models.remove(session_id);
    }

    /// Whether the session's model list is legacy-only (switched with the
    /// legacy `session/set_model` request).
    pub(crate) fn is_legacy_models(&self, session_id: &str) -> bool {
        self.legacy_models.contains_key(session_id)
    }

    /// Make `model_id` the current model of a legacy-only session after the
    /// agent accepted the switch, and return the updated list to publish.
    /// `None` when the session is not legacy-only.
    pub(crate) fn switch_legacy_model(
        &mut self,
        session_id: &str,
        model_id: &str,
    ) -> Option<SessionModelState> {
        let models = self.legacy_models.get_mut(session_id)?;
        models.current_model_id = model_id.to_string();
        Some(models.clone())
    }

    /// The cached Model-selector configId for a session, if one was advertised.
    /// Callers fall back to the `"model"` convention when `None`.
    pub(crate) fn model_config_id(&self, session_id: &str) -> Option<String> {
        self.model_config_ids.get(session_id).cloned()
    }

    /// A `session/load` / `session/resume` replay window is open for the
    /// session.
    pub(crate) fn in_replay_window(&self, session_id: &str) -> bool {
        self.replay_windows.contains_key(session_id)
    }

    /// Open a replay window for a session (or add a reference to an already
    /// open one). While open, inbound `session/update` notifications for the
    /// session are agent-replayed history and must be dropped before fan-out.
    /// Returns `false` — without opening the window — when a prompt turn is
    /// active for the session: replay-window and turn admission are mutually
    /// exclusive so live turn updates can never be swallowed as replayed
    /// history. Prefer [`ReplayWindowGuard`] so the window closes on every
    /// outcome.
    pub(crate) fn try_begin_replay_window(&mut self, session_id: &str) -> bool {
        if self.active_turns.contains_key(session_id) {
            return false;
        }
        // An import owns the window of its session: a second load would
        // replay the history again into the import's records.
        if self
            .replay_windows
            .get(session_id)
            .is_some_and(|window| window.import.is_some())
        {
            return false;
        }
        self.last_active.touch();
        // The reopened session re-advertises its commands: fan that out.
        self.last_commands.forget(session_id);
        self.replay_windows
            .entry(session_id.to_string())
            .or_default()
            .open_count += 1;
        true
    }

    /// Reserve a session for an admitted `session/load`/`session/resume`
    /// reopen (or add a reference to an existing reservation). While
    /// reserved, `try_begin_turn` rejects new prompt turns for the session,
    /// so the replay window — opened later, immediately before the ACP
    /// request is sent — can never collide with a live turn. Returns `false`
    /// — without reserving — when a prompt turn is already active: reopen and
    /// turn admission are mutually exclusive so a live turn's updates can
    /// never be misclassified as replayed history and dropped. Prefer
    /// [`ReopenReservation`] so the reservation is released on every outcome.
    pub(crate) fn try_begin_reopen_reservation(&mut self, session_id: &str) -> bool {
        if self.active_turns.contains_key(session_id) {
            return false;
        }
        self.last_active.touch();
        *self
            .reopen_reservations
            .entry(session_id.to_string())
            .or_default() += 1;
        true
    }

    /// Release one reference to a session's reopen reservation; the last
    /// release removes it so prompt turns are admitted again. Unknown
    /// sessions are ignored.
    pub(crate) fn finish_reopen_reservation(&mut self, session_id: &str) {
        self.last_active.touch();
        let Some(count) = self.reopen_reservations.get_mut(session_id) else {
            return;
        };
        *count = count.saturating_sub(1);
        if *count == 0 {
            self.reopen_reservations.remove(session_id);
        }
    }

    /// Release one reference to a session's replay window and return the
    /// number of replayed updates the window suppressed. The count is handed
    /// out exactly once, at final close; returns 0 for unknown sessions and
    /// while references remain.
    pub(crate) fn finish_replay_window(&mut self, session_id: &str) -> u64 {
        self.last_active.touch();
        let Some(window) = self.replay_windows.get_mut(session_id) else {
            return 0;
        };
        window.open_count = window.open_count.saturating_sub(1);
        if window.open_count > 0 {
            return 0;
        }
        let suppressed = window.suppressed;
        self.replay_windows.remove(session_id);
        suppressed
    }

    /// Record an inbound `session/update` for the session. Returns `true`
    /// (and counts the update) when a replay window is open, meaning the
    /// notification is agent-replayed history and the caller MUST drop it
    /// before fan-out; `false` for live events that proceed normally.
    pub(crate) fn note_replayed_update(&mut self, session_id: &str) -> bool {
        match self.replay_windows.get_mut(session_id) {
            Some(window) => {
                window.suppressed += 1;
                true
            }
            None => false,
        }
    }

    /// Whether a replay window is currently open for the session. Only the
    /// unit tests (here and in the manager) observe the window directly, so
    /// this is test-only.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn is_replay_window_open(&self, session_id: &str) -> bool {
        self.replay_windows.contains_key(session_id)
    }

    /// Return all sessions that still have a registered workspace root. Used on
    /// disconnect to emit `acp:session_closed` for sessions that were active.
    pub(crate) fn active_session_ids(&self) -> Vec<String> {
        self.session_roots.keys().cloned().collect()
    }

    /// `(session id, workspace root)` for every session with a registered
    /// root (destructive-operation guard).
    pub(crate) fn session_roots_snapshot(&self) -> Vec<(String, PathBuf)> {
        self.session_roots
            .iter()
            .map(|(session_id, root)| (session_id.clone(), root.clone()))
            .collect()
    }

    /// Number of sessions that still have a registered workspace root. Kept
    /// separate from `active_session_ids()` so callers that only need the
    /// count (e.g. shutdown logging) do not pull the id strings — CodeQL
    /// treats the id vector as sensitive and taints even its `.len()` into
    /// log sinks, while this scalar carries no session data.
    pub(crate) fn active_session_count(&self) -> usize {
        self.session_roots.len()
    }

    /// Associate a tool call with its authoritative enclosing session.
    pub(crate) fn bind_tool_call(&mut self, tool_call_id: String, session_id: String) {
        self.tool_call_sessions
            .entry(tool_call_id)
            .or_default()
            .insert(session_id);
    }

    /// Attempt to begin a turn for a session. Returns `Some(TurnHandles)`
    /// (cancel + idle-reset receivers) when the turn may proceed, or `None` if
    /// a turn is already active for this session (concurrent turns are
    /// rejected), a replay window is open (a `session/load`/`session/resume`
    /// history replay is in flight — its updates are dropped before fan-out,
    /// so a live turn must never overlap it), or a reopen reservation is held
    /// (an admitted reopen is preparing — e.g. reinstalling the durable
    /// writer — and will open its replay window immediately before the ACP
    /// request; a turn must not slip in during that preparatory phase). Both
    /// signals are created atomically so the notification callback can nudge
    /// the idle deadline from the moment the turn starts.
    pub(crate) fn try_begin_turn(&mut self, session_id: &str) -> Option<TurnHandles> {
        if self.active_turns.contains_key(session_id)
            || self.replay_windows.contains_key(session_id)
            || self.reopen_reservations.contains_key(session_id)
        {
            return None;
        }
        self.last_active.touch();
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (idle_tx, idle_rx) = watch::channel(());
        self.active_turns
            .insert(session_id.to_string(), Some(cancel_tx));
        self.idle_resets.insert(session_id.to_string(), idle_tx);
        Some(TurnHandles { cancel_rx, idle_rx })
    }

    /// Record the client turn id of the turn just admitted by
    /// [`Self::try_begin_turn`] (`None` for turnless callers). Lets the
    /// teardown path append a `crashed` terminator that names the turn.
    pub(crate) fn set_active_turn_id(&mut self, session_id: &str, turn_id: Option<String>) {
        if self.active_turns.contains_key(session_id) {
            self.active_turn_ids.insert(session_id.to_string(), turn_id);
        }
    }

    /// The client turn id of the session's active turn, if it has one.
    #[must_use]
    pub(crate) fn active_turn_id(&self, session_id: &str) -> Option<String> {
        self.active_turn_ids.get(session_id).cloned().flatten()
    }

    /// Remove and return every session that still has an active turn, with
    /// its turn id. Used when the connection ends: the turn tasks were
    /// dropped before emitting their terminator, so the teardown owns it.
    /// Draining makes the terminator exactly-once.
    pub(crate) fn drain_active_turns(&mut self) -> Vec<(String, Option<String>)> {
        let sessions: Vec<String> = self.active_turns.keys().cloned().collect();
        sessions
            .into_iter()
            .map(|session| {
                let turn_id = self.active_turn_ids.remove(&session).flatten();
                self.active_turns.remove(&session);
                self.idle_resets.remove(&session);
                (session, turn_id)
            })
            .collect()
    }

    /// Whether the session currently has an active turn, including cancel grace.
    #[must_use]
    pub(crate) fn is_turn_active(&self, session_id: &str) -> bool {
        self.active_turns.contains_key(session_id)
    }

    /// The session id of the only in-flight turn. `None` when zero or several
    /// turns are active, so a request-scoped elicitation is not fanned out
    /// without a session.
    pub(crate) fn sole_active_turn_session(&self) -> Option<String> {
        let mut ids = self.active_turns.keys();
        let first = ids.next()?.clone();
        if ids.next().is_some() {
            None
        } else {
            Some(first)
        }
    }

    /// Register a one-shot notification for the session becoming idle.
    /// Returns `None` when already idle so callers never wait for a completion
    /// that already happened.
    pub(crate) fn wait_turn_idle(&mut self, session_id: &str) -> Option<oneshot::Receiver<()>> {
        if !self.is_turn_active(session_id) {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        self.turn_idle_waiters
            .entry(session_id.to_string())
            .or_default()
            .push(tx);
        Some(rx)
    }

    /// Signal the active turn for a session to wind down (a cancel was
    /// requested). Keeps the session marked active (so no concurrent turn can
    /// start during the grace window). No-op if there is no active turn.
    pub(crate) fn signal_cancel(&mut self, session_id: &str) {
        if let Some(slot) = self.active_turns.get_mut(session_id) {
            if let Some(tx) = slot.take() {
                let _ = tx.send(());
            }
        }
    }

    /// Nudge the active turn's idle deadline — the agent produced activity (a
    /// `session/update`/`tool_call` notification arrived), so push the idle
    /// deadline back. Non-blocking and a no-op when no turn is active for the
    /// session. `watch` coalesces: a burst of notifications resets once, which
    /// is all the idle clock needs ("activity happened since the last reset").
    pub(crate) fn signal_idle(&mut self, session_id: &str) {
        self.last_active.touch();
        if let Some(tx) = self.idle_resets.get(session_id) {
            let _ = tx.send(());
        }
    }

    /// Mark a session's turn finished and return any still-pending permissions
    /// for that session (to be resolved cancelled). Idempotent.
    pub(crate) fn finish_turn(&mut self, session_id: &str) -> Vec<PendingPermission> {
        if self.active_turns.remove(session_id).is_some() {
            self.last_active.touch();
        }
        self.active_turn_ids.remove(session_id);
        self.idle_resets.remove(session_id);
        if let Some(waiters) = self.turn_idle_waiters.remove(session_id) {
            for waiter in waiters {
                let _ = waiter.send(());
            }
        }
        self.drain_session(session_id)
    }

    /// Mark a session's turn finished and return any still-pending questions
    /// for that session (to be resolved cancelled). Idempotent.
    pub(crate) fn finish_turn_questions(&mut self, session_id: &str) -> Vec<PendingQuestion> {
        self.drain_session_questions(session_id)
    }

    pub(crate) fn finish_turn_elicitations(&mut self, session_id: &str) -> Vec<PendingElicitation> {
        self.drain_session_elicitations(session_id)
    }

    pub(crate) fn dispose_session(&mut self, session_id: &str) -> DisposedSession {
        let (permissions, cleared_commands) = self.release_session(session_id);
        DisposedSession {
            permissions,
            questions: self.finish_turn_questions(session_id),
            elicitations: self.finish_turn_elicitations(session_id),
            cleared_commands,
        }
    }

    /// Activity evidence for the idle reaper. `running_terminals` comes from
    /// the agent's terminal registry, which lives beside this state.
    pub(crate) fn activity(&self, running_terminals: usize) -> AgentActivity {
        AgentActivity {
            active_turns: self.active_turns.len(),
            pending_permissions: self.pending_permissions.len(),
            pending_questions: self.pending_questions.len(),
            pending_elicitations: self.pending_elicitations.len()
                + usize::from(self.sign_in.is_pending()),
            running_terminals,
            running_subagents: self.subagents.running_count(),
            reopens_in_flight: self.reopen_reservations.values().sum::<usize>()
                + self
                    .replay_windows
                    .values()
                    .map(|w| w.open_count)
                    .sum::<usize>(),
            unprompted_sessions: self.unprompted.count(),
            running_background_commands: self.background_commands.running_count(),
            // Filled by `AcpManager::agent_activity` from the orchestrator.
            running_orchestrated_runs: 0,
            last_active_at: self.last_active.last(),
        }
    }
}

/// Resolve a persisted bot session's slug and bot directory from the host's
/// global store, when available. Used when a resumed/rebuilt session has no
/// in-memory standing state yet.
/// Recompile the bot package of a persisted bot session so `session/load` and
/// `session/resume` can re-attach the native system prompt on engines that
/// take it through `session/new` meta. `None` for unbound chats or when the
/// bot is gone.
pub(crate) fn bot_package_for_session(
    persistence: Option<&crate::acp::session_persistence::SessionPersistence>,
    session_id: &str,
    project_root: &str,
) -> Option<crate::bots::SessionPackage> {
    let metadata = persistence?.metadata(session_id).ok()?;
    let slug = metadata.bot_slug.filter(|slug| !slug.trim().is_empty())?;
    let store = crate::web::store::global()?;
    let app_data = store.path().parent()?;
    crate::bots::Bots::new(app_data)
        .session_package_with_project(&slug, Some(project_root))
        .ok()
}

fn standing_bot_source(
    persistence: Option<&crate::acp::session_persistence::SessionPersistence>,
    session_id: &str,
) -> Option<(String, PathBuf)> {
    let metadata = persistence?.metadata(session_id).ok()?;
    let slug = metadata.bot_slug.filter(|slug| !slug.trim().is_empty())?;
    let store = crate::web::store::global()?;
    let app_data = store.path().parent()?;
    Some((
        slug.clone(),
        app_data.join(crate::bots::BOTS_DIR).join(slug),
    ))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod replay_import_tests;

#[cfg(test)]
mod subagents_tests;

#[cfg(test)]
mod sign_in_tests;
