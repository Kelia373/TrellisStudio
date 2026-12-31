//! The one idle ACP-agent reaper per host process (issue #837, Item #264).
//!
//! Reload-heavy usage leaks agent processes: every page load can spawn a fresh
//! agent, and nothing stops them once the client that created them is gone.
//! The host owns that lifecycle: the standalone `troupe-server` (`serve`) and
//! the desktop app (`lib.rs` setup) each start exactly one reaper over their
//! `AcpManager`.
//!
//! Unified idle policy (the single source of truth for every agent adapter):
//!
//! - a pure prewarm process (ephemeral/promotable sessions without a formal
//!   message, or a sessionless freshly spawned process): at most 60s;
//! - a one-shot model-query temporary session: released by its caller right
//!   after the result, with the same 60s backend fallback timeout;
//! - a formal session in ordinary background (not the focused canvas chat):
//!   3 minutes;
//! - the focused main-canvas chat while the app is visible and the user is
//!   really active: 10 minutes by default (the configured active window);
//! - a minimized or background app: 3 minutes;
//! - cross-agent budgets: at most 1 pure-prewarm process and at most 3
//!   evidence-free idle processes app-wide, reaping the least recently used
//!   excess first.
//!
//! An agent is reaped only when the host itself saw no sign of life:
//!
//! - no running prompt turn,
//! - no unanswered permission, question or elicitation,
//! - no running agent-owned ACP terminal ("reported background work"),
//! - no running native subagent,
//! - no unsettled orchestrated sub-agent run (`subagent_start`) it parents,
//! - no promotion or session reopen in flight,
//! - no session the agent works in outside a prompt turn,
//! - no command the agent left running in the background, and
//! - `last_active_at` (turn start/end, session updates, ticket
//!   register/resolve, prompt send, and its orchestrated runs' events and
//!   settles) is at least the tier's whole window old (or the agent is an
//!   over-budget evidence-free process).
//!
//! A formal (durable) session is unloaded only when its adapter declares safe
//! recovery (`loadSession` or `session/resume`); its history and persisted
//! `SessionBindings` stay intact for the next message to resume. Connections,
//! subscriptions, presence, tabs and renderer references never feed the
//! decision: a disconnect never reaps, and an open viewer never pins.
//! Ephemeral sessions are disposed first, then the agent is re-probed
//! immediately before the stop and left alone if anything happened meanwhile.
//! The stop is announced to every sink as `session_closed` per live session
//! then `agent_disconnected{reason: reaped}`.
//!
//! Deliberately NOT started from `serve_router` / `remote/host.rs`: the
//! desktop's shared-live toggle calls that function with the desktop's own
//! live agents in the same manager, so the desktop host starts its reaper once
//! at startup instead.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::acp::{AcpManager, AgentActivity, AgentId, SessionId};
use crate::web::config::{AgentIdlePolicy, DEFAULT_AGENT_IDLE_WINDOW_SECS};

const LOG_TARGET: &str = "termul::web::agent_reaper";

/// Default maximum sweep cadence: each sweep re-probes every live agent. The
/// loop shortens the wait to the earliest known expiry so the 60s prewarm
/// window is never stretched to a full extra sweep interval.
pub(crate) const DEFAULT_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// Shutdown signal for the reaper loop (`serve` resolves it on SIGINT/SIGTERM).
pub type ShutdownSignal = Pin<Box<dyn Future<Output = ()> + Send>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgentClass {
    /// No formal session: only ephemeral warm seeds or no session at all.
    Prewarm,
    /// At least one durable/formal session.
    Durable,
}

/// Resolved tier durations for one sweep. Kept as `Duration` so sub-second
/// test windows are never truncated to zero seconds.
#[derive(Debug, Clone, Copy)]
struct TierWindows {
    active: Duration,
    background: Duration,
    app_background: Duration,
    warm: Duration,
}

impl TierWindows {
    fn from_base(base: Duration, policy: &AgentIdlePolicy) -> Self {
        let active = base.max(Duration::from_millis(1));
        Self {
            active,
            background: active.min(Duration::from_secs(policy.background_secs)),
            app_background: active.min(Duration::from_secs(policy.app_background_secs)),
            warm: active.min(Duration::from_secs(policy.warm_secs)),
        }
    }
}

