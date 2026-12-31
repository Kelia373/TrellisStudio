//! Main-canvas focus and user-activity presence for the idle agent reaper.
//!
//! The renderer reports which session the main canvas is showing, whether the
//! app window is visible/focused, and real user input events. This is a pure
//! in-memory hint: a missing or stale report falls back to the ordinary
//! background idle window, never a permanent exemption.

use std::collections::HashSet;

use super::*;
use crate::web::config::AGENT_USER_ACTIVITY_TTL_SECS;

/// Presence report from one client (desktop window or shared-live browser).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentPresenceReport {
    pub focused_session_id: Option<SessionId>,
    pub app_visible: bool,
    /// `true` only for a real user input event; stamps the activity clock.
    pub user_active: bool,
}

/// Current focus and presence anchors. No previous-focus or bot keep-alive
/// tier: every agent shares the one unified idle policy.
#[derive(Debug, Clone, Default)]
pub(super) struct FocusState {
    pub(super) focused_session_id: Option<SessionId>,
    pub(super) focused_agent_id: Option<AgentId>,
    pub(super) app_visible: bool,
    pub(super) last_user_activity_at: Option<std::time::Instant>,
}

/// A clone of the focus/presence anchors read once per reaper sweep.
#[derive(Debug, Clone, Default)]
pub struct FocusSnapshot {
    pub focused_session_id: Option<SessionId>,
    pub focused_agent_id: Option<AgentId>,
    /// App window visible/focused (false when minimized or in background).
    pub app_visible: bool,
    /// A real user input was reported within the freshness TTL.
    pub user_active: bool,
}

impl AcpManager {
    /// Report the main-canvas focus, app visibility and real user activity.
    pub fn report_agent_presence(&self, report: AgentPresenceReport) {
        self.report_agent_presence_at(report, std::time::Instant::now());
    }

    /// [`Self::report_agent_presence`] with an explicit clock reading (tests
    /// drive the reaper with a controllable clock).
    pub fn report_agent_presence_at(&self, report: AgentPresenceReport, now: std::time::Instant) {
        let live: HashSet<AgentId> = self.agents.lock().keys().cloned().collect();
        let new_agent = report
            .focused_session_id
            .as_ref()
            .and_then(|session_id| self.resolve_session_agent(session_id, &live));
        let mut focus = self.focus.lock();
        focus.focused_session_id = report.focused_session_id;
        focus.focused_agent_id = new_agent;
        focus.app_visible = report.app_visible;
        if report.user_active {
            focus.last_user_activity_at = Some(now);
        }
    }

    /// Record which session the main canvas is showing (`None`: no live chat
    /// is focused). Compatibility wrapper for older clients: focus is treated
    /// as a visible app and a real user action.
    pub fn set_focused_session(&self, session_id: Option<SessionId>) {
        self.report_agent_presence(AgentPresenceReport {
            focused_session_id: session_id,
            app_visible: true,
            user_active: true,
        });
    }

    /// Snapshot the current focus and presence for one reaper sweep.
    #[must_use]
    pub fn focus_snapshot(&self) -> FocusSnapshot {
        self.focus_snapshot_at(std::time::Instant::now())
    }

    /// [`Self::focus_snapshot`] at an explicit clock reading.
    #[must_use]
    pub fn focus_snapshot_at(&self, now: std::time::Instant) -> FocusSnapshot {
        let focus = self.focus.lock();
        let ttl = Duration::from_secs(AGENT_USER_ACTIVITY_TTL_SECS);
        FocusSnapshot {
            focused_session_id: focus.focused_session_id.clone(),
            focused_agent_id: focus.focused_agent_id.clone(),
            app_visible: focus.app_visible,
            user_active: focus
                .last_user_activity_at
                .is_some_and(|at| now.saturating_duration_since(at) <= ttl),
        }
    }

    /// The focused session id, if any.
    #[must_use]
    pub fn focused_session_id(&self) -> Option<SessionId> {
        self.focus.lock().focused_session_id.clone()
    }

    /// The live agent owning the focused session, if resolved.
    #[must_use]
    pub fn focused_agent_id(&self) -> Option<AgentId> {
        self.focus.lock().focused_agent_id.clone()
    }

    /// Remember that `agent_id` owns `session_id` (recorded with launch recipes
    /// and by test fixtures so a focus switch can resolve the agent at once).
    pub(super) fn remember_session_agent(&self, session_id: &str, agent_id: &AgentId) {
        self.session_agents
            .lock()
            .insert(SessionId(session_id.to_string()), agent_id.clone());
    }

    #[cfg(test)]
    pub(super) fn remember_test_sessions(
        &self,
        agent_id: &AgentId,
        sessions: &std::collections::HashSet<String>,
    ) {
        let mut owners = self.session_agents.lock();
        for session_id in sessions {
            owners.insert(SessionId(session_id.clone()), agent_id.clone());
        }
    }

    fn resolve_session_agent(
        &self,
        session_id: &SessionId,
        live: &HashSet<AgentId>,
    ) -> Option<AgentId> {
        let from_recipe = self
            .recipes
            .lock()
            .get(session_id)
            .map(|recipe| recipe.agent_id.clone())
            .filter(|agent_id| live.contains(agent_id));
        if from_recipe.is_some() {
            return from_recipe;
        }
        self.session_agents
            .lock()
            .get(session_id)
            .filter(|agent_id| live.contains(agent_id))
            .cloned()
    }
}
