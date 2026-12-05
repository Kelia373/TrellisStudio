//! Running subagents' elapsed timers in the chats on screen. Each poll compares what the drawn
//! chats' timers show with the last poll and reports a change when one turned over, so the
//! view rebuilds; it wakes again at the next turnover. No running subagent on screen, no wake.

use model::workspace::Tab;

use crate::{Route, State};

impl State {
    /// The chats drawn now: Quick Chat when it shows (it covers the workspace), else the active
    /// chat tab of every pane of the shown project on the desktop (only the fullscreen pane's
    /// while one is), or of the active pane on a phone.
    pub(crate) fn drawn_chats(&self) -> Vec<String> {
        if self.new_chat.quick.is_some() {
            return match self.quick_chat_tab() {
                Some(Tab::AgentChat { session_id, .. }) => vec![session_id],
                _ => Vec::new(),
            };
        }
        if self.route != Route::Workspace {
            return Vec::new();
        }
        let desktop = self.rail.drag.desktop.get();
        if desktop && self.ssh.model.workspace_open && self.ssh_available() {
            return Vec::new();
        }
        if self.workspace.record().is_none() || self.workspace.project() != self.active_project().map(|p| p.id.as_str()) {
            return Vec::new();
        }
        let tree = self.workspace.tree();
        let fullscreen = tree.fullscreen_pane_id.as_deref().filter(|id| model::workspace::find_leaf(&tree.root, id).is_some());
        let only = if desktop { fullscreen } else { Some(tree.active_pane_id.as_str()) };
        model::workspace::leaves(self.workspace.root())
            .into_iter()
            .filter(|leaf| only.is_none_or(|id| leaf.id == id))
            .filter_map(|leaf| match leaf.tabs.iter().find(|tab| Some(tab.id()) == leaf.active_tab_id.as_deref()) {
                Some(Tab::AgentChat { session_id, .. }) => Some(session_id.clone()),
                _ => None,
            })
            .collect()
    }

    /// Whether a drawn chat's running subagent timer turned over since the last poll, and when
    /// (in `now`'s clock) the next one does.
    pub(crate) fn subagent_clock_tick(&mut self, now: f64) -> (bool, Option<f64>) {
        let wall = ui::chat::subagents::now_ms();
        let (mut shown, mut next_ms): (Vec<u64>, Option<f64>) = (Vec::new(), None);
        for session_id in self.drawn_chats() {
            let (seconds, next) = ui::chat::subagents::clock(&self.chat.acp, &session_id, wall);
            shown.extend(seconds);
            next_ms = match (next_ms, next) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
        }
        let changed = shown != self.chat.subagent_clock;
        if shown.is_empty() != self.chat.subagent_clock.is_empty() {
            log::debug!("[subagents] running timers on screen: {}", shown.len());
        }
        if changed {
            self.chat.subagent_clock = shown;
        }
        // A hair past the turnover, so the next poll reads the new second.
        (changed, next_ms.map(|ms| now + ms / 1000.0 + 0.002))
    }
}