struct AgentProbe {
    agent_id: AgentId,
    activity: AgentActivity,
    class: AgentClass,
    recoverable: bool,
    is_focused: bool,
    window: Duration,
}

impl AgentProbe {
    fn is_due(&self, now: Instant) -> bool {
        !self.activity.has_evidence()
            && now
                .checked_duration_since(self.activity.last_active_at)
                .is_some_and(|quiet| quiet >= self.window)
    }

    fn deadline(&self) -> Instant {
        self.activity.last_active_at + self.window
    }
}

struct SweepOutcome {
    reaped: Vec<AgentId>,
    next_deadline: Option<Instant>,
}

fn supports_safe_recovery(caps: &agent_client_protocol::schema::v1::AgentCapabilities) -> bool {
    caps.load_session || caps.session_capabilities.resume.is_some()
}

/// Classify one agent by its owned sessions and capabilities. `None` means a
/// probe failed, so the agent is left for the next sweep.
async fn probe_agent(
    acp: &Arc<AcpManager>,
    agent_id: &AgentId,
    windows: &TierWindows,
    focus: &crate::acp::manager::FocusSnapshot,
) -> Option<AgentProbe> {
    let activity = match acp.agent_activity(agent_id).await {
        Ok(activity) => activity,
        Err(error) => {
            log::debug!(target: LOG_TARGET, "idle reaper: probe of agent {} failed: {error}", agent_id.0);
            return None;
        }
    };
    let session_ids = match acp.agent_session_ids(agent_id).await {
        Ok(ids) => ids,
        Err(error) => {
            log::debug!(
                target: LOG_TARGET,
                "idle reaper: session listing of agent {} failed: {error}",
                agent_id.0
            );
            return None;
        }
    };
    let mut has_durable = false;
    for session_id in &session_ids {
        match acp
            .is_ephemeral_session(agent_id, SessionId(session_id.clone()))
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                has_durable = true;
                break;
            }
            Err(error) => {
                log::debug!(
                    target: LOG_TARGET,
                    "idle reaper: ephemeral check on agent {} failed: {error}",
                    agent_id.0
                );
                return None;
            }
        }
    }
    let class = if has_durable {
        AgentClass::Durable
    } else {
        AgentClass::Prewarm
    };
    let recoverable = acp
        .capabilities(agent_id)
        .map(|caps| supports_safe_recovery(&caps))
        .unwrap_or(false);
    if class == AgentClass::Durable && !recoverable {
        log::debug!(
            target: LOG_TARGET,
            "idle reaper: keeping agent {} (durable sessions are not safely recoverable by this adapter)",
            agent_id.0
        );
    }
    let is_focused = focus.focused_agent_id.as_ref() == Some(agent_id)
        || focus.focused_session_id.as_ref().is_some_and(|focused| {
            session_ids.iter().any(|session_id| session_id == &focused.0)
        });
    let window = match class {
        AgentClass::Prewarm => windows.warm,
        AgentClass::Durable if !focus.app_visible => windows.app_background,
        AgentClass::Durable if is_focused && focus.user_active => windows.active,
        AgentClass::Durable => windows.background,
    };
    Some(AgentProbe {
        agent_id: agent_id.clone(),
        activity,
        class,
        recoverable,
        is_focused,
        window,
    })
}

fn log_kept(probe: &AgentProbe) {
    let activity = &probe.activity;
    log::debug!(
        target: LOG_TARGET,
        "idle reaper: keeping agent {} (active turns {}, pending permissions {}, questions {}, elicitations {}, running terminals {}, running subagents {}, orchestrated runs {}, promotions {}, reopens {}, unprompted sessions {}, background commands {})",
        probe.agent_id.0,
        activity.active_turns,
        activity.pending_permissions,
        activity.pending_questions,
        activity.pending_elicitations,
        activity.running_terminals,
        activity.running_subagents,
        activity.running_orchestrated_runs,
        activity.promotions_in_flight,
        activity.reopens_in_flight,
        activity.unprompted_sessions,
        activity.running_background_commands
    );
}

