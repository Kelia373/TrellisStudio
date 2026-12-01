//! A chat's Changes segment (`ChatStatusChips`' Changes, `useChatChangedFiles`,
//! `useChangesSeen`) and its transcript selection (`SelectionContextLayer`), wired to the app:
//! the chat's folder is read again when its agent's tool calls change or its turn ends, the
//! panel's Discard all runs on the git driver, and a selection in the messages becomes a
//! context pill in the chat's composer.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};

use model::acp::changed_files::{self, ChatChangedFiles, GitFiles, Source};
use model::git::Event;
use model::workspace::normalize_path;
use ui::chat::changes::Phase;
use ui::composer::{Context, Pill};

use crate::State;
use crate::composer::Host;

/// `GIT_CHANGES_REFRESH_DEBOUNCE_MS`, in seconds.
const REFRESH_DEBOUNCE: f64 = 0.5;

/// What made a chat's last git read, and when the next one is due.
#[derive(Clone, Debug, PartialEq)]
struct Refresh {
    cwd: String,
    trigger: (usize, usize, bool),
    due: Option<f64>,
}

/// The Changes panels' state.
#[derive(Default)]
pub struct ChatChanges {
    /// The chat whose Changes panel is open.
    pub open: Option<String>,
    /// "Discard all" in the open panel.
    pub phase: Phase,
    /// The last discard's error, by chat.
    pub errors: BTreeMap<String, String>,
    /// The files each chat showed when its changes were last looked at (`changesFingerprint`).
    pub seen: BTreeMap<String, String>,
    refreshed: BTreeMap<String, Refresh>,
    /// Folders whose diff stat is watched.
    watched: BTreeSet<String>,
}

/// A transcript selection that can become a context.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub session: String,
    pub context: Context,
    pub dragging: bool,
    /// The text selection cleared while the pointer was on "Add to context": a press on the
    /// button clears it before its release lands.
    pub cleared: bool,
}

#[derive(Default)]
pub struct ChatSelection {
    pub held: Option<Held>,
    /// Where the button last stood, for the press that cleared the selection.
    pub anchor: Cell<Option<(f32, f32)>>,
    pub hover: bool,
}

/// What a chat's Changes segment draws from.
pub struct ChangesView {
    pub cwd: String,
    pub changes: ChatChangedFiles,
    pub first_read: bool,
    pub status_error: Option<String>,
}

impl State {
    /// A chat's own folder; None for a quick chat (no Git view, no Changes).
    pub(crate) fn chat_cwd(&self, session: &str) -> Option<String> {
        self.file_link_roots(Some(session)).0
    }

    /// The files the chat changed, from its tool calls and the git store.
    pub(crate) fn chat_changes(&self, session: &str) -> Option<ChangesView> {
        let cwd = self.chat_cwd(session)?;
        let tools = self.chat.acp.tool_calls.get(session).map_or(&[][..], Vec::as_slice);
        let cache = &self.git.cache;
        let errors = cache.errors(&cwd);
        let statuses = cache.statuses.get(&normalize_path(&cwd)).map(Vec::as_slice);
        let git = changed_files::git_files(&cwd, statuses, errors.status.is_some(), cache.diff_stat(&cwd), errors.diff_stat.is_some());
        let first_read = git == GitFiles::Loading;
        let changes = changed_files::chat_changed_files(&cwd, tools, git);
        let status_error = errors.status.filter(|_| changes.source == Source::Git);
        Some(ChangesView { cwd, changes, first_read, status_error })
    }

    /// The segment's blue dot: changed files not looked at yet.
    pub(crate) fn chat_changes_new(&self, session: &str, changes: &ChatChangedFiles) -> bool {
        !changes.files.is_empty() && self.chat.changes.seen.get(session).map(String::as_str) != Some(changed_files::fingerprint(&changes.files).as_str())
    }

