//! A project's terminal layout (`terminals/<projectId>`, device scope,
//! `PersistedTerminalLayout`): the terminals the project shows, with their tab names, so a
//! restart brings each terminal back under the name it had (`useTerminalAutoSave`).
//!
//! The app reads the layout with the workspace record, keeps its terminal list, and writes the
//! list again when a terminal opens, closes or is renamed. An entry it read keeps its other
//! fields (React's scrollback, transcript, modes and agent metadata).

use serde_json::{Map, Value, json};

/// The device key of a project's terminal layout, under `device/<deviceId>/`.
#[must_use]
pub fn key(project_id: &str) -> String {
    format!("terminals/{project_id}")
}

/// A terminal tab the project shows: its id, and what the app knows of it (a restored tab
/// not attached yet knows nothing).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Shown {
    pub id: String,
    pub name: Option<String>,
    pub shell: Option<String>,
    pub cwd: Option<String>,
}

/// The saved name of terminal `id` in a layout's terminal list.
#[must_use]
pub fn saved_name(saved: &[Value], id: &str) -> Option<String> {
    saved
        .iter()
        .find(|t| t["id"].as_str() == Some(id))
        .and_then(|t| t["name"].as_str())
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
}

/// The terminal list to save: one entry per shown terminal, in tab order. A terminal the
/// saved list names keeps its entry with the name, shell and cwd the app knows now; a
/// terminal the app knows nothing of and the list does not name (a restored tab whose PTY is
/// gone) is left out.
#[must_use]
pub fn terminals(saved: &[Value], shown: &[Shown]) -> Vec<Value> {
    shown
        .iter()
        .filter_map(|tab| {
            let before = saved.iter().find(|t| t["id"].as_str() == Some(tab.id.as_str()));
            if before.is_none() && tab.name.is_none() && tab.shell.is_none() {
                return None;
            }
            let mut entry: Map<String, Value> = before.and_then(Value::as_object).cloned().unwrap_or_default();
            entry.insert("id".into(), json!(tab.id));
            if let Some(name) = &tab.name {
                entry.insert("name".into(), json!(name));
            }
            if let Some(shell) = &tab.shell {
                entry.insert("shell".into(), json!(shell));
            }
            if let Some(cwd) = tab.cwd.as_ref().filter(|c| !c.is_empty()) {
                entry.insert("cwd".into(), json!(cwd));
            }
            // `PersistedTerminal` requires both.
            entry.entry("name").or_insert_with(|| json!("Terminal"));
            entry.entry("shell").or_insert_with(|| json!(""));
            Some(Value::Object(entry))
        })
        .collect()
}

/// The stored layout: the list, the active terminal (when the list has it) and the time.
#[must_use]
pub fn layout(terminals: Vec<Value>, active: Option<&str>, updated_at: String) -> Value {
    let active = active.filter(|id| terminals.iter().any(|t| t["id"].as_str() == Some(id)));
    json!({ "activeTerminalId": active, "terminals": terminals, "updatedAt": updated_at })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(id: &str, name: Option<&str>) -> Shown {
        Shown { id: id.into(), name: name.map(str::to_owned), shell: Some("bash".into()), cwd: Some("/w".into()) }
    }

    #[test]
    fn a_rename_keeps_the_saved_entry_fields() {
        let saved = vec![json!({ "id": "t1", "name": "Terminal 1", "shell": "zsh", "scrollback": ["a"], "kind": "agent" })];
        let list = terminals(&saved, &[shown("t1", Some("server"))]);
        assert_eq!(list, vec![json!({ "id": "t1", "name": "server", "shell": "bash", "cwd": "/w", "scrollback": ["a"], "kind": "agent" })]);
    }

    #[test]
    fn a_restored_tab_not_attached_keeps_its_saved_name() {
        let saved = vec![json!({ "id": "t1", "name": "build", "shell": "bash" })];
        let tab = Shown { id: "t1".into(), ..Shown::default() };
        assert_eq!(terminals(&saved, &[tab]), saved);
        assert_eq!(saved_name(&saved, "t1").as_deref(), Some("build"));
        assert_eq!(saved_name(&saved, "t2"), None);
    }

    #[test]
    fn closed_and_unknown_terminals_are_left_out_in_tab_order() {
        let saved = vec![json!({ "id": "gone", "name": "old", "shell": "" })];
        let list = terminals(&saved, &[shown("t2", Some("Terminal 2")), Shown { id: "t3".into(), ..Shown::default() }, shown("t1", Some("one"))]);
        let ids: Vec<&str> = list.iter().filter_map(|t| t["id"].as_str()).collect();
        assert_eq!(ids, ["t2", "t1"]);
    }

    #[test]
    fn the_layout_names_an_active_terminal_it_lists() {
        let list = vec![json!({ "id": "t1", "name": "a", "shell": "" })];
        assert_eq!(layout(list.clone(), Some("t1"), "now".into())["activeTerminalId"], json!("t1"));
        assert_eq!(layout(list, Some("t9"), "now".into())["activeTerminalId"], Value::Null);
        assert_eq!(key("p"), "terminals/p");
    }
}