/// Dispose the agent's ephemeral sessions (durable ones need nothing; the
/// process stop releases them). `false` when disposal could not be confirmed —
/// the agent is then left for the next sweep, since a failure means its state
/// changed (a prompt arrived, or it was promoted).
async fn dispose_ephemeral_sessions(acp: &Arc<AcpManager>, agent_id: &AgentId) -> bool {
    let session_ids = match acp.agent_session_ids(agent_id).await {
        Ok(ids) => ids,
        Err(error) => {
            log::warn!(
                target: LOG_TARGET,
                "idle reaper: session listing of agent {} failed ({error}); deferring to the next sweep",
                agent_id.0
            );
            return false;
        }
    };
    for session_id in session_ids {
        match acp
            .is_ephemeral_session(agent_id, SessionId(session_id.clone()))
            .await
        {
            Ok(false) => continue,
            Ok(true) => {}
            Err(error) => {
                log::warn!(
                    target: LOG_TARGET,
                    "idle reaper: ephemeral check on agent {} failed ({error}); deferring to the next sweep",
                    agent_id.0
                );
                return false;
            }
        }
        if let Err(error) = acp
            .dispose_ephemeral_session(agent_id, SessionId(session_id))
            .await
        {
            log::warn!(
                target: LOG_TARGET,
                "idle reaper: ephemeral disposal on agent {} failed ({error}); deferring to the next sweep",
                agent_id.0
            );
            return false;
        }
    }
    true
}

/// One reaper sweep over every live agent, with the unified policy derived
/// from `window` (the live active/visible chat window). `now` is the sweep's
/// clock reading. Returns the agent ids reaped.
#[cfg(test)]
pub(crate) async fn reap_idle_agents(
    acp: &Arc<AcpManager>,
    now: Instant,
    window: Duration,
) -> Vec<AgentId> {
    let policy = AgentIdlePolicy::from_active_window(window.as_secs());
    reap_idle_agents_with_policy(acp, now, window, &policy)
        .await
        .reaped
}