    fn mark_changes_seen(&mut self, session: &str) {
        if let Some(view) = self.chat_changes(session) {
            self.chat.changes.seen.insert(session.to_owned(), changed_files::fingerprint(&view.changes.files));
        }
    }

    /// Each frame: reads the visible chat's folder on first sight, and again 0.5 s after its
    /// tool calls change or its turn ends (`useGitChangedFiles`); a Git view on that folder
    /// counts as looking at its changes. Returns when it wants to run next.
    pub(crate) fn chat_changes_tick(&mut self) -> Option<f64> {
        if self.status != client::link::Status::Live {
            return None;
        }
        let session = crate::view::active_chat_session(self)?;
        let cwd = self.chat_cwd(&session)?;
        let tools = self.chat.acp.tool_calls.get(&session).map_or(&[][..], Vec::as_slice);
        let settled = tools
            .iter()
            .filter(|t| matches!(t.get("status").and_then(serde_json::Value::as_str), Some("completed" | "failed")))
            .count();
        let trigger = (tools.len(), settled, ui::chat::turn_active(&self.chat.acp, &session));
        let now = self.now;
        let refresh = match self.chat.changes.refreshed.get(&session) {
            Some(r) if r.cwd == cwd && r.trigger == trigger => r.due.is_some_and(|due| due <= now),
            Some(r) if r.cwd == cwd => {
                let due = now + REFRESH_DEBOUNCE;
                self.chat.changes.refreshed.insert(session.clone(), Refresh { cwd: cwd.clone(), trigger, due: Some(due) });
                return Some(due);
            }
            _ => true,
        };
        if refresh {
            self.chat.changes.refreshed.insert(session.clone(), Refresh { cwd: cwd.clone(), trigger, due: None });
            self.refresh_chat_folder(&cwd);
        }
        if self.git_view_shows(&cwd) && self.chat_changes(&session).is_some_and(|v| self.chat_changes_new(&session, &v.changes)) {
            self.mark_changes_seen(&session);
        }
        self.chat.changes.refreshed.get(&session).and_then(|r| r.due)
    }

    fn refresh_chat_folder(&mut self, cwd: &str) {
        if self.chat.changes.watched.insert(normalize_path(cwd)) {
            self.git_step(Event::WatchDiffStat(cwd.to_owned()));
        }
        self.git_step(Event::RefreshStatus(cwd.to_owned()));
        self.git_step(Event::RefreshDiffStat(cwd.to_owned()));
    }

    /// The desktop Changes tab or the phone Git sheet shows `cwd`'s working copy.
    fn git_view_shows(&self, cwd: &str) -> bool {
        let Some(project) = self.active_project() else { return false };
        if self.git_cwd().is_none_or(|g| normalize_path(&g) != normalize_path(cwd)) {
            return false;
        }
        let tab = self.layout.record.side_panel_visible && self.layout.tab(&project.id) == model::shell_layout::Tab::Changes;
        tab || self.overlays.is_open(crate::git::GIT_SHEET)
    }

    /// Opens or closes a chat's Changes panel; opening counts its changes as seen.
    pub(crate) fn set_changes_open(&mut self, session: &str, open: bool) {
        self.chat.changes.phase = Phase::Idle;
        if open {
            self.chat.changes.open = Some(session.to_owned());
            self.mark_changes_seen(session);
        } else if self.chat.changes.open.as_deref() == Some(session) {
            self.chat.changes.open = None;
        }
    }

    /// "Open in Git": the Changes tab on the desktop, the Git sheet on the phone.
    pub(crate) fn open_git_changes(&mut self, phone: bool) {
        self.chat.changes.open = None;
        if phone {
            self.overlays.open(crate::git::GIT_SHEET);
            return;
        }
        let Some(project) = self.active_project().map(|p| p.id.clone()) else { return };
        let tab = serde_json::to_value(model::shell_layout::Tab::Changes).unwrap_or_default();
        self.layout_step(model::shell_layout::Event::SetLastColumnTab(project, tab));
        self.layout_step(model::shell_layout::Event::SetSidePanelVisible(serde_json::json!(true)));
    }

