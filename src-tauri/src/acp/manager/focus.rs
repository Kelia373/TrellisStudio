//! Main-canvas focus tracking for the idle agent reaper.
//!
//! The renderer reports the session the main canvas is showing. The reaper
//! never reaps that session's live ACP agent, and keeps the previous focused
//! agent for two hours when focus moves to a different live agent. This is a
//! pure in-memory hint: a missing or stale report simply falls back to the
//! ordinary idle window.

use std::collections::HashSet;

use super::*;

/// Current and previous focus anchors. `previous_focused_agent_id` is the
/// live agent the focus left when it moved to another agent (or to none).
#[derive(Debug, Clone, Default)]
pub(super) struct FocusState {
    pub(super) focused_session_id: Option<SessionId>,
    pub(super) focused_agent_id: Option<AgentId>,
    pub(super) previous_focused_agent_id: Option<AgentId>,
}

/// A clone of the focus anchors, read once per reaper sweep.
#[derive(Debug, Clone, Default)]
pub struct FocusSnapshot {
    pub focused_session_id: Option<SessionId>,
    pub focused_agent_id: Option<AgentId>,
    pub previous_focused_agent_id: Option<AgentId>,
}

/// How long a freshly created bot's agents keep their 2-hour keep-alive tier.
pub const CREATED_BOT_KEEP_ALIVE_SECS: u64 = 7200;

impl AcpManager {
    /// Record a newly created bot's 2-hour keep-alive expiry (`now + 7200s`).
    pub fn mark_new_bot_keep_alive(&self, slug: &str) {
        let slug = slug.trim();
        if slug.is_empty() {
            return;
        }
        let until = std::time::Instant::now() + Duration::from_secs(CREATED_BOT_KEEP_ALIVE_SECS);
        self.created_bot_keep_alive_until
            .lock()
            .insert(slug.to_string(), until);
    }

    /// The recorded keep-alive expiry for `slug`, if it has not been pruned.
    #[must_use]
    pub fn created_bot_keep_alive_until(&self, slug: &str) -> Option<std::time::Instant> {
        self.created_bot_keep_alive_until
            .lock()
            .get(slug)
            .copied()
    }

    /// Active newly-created bot slugs at `now`; expired entries are dropped so
    /// the bot naturally falls back to the ordinary reaping policy.
    #[must_use]
    pub fn active_created_bot_keep_alives(&self, now: std::time::Instant) -> Vec<String> {
        let mut keep_alive = self.created_bot_keep_alive_until.lock();
        keep_alive.retain(|_, until| *until > now);
        let mut slugs: Vec<String> = keep_alive.keys().cloned().collect();
        slugs.sort();
        slugs
    }

    /// Record which session the main canvas is showing (`None`: no live chat
    /// is focused). When focus switches away from a different live agent, that
    /// agent becomes the previous focused agent (the 2-hour keep-alive tier).
    pub fn set_focused_session(&self, session_id: Option<SessionId>) {
        let live: HashSet<AgentId> = self.agents.lock().keys().cloned().collect();
        let new_agent = session_id
            .as_ref()
            .and_then(|session_id| self.resolve_session_agent(session_id, &live));
        let mut focus = self.focus.lock();
        if focus.focused_session_id == session_id {
            focus.focused_agent_id = new_agent;
            return;
        }
        let old_agent = focus.focused_agent_id.clone();
        if let Some(old_agent) = old_agent
            .filter(|old| Some(old) != new_agent.as_ref() && live.contains(old))
        {
            focus.previous_focused_agent_id = Some(old_agent);
        }
        focus.focused_session_id = session_id;
        focus.focused_agent_id = new_agent;
    }

    /// Snapshot the current focus anchors for one reaper sweep.
    #[must_use]
    pub fn focus_snapshot(&self) -> FocusSnapshot {
        let focus = self.focus.lock();
        FocusSnapshot {
            focused_session_id: focus.focused_session_id.clone(),
            focused_agent_id: focus.focused_agent_id.clone(),
            previous_focused_agent_id: focus.previous_focused_agent_id.clone(),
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

    /// The previous focused live agent, if any.
    #[must_use]
    pub fn previous_focused_agent_id(&self) -> Option<AgentId> {
        self.focus.lock().previous_focused_agent_id.clone()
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