async fn reap_idle_agents_with_policy(
    acp: &Arc<AcpManager>,
    now: Instant,
    base_window: Duration,
    policy: &AgentIdlePolicy,
) -> SweepOutcome {
    let windows = TierWindows::from_base(base_window, policy);
    // Conservative orphan-binding cleanup for historical ephemeral residue
    // (proven no durable record on index or disk, and not live on any agent).
    let _ = acp.cleanup_orphaned_session_bindings_at(now).await;

    let focus = acp.focus_snapshot_at(now);
    let mut probes: Vec<AgentProbe> = Vec::new();
    for agent_id in acp.list_agents() {
        if let Some(probe) = probe_agent(acp, &agent_id, &windows, &focus).await {
            if probe.activity.has_evidence()
                || (probe.class == AgentClass::Durable && !probe.recoverable)
            {
                log_kept(&probe);
                continue;
            }
            probes.push(probe);
        }
    }

    // Tier deadlines first.
    let mut selected: Vec<usize> = Vec::new();
    for (index, probe) in probes.iter().enumerate() {
        if probe.is_due(now) {
            selected.push(index);
        }
    }
    // Cross-agent budgets: pure prewarm <= 1, evidence-free formal <= 3, LRU
    // first. Only safe-to-unload, evidence-free agents count as candidates,
    // and agents already selected by a tier deadline this round leave the
    // budget pool so mixed tiers never reap an extra young focused process.
    let mut prewarm: Vec<usize> = probes
        .iter()
        .enumerate()
        .filter(|(index, probe)| {
            probe.class == AgentClass::Prewarm && !selected.contains(index)
        })
        .map(|(index, _)| index)
        .collect();
    prewarm.sort_by(|a, b| {
        probes[*a]
            .activity
            .last_active_at
            .cmp(&probes[*b].activity.last_active_at)
            .then_with(|| probes[*a].agent_id.0.cmp(&probes[*b].agent_id.0))
    });
    if prewarm.len() > policy.max_prewarm_agents {
        for index in prewarm.iter().take(prewarm.len() - policy.max_prewarm_agents) {
            if !selected.contains(index) {
                selected.push(*index);
            }
        }
    }
    let mut idle: Vec<usize> = probes
        .iter()
        .enumerate()
        .filter(|(index, probe)| {
            probe.class == AgentClass::Durable
                && probe.recoverable
                && !selected.contains(index)
        })
        .map(|(index, _)| index)
        .collect();
    idle.sort_by(|a, b| {
        probes[*a]
            .activity
            .last_active_at
            .cmp(&probes[*b].activity.last_active_at)
            .then_with(|| probes[*a].agent_id.0.cmp(&probes[*b].agent_id.0))
    });
    if idle.len() > policy.max_idle_agents {
        for index in idle.iter().take(idle.len() - policy.max_idle_agents) {
            if !selected.contains(index) {
                selected.push(*index);
            }
        }
    }
    // Keep list_agents order stable for deterministic tests/logging.
    selected.sort_unstable();

    let mut reaped = Vec::new();
    for index in &selected {
        let probe = &probes[*index];
        let require_window = probe.is_due(now);
        let agent_id = &probe.agent_id;
        if probe.class == AgentClass::Prewarm && !dispose_ephemeral_sessions(acp, agent_id).await {
            continue;
        }
        // Disposing the last ephemeral session already reclaimed a sessionless
        // process inside `dispose_ephemeral_session`; treat that as reaped.
        if probe.class == AgentClass::Prewarm && !acp.list_agents().contains(agent_id) {
            log::info!(
                target: LOG_TARGET,
                "idle reaper stopped prewarm agent {} by ephemeral disposal",
                agent_id.0
            );
            reaped.push(agent_id.clone());
            continue;
        }
        // Second probe immediately before the stop: the first probe and any
        // awaited disposal since give a prompt, an approval request, a
        // promotion or a reopen time to land. Killing on the stale snapshot
        // would stop a now-active agent mid-turn.
        let still_quiet = match acp.agent_activity(agent_id).await {
            Ok(activity) => {
                let evidence_free = !activity.has_evidence();
                let within = !require_window
                    || now
                        .checked_duration_since(activity.last_active_at)
                        .is_some_and(|quiet| quiet >= probe.window);
                // A budget-only candidate (not past its tier window) must also
                // show the exact same activity stamp it had at the first probe:
                // a fresh update between probes is real activity even when no
                // turn/ticket evidence is currently outstanding.
                let unchanged =
                    require_window || activity.last_active_at == probe.activity.last_active_at;
                evidence_free && within && unchanged
            }
            Err(_) => false,
        };
        if !still_quiet {
            log::debug!(
                target: LOG_TARGET,
                "idle reaper: agent {} became active before the stop; keeping it",
                agent_id.0
            );
            continue;
        }
        // A prewarm agent promoted meanwhile is no longer disposable as warm.
        if probe.class == AgentClass::Prewarm {
            match acp.agent_session_ids(agent_id).await {
                Ok(ids) => {
                    let mut still_prewarm = true;
                    for session_id in ids {
                        match acp
                            .is_ephemeral_session(agent_id, SessionId(session_id))
                            .await
                        {
                            Ok(true) => {}
                            Ok(false) => {
                                still_prewarm = false;
                                break;
                            }
                            Err(_) => {
                                still_prewarm = false;
                                break;
                            }
                        }
                    }
                    if !still_prewarm {
                        log::debug!(
                            target: LOG_TARGET,
                            "idle reaper: agent {} gained a durable session before the stop; keeping it",
                            agent_id.0
                        );
                        continue;
                    }
                }
                Err(_) => continue,
            }
        }
        match acp.reap_agent(agent_id).await {
            Ok(()) => {
                log::info!(
                    target: LOG_TARGET,
                    "idle reaper stopped agent {} ({} tier, idle window {}s, focused={})",
                    agent_id.0,
                    if probe.class == AgentClass::Prewarm { "prewarm" } else if probe.is_focused { "focused" } else { "background" },
                    probe.window.as_secs(),
                    probe.is_focused
                );
                reaped.push(agent_id.clone());
            }
            Err(error) => {
                log::warn!(
                    target: LOG_TARGET,
                    "idle reaper failed to stop agent {}: {error}; retrying next sweep",
                    agent_id.0
                );
            }
        }
    }

    // Earliest future deadline among probes that were not reaped, so the loop
    // wakes in time for the next tier boundary instead of rounding up to a
    // whole 60s sweep.
    let mut next_deadline: Option<Instant> = None;
    for probe in &probes {
        if reaped.iter().any(|id| id == &probe.agent_id) {
            continue;
        }
        let deadline = probe.deadline();
        if deadline > now {
            next_deadline = Some(match next_deadline {
                Some(current) => current.min(deadline),
                None => deadline,
            });
        }
    }
    SweepOutcome {
        reaped,
        next_deadline,
    }
}

