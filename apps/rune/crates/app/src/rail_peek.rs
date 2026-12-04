//! The collapsed rail's hover panels (`RailHoverPanel`): when they open and close
//! ([`model::rail_peek`]), and the working copies whose uncommitted diff stat the project cards
//! show (`useProjectDiffStat`: every open project's, watched only while the rail is collapsed).

use std::collections::BTreeSet;

use model::git::Event;
use model::rail_peek::Target;

use crate::State;

impl State {
    /// The pointer entered (`on`) or left a collapsed rail trigger.
    pub(crate) fn peek_hover(&mut self, target: Target, on: bool) {
        let now = self.now;
        self.rail.peek.hover(target, on, now);
    }

    /// The pointer entered (`on`) or left the shown hover panel.
    pub(crate) fn peek_panel_hover(&mut self, on: bool) {
        let now = self.now;
        self.rail.peek.panel_hover(on, now);
    }

    /// Opens and closes the hover panels that came due, and keeps the diff-stat watches on the
    /// open projects while the rail is collapsed. Returns whether a panel changed and when to
    /// run again.
    pub(crate) fn rail_peek_tick(&mut self, now: f64) -> (bool, Option<f64>) {
        let collapsed = self.rail.collapsed_drawn.get();
        let mut changed = false;
        if !collapsed && (self.rail.peek.shown().is_some() || self.rail.peek.next().is_some()) {
            self.rail.peek.close();
            changed = true;
        }
        // A panel whose project went away (or has no chats left to peek at) has no trigger or
        // panel on screen to fire the pointer leave, so drop it here.
        let mut peek = std::mem::take(&mut self.rail.peek);
        let dropped = peek.retain(|t| self.peek_target_drawable(t));
        self.rail.peek = peek;
        if dropped {
            log::debug!("[rail] hover panel dropped: its project or chats are gone");
            changed = true;
        }
        // A row menu opened from a panel keeps the panel up meanwhile.
        let hold = self.overlays.is_open(crate::rail::CHAT_MENU) || self.overlays.is_open(crate::rail::PROJECT_MENU);
        if self.rail.peek.tick(now, hold) {
            log::debug!("[rail] hover panel {}", if self.rail.peek.shown().is_some() { "opened" } else { "closed" });
            changed = true;
        }
        self.sync_stat_watches(collapsed);
        (changed, self.rail.peek.next_wake(now, hold))
    }

    /// Whether `target`'s panel can still draw: its project is open and, for the chat peek, it
    /// has chats shown (`RailProjectChats` unmounts with no cards or a hidden list).
    fn peek_target_drawable(&self, target: &Target) -> bool {
        let (Target::Chats(id) | Target::Card(id)) = target;
        let Some(project) = self.projects.store.projects.iter().find(|p| p.id == *id) else { return false };
        match target {
            Target::Card(_) => true,
            Target::Chats(_) => {
                self.layout.record.chats_hidden_by_project.get(id) != Some(&true) && !self.rail_project_chats(project).is_empty()
            }
        }
    }

    /// The working copies the collapsed rail's project cards read their diff stat from: every
    /// open project with a path that is not known to be outside git.
    fn stat_cwds(&self) -> BTreeSet<String> {
        let (groups, ungrouped) = crate::rail_view::layout(&self.projects.store.projects, &self.projects.store.groups);
        groups
            .into_iter()
            .flat_map(|(_, members)| members)
            .chain(ungrouped)
            .filter(|p| p.client.is_git_repo != Some(false))
            .filter_map(|p| p.path.clone())
            .collect()
    }

    fn sync_stat_watches(&mut self, collapsed: bool) {
        if self.status != client::link::Status::Live && collapsed {
            return;
        }
        let want = if collapsed { self.stat_cwds() } else { BTreeSet::new() };
        if want == self.rail.stat_watches {
            return;
        }
        let have = std::mem::take(&mut self.rail.stat_watches);
        let (gone, added) = (have.difference(&want).count(), want.difference(&have).count());
        log::info!("[rail] diff stat watches: {added} added, {gone} released");
        for cwd in have.difference(&want) {
            self.git_step(Event::UnwatchDiffStat(cwd.clone()));
        }
        for cwd in want.difference(&have) {
            self.git_step(Event::WatchDiffStat(cwd.clone()));
            self.git_step(Event::RefreshDiffStat(cwd.clone()));
        }
        self.rail.stat_watches = want;
    }
}

#[cfg(test)]
#[path = "rail_peek_tests.rs"]
mod tests;
