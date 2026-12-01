//! Saving the visible project's terminal layout (`terminals/<projectId>`,
//! `useTerminalAutoSave`): the terminals its tabs show, under their names, so a restart
//! brings each one back as it was named. Written when a terminal opens, closes or is renamed.

use model::persistence::terminal_layout::{self, Shown};
use model::workspace::Tab;
use serde_json::Value;

use crate::State;
use crate::sync::Pending;

impl State {
    /// The layout read with the project's workspace record: the list the next write merges
    /// into. The first list worked out from it is taken as written.
    pub(crate) fn terminal_layout_read(&mut self, project_id: &str, list: Option<&Value>) {
        let list = list.and_then(Value::as_array).cloned().unwrap_or_default();
        self.terms.layouts.insert(project_id.to_owned(), list);
        self.terms.layout_written.remove(project_id);
    }

    /// The visible project's terminal tabs, in tab order, with what this client knows of each.
    fn shown_terminals(&self) -> Vec<Shown> {
        let mut seen = std::collections::BTreeSet::new();
        model::workspace::leaves(self.workspace.root())
            .into_iter()
            .flat_map(|leaf| leaf.tabs.iter())
            .filter_map(|tab| match tab {
                Tab::Terminal { terminal_id, .. } if !terminal_id.is_empty() && seen.insert(terminal_id.clone()) => Some(terminal_id),
                _ => None,
            })
            .map(|id| {
                let session = self.terms.sessions.sessions.get(id);
                Shown {
                    id: id.clone(),
                    // A terminal this client does not hold (an SSH shell) keeps what was saved.
                    name: session.and_then(|_| self.terms.names.get(id).cloned()),
                    shell: session.map(|s| s.shell.clone()),
                    cwd: session.map(|s| s.cwd.clone()),
                }
            })
            .collect()
    }

    /// Writes the visible project's terminal layout when its list changed since the last
    /// write. Nothing is written before the layout was read, so React's entries are kept.
    pub(crate) fn persist_terminal_layout(&mut self) {
        let Some(project) = self.workspace.project().map(str::to_owned) else { return };
        let Some(saved) = self.terms.layouts.get(&project) else { return };
        let list = terminal_layout::terminals(saved, &self.shown_terminals());
        let Some(written) = self.terms.layout_written.get(&project) else {
            self.terms.layout_written.insert(project, list);
            return;
        };
        if *written == list {
            return;
        }
        let active = model::workspace::leaves(self.workspace.root())
            .into_iter()
            .find(|leaf| leaf.id == self.workspace.tree().active_pane_id)
            .and_then(|leaf| leaf.tabs.iter().find(|t| Some(t.id()) == leaf.active_tab_id.as_deref()))
            .and_then(|tab| match tab {
                Tab::Terminal { terminal_id, .. } => Some(terminal_id.clone()),
                _ => None,
            });
        log::info!("[term] saving a terminal layout ({} terminals)", list.len());
        let value = terminal_layout::layout(list.clone(), active.as_deref(), model::snapshots::iso(crate::editor_host::epoch_ms()));
        self.terms.layouts.insert(project.clone(), list.clone());
        self.terms.layout_written.insert(project.clone(), list);
        let key = terminal_layout::key(&project);
        self.write(&key, value, Pending::Write(key.clone()));
    }
}