/// Run the reaper loop until `shutdown` resolves. Exported for the hosts (and
/// directly testable with an injected window + tiny sweep interval). `window`
/// is read on every sweep, so a settings change applies on the next tick. The
/// loop shortens its sleep to the earliest known idle deadline (bounded by
/// `sweep_interval`) so the 60s prewarm window is never stretched to 120s.
pub async fn run_agent_idle_reaper(
    acp: Arc<AcpManager>,
    window: impl Fn() -> Duration + Send + 'static,
    sweep_interval: Duration,
    mut shutdown: ShutdownSignal,
) {
    let max_interval = sweep_interval.max(Duration::from_millis(1));
    let mut delay = Duration::ZERO;
    loop {
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);
        tokio::select! {
            _ = shutdown.as_mut() => {
                log::info!(target: LOG_TARGET, "idle agent reaper shutting down");
                return;
            }
            _ = &mut sleep => {
                let now = Instant::now();
                let base_window = window();
                let policy = AgentIdlePolicy::from_active_window(base_window.as_secs());
                let outcome =
                    reap_idle_agents_with_policy(&acp, now, base_window, &policy).await;
                if !outcome.reaped.is_empty() {
                    log::info!(
                        target: LOG_TARGET,
                        "idle agent reaper sweep stopped {} agent(s)",
                        outcome.reaped.len()
                    );
                }
                let next_delay = outcome
                    .next_deadline
                    .map(|deadline| {
                        deadline
                            .saturating_duration_since(Instant::now())
                            .min(max_interval)
                    })
                    .unwrap_or(max_interval);
                // Never spin on a deadline that is already due but was skipped
                // (e.g. a racing activity probe); fall back to a bounded wait.
                delay = next_delay.max(Duration::from_millis(1));
            }
        }
    }
}

/// Spawn the reaper on the current runtime. `window` is read on every sweep.
pub fn spawn_agent_idle_reaper(
    acp: Arc<AcpManager>,
    window: impl Fn() -> Duration + Send + 'static,
    shutdown: ShutdownSignal,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(run_agent_idle_reaper(
        acp,
        window,
        DEFAULT_SWEEP_INTERVAL,
        shutdown,
    ))
}

/// A running reaper plus its stop signal, for hosts that must stop it at exit
/// (the desktop keeps one as managed state). Stopping before `kill_all` keeps a
/// late sweep from racing the process-shutdown teardown.
pub struct AgentReaperHandle {
    running: parking_lot::Mutex<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::task::JoinHandle<()>,
        )>,
    >,
}

impl AgentReaperHandle {
    /// Start the reaper on `runtime` (the desktop `setup` hook is not inside a
    /// Tokio context, so the runtime is passed explicitly).
    #[must_use]
    pub fn start(
        acp: Arc<AcpManager>,
        window: impl Fn() -> Duration + Send + 'static,
        runtime: &tokio::runtime::Handle,
    ) -> Self {
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let join = runtime.spawn(run_agent_idle_reaper(
            acp,
            window,
            DEFAULT_SWEEP_INTERVAL,
            Box::pin(async move {
                let _ = stop_rx.await;
            }),
        ));
        Self {
            running: parking_lot::Mutex::new(Some((stop_tx, join))),
        }
    }

    /// Stop the reaper and wait for its loop to end. Idempotent.
    pub async fn stop(&self) {
        let running = self.running.lock().take();
        if let Some((stop_tx, join)) = running {
            let _ = stop_tx.send(());
            let _ = join.await;
        }
    }
}

/// The idle window the host is using right now, plus the full unified policy
/// the settings page displays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentIdleWindowStatus {
    pub secs: u64,
    /// `env` when `$TERMUL_AGENT_IDLE_REAP_SECS` is set, `operator` when the
    /// server locked its startup value, `setting` when App Preferences applies,
    /// `default` for the 10-minute default.
    pub source: &'static str,
    pub active_secs: u64,
    pub background_secs: u64,
    pub app_background_secs: u64,
    pub warm_secs: u64,
    pub one_shot_fallback_secs: u64,
    pub max_prewarm_agents: usize,
    pub max_idle_agents: usize,
}

struct IdleWindowState {
    baseline_secs: u64,
    /// `Some("env" | "operator")` keeps [`IdleWindowState::baseline_secs`] as
    /// the live window. `None` lets the App Preferences override apply.
    lock: Option<&'static str>,
    ui_override_secs: Option<u64>,
}