    /// The confirmed Discard all: the chat's files, relative to the repository root.
    pub(crate) fn discard_chat_changes(&mut self, session: &str) {
        let Some(view) = self.chat_changes(session) else { return };
        if view.changes.files.is_empty() || ui::chat::turn_active(&self.chat.acp, session) || self.chat.changes.phase == Phase::Running {
            return;
        }
        let root = view.changes.row_base.clone();
        let paths: Vec<String> = view.changes.files.iter().map(|f| changed_files::repo_relative(&f.path, &root)).collect();
        log::info!("[chat-changes] discarding {} files", paths.len());
        self.chat.changes.phase = Phase::Running;
        self.git_chat_discard(session.to_owned(), view.cwd, root, paths);
    }

    /// The discard settled.
    pub(crate) fn chat_discard_settled(&mut self, session: String, cwd: String, root: String, error: Option<String>) {
        self.chat.changes.phase = Phase::Idle;
        match error {
            Some(error) => {
                log::warn!("[chat-changes] discard failed");
                self.chat.changes.errors.insert(session, error);
            }
            None => {
                self.chat.changes.errors.remove(&session);
            }
        }
        // The discard refreshed the repository root; the chat reads its own folder.
        if normalize_path(&root) != normalize_path(&cwd) {
            self.git_step(Event::RefreshStatus(cwd));
        }
    }

    /// The error's "Try again".
    pub(crate) fn retry_chat_changes(&mut self, session: &str) {
        self.chat.changes.errors.remove(session);
        if let Some(cwd) = self.chat_cwd(session) {
            self.git_step(Event::RefreshStatus(cwd));
        }
    }

    /// The transcript's selection changed.
    pub(crate) fn transcript_selected(&mut self, session: &str, selected: Option<ui::chat::Selected>) {
        let sel = &mut self.chat.selection;
        match selected {
            Some(s) => sel.held = Some(Held { session: session.to_owned(), context: s.context, dragging: s.dragging, cleared: false }),
            None if sel.hover => {
                if let Some(held) = &mut sel.held {
                    held.cleared = true;
                }
            }
            None => sel.held = None,
        }
    }

    /// The pointer entered or left "Add to context".
    pub(crate) fn selection_button_hover(&mut self, on: bool) {
        let sel = &mut self.chat.selection;
        sel.hover = on;
        if !on && sel.held.as_ref().is_some_and(|h| h.cleared) {
            sel.held = None;
        }
    }

    /// Whether Cmd/Ctrl+L has a selection to add.
    pub(crate) fn can_add_selection(&self) -> bool {
        self.chat.selection.held.as_ref().is_some_and(|h| !h.cleared && !h.dragging && crate::chat_view::composer_shown(self, &h.session))
    }

    /// Adds the held selection to its chat's composer as a context pill at the caret.
    pub(crate) fn add_selection_context(&mut self, tx: &mut rune::Tx) -> bool {
        let Some(held) = self.chat.selection.held.take() else { return false };
        self.chat.selection.hover = false;
        if !crate::chat_view::composer_shown(self, &held.session) {
            return false;
        }
        let kind = if held.context.language.is_some() { "code" } else { "text" };
        log::info!("[chat] added a selection context ({kind}, {} chars)", held.context.text.chars().count());
        let pill = Pill::Context { text: held.context.text, language: held.context.language };
        let host = Host::Chat(held.session);
        ui::composer::field::insert_pill_at_caret(&mut self.draft_mut(&host).edit, &pill);
        tx.clear_text_selection();
        tx.focus(format!("{}-field", host.key()), true);
        true
    }
}

#[cfg(test)]
#[path = "chat_changes_tests.rs"]
mod tests;