impl Default for IdleWindowState {
    fn default() -> Self {
        Self {
            baseline_secs: DEFAULT_AGENT_IDLE_WINDOW_SECS,
            lock: None,
            ui_override_secs: None,
        }
    }
}

/// A log label chosen here, never the caller's string.
fn idle_window_log_source(source: &str) -> &'static str {
    match source {
        "env" => "env",
        "operator" => "operator",
        "setting" => "setting",
        _ => "default",
    }
}

fn status_with_policy(secs: u64, source: &'static str) -> AgentIdleWindowStatus {
    let policy = AgentIdlePolicy::from_active_window(secs);
    AgentIdleWindowStatus {
        secs: policy.active_secs,
        source,
        active_secs: policy.active_secs,
        background_secs: policy.background_secs,
        app_background_secs: policy.app_background_secs,
        warm_secs: policy.warm_secs,
        one_shot_fallback_secs: policy.one_shot_fallback_secs,
        max_prewarm_agents: policy.max_prewarm_agents,
        max_idle_agents: policy.max_idle_agents,
    }
}

fn resolve_idle_window(state: &IdleWindowState) -> AgentIdleWindowStatus {
    let baseline = if state.baseline_secs == 0 {
        DEFAULT_AGENT_IDLE_WINDOW_SECS
    } else {
        state.baseline_secs
    };
    if let Some(source) = state.lock {
        return status_with_policy(baseline, source);
    }
    if let Some(secs) = state.ui_override_secs.filter(|secs| *secs > 0) {
        return status_with_policy(secs, "setting");
    }
    status_with_policy(baseline, "default")
}

static IDLE_WINDOW: std::sync::LazyLock<parking_lot::Mutex<IdleWindowState>> =
    std::sync::LazyLock::new(|| parking_lot::Mutex::new(IdleWindowState::default()));

/// Serializes tests that mutate [`IDLE_WINDOW`]. Cargo runs test threads in
/// parallel, and the router test and the precedence test share this static.
/// A Tokio mutex so the router test can keep it across `.await` (Clippy
/// rejects a blocking guard there).
#[cfg(test)]
pub(crate) static IDLE_WINDOW_TEST_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

/// Install the process baseline. `lock` is `"env"` or `"operator"` when a
/// later settings override must not change the live window. `None` leaves the
/// window open for App Preferences.
pub fn install_agent_idle_baseline(secs: u64, lock: Option<&'static str>) {
    let baseline = if secs == 0 {
        DEFAULT_AGENT_IDLE_WINDOW_SECS
    } else {
        secs
    };
    {
        let mut state = IDLE_WINDOW.lock();
        state.baseline_secs = baseline;
        state.lock = lock;
    }
    let live = resolved_agent_idle_window();
    // Log only a fixed label. The window length is caller-supplied (flag, env,
    // or Settings) and must not be copied into the log line.
    log::info!(
        target: LOG_TARGET,
        "agent idle window baseline installed: locked={} source={}",
        lock.is_some(),
        idle_window_log_source(live.source)
    );
}

/// Store the App Preferences override (`None` clears it). A locked baseline
/// (env var or server operator config) keeps the live window unchanged.
pub fn set_agent_idle_window_override(secs: Option<u64>) {
    {
        let mut state = IDLE_WINDOW.lock();
        state.ui_override_secs = secs.filter(|value| *value > 0);
    }
    let live = resolved_agent_idle_window();
    // `secs` comes from Settings. Log a fixed label, not that value.
    log::info!(
        target: LOG_TARGET,
        "agent idle window override updated: source={}",
        idle_window_log_source(live.source)
    );
}

/// The window the reaper and the settings probe use.
#[must_use]
pub fn resolved_agent_idle_window() -> AgentIdleWindowStatus {
    resolve_idle_window(&IDLE_WINDOW.lock())
}

/// Closure the desktop and `troupe-server` reapers pass so each sweep sees a
/// settings change.
#[must_use]
pub fn live_agent_idle_window() -> Duration {
    Duration::from_secs(resolved_agent_idle_window().secs)
}

#[cfg(test)]
pub(crate) fn reset_agent_idle_window_for_tests() {
    *IDLE_WINDOW.lock() = IdleWindowState::default();
}
