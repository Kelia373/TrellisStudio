//! A chat's Changes segment and its transcript selection, wired: the segment lists what the
//! chat's tool calls changed and git still holds, the panel discards through the git driver,
//! and "Add to context" (or Ctrl+L) puts the selection into the chat's composer.

use rune::Runtime;
use serde_json::json;

use crate::State;
use crate::composer::Host;
use crate::composer_accounts_tests::{claude_chat, settle};
use crate::tests::{present, tap};
use model::git::{DiffStat, FileDiffStat, StatusDetail};
use ui::composer::{Context, Pill};

const CHAT: &str = "chat-1";
const KEY: &str = "chat-changes-chat-1";

fn tool(id: &str, path: &str) -> model::acp::types::Object {
    json!({ "toolCallId": id, "kind": "edit", "status": "completed", "locations": [{ "path": path }],
        "content": [{ "type": "diff", "path": path, "oldText": "a\n", "newText": "b\nc\n" }] })
    .as_object()
    .cloned()
    .unwrap()
}

/// The chat in `/work` edited `src/a.rs` and `b.rs`; git holds both and one the user changed.
fn changed_chat() -> Runtime<State> {
    let mut rt = claude_chat();
    rt.update_if(|s, _| {
        let session = s.chat.acp.sessions.get_mut(CHAT).expect("the chat");
        session.rest.insert("cwd".into(), json!("/work"));
        session.rest.insert("projectId".into(), json!("p-a"));
        s.chat.acp.tool_calls.insert(CHAT.into(), vec![tool("t1", "src/a.rs"), tool("t2", "/work/b.rs")]);
        let message = json!({ "id": "m1", "role": "agent", "streaming": false, "timestamp": 1.0, "seq": 1.0,
            "blocks": [{ "type": "text", "text": "I changed two files for you." }] });
        s.chat.acp.messages.insert(CHAT.into(), vec![serde_json::from_value(message).unwrap()]);
        s.chat.loaded.insert(CHAT.into());
        let key = model::workspace::normalize_path("/work");
        let detail = |path: &str| StatusDetail { path: path.into(), status: "modified".into(), staged: false };
        s.git.cache.statuses.insert(key.clone(), vec![detail("src/a.rs"), detail("b.rs"), detail("mine.rs")]);
        let file = |path: &str, added| FileDiffStat { path: path.into(), added, removed: 1 };
        let files = Some(vec![file("src/a.rs", 3), file("b.rs", 1), file("mine.rs", 9)]);
        s.git.cache.diff_stats.insert(key, DiffStat { added: 13, removed: 3, files, root: Some("/work".into()) });
        true
    });
    settle(&mut rt);
    rt
}

fn segment_label(rt: &Runtime<State>) -> Option<String> {
    rt.elements().into_iter().find(|e| e.key.as_deref() == Some(&format!("{KEY}-segment"))).and_then(|e| e.label)
}

#[test]
fn the_segment_lists_only_the_files_the_chat_changed() {
    let mut rt = changed_chat();
    assert_eq!(segment_label(&rt).as_deref(), Some("Changes: 2 changed files, new changes"));
    tap(&mut rt, &format!("{KEY}-segment"));
    assert_eq!(rt.state.chat.changes.open.as_deref(), Some(CHAT));
    assert!(present(&rt, &format!("{KEY}-row-/work/src/a.rs")));
    assert!(present(&rt, &format!("{KEY}-row-/work/b.rs")));
    assert!(!present(&rt, &format!("{KEY}-row-/work/mine.rs")), "the user's own change is not the chat's");
    assert_eq!(segment_label(&rt).as_deref(), Some("Changes: 2 changed files"), "opening the list counts as seen");
    tap(&mut rt, &format!("{KEY}-row-/work/src/a.rs"));
    assert_eq!(rt.state.chat.changes.open, None, "a row closes the panel to open its file");
}

#[test]
fn discard_all_runs_on_the_git_driver_with_repository_paths() {
    let mut rt = changed_chat();
    tap(&mut rt, &format!("{KEY}-segment"));
    rt.state.git.unsent.clear();
    tap(&mut rt, &format!("{KEY}-discard-all"));
    tap(&mut rt, &format!("{KEY}-discard-confirm"));
    assert_eq!(rt.state.chat.changes.phase, ui::chat::changes::Phase::Running);
    let bodies: Vec<serde_json::Value> =
        rt.state.git.unsent.iter().filter(|(_, r)| r.path == "/git/discard").filter_map(|(_, r)| r.body.clone()).collect();
    let paths: Vec<&str> = bodies.iter().filter_map(|b| b["filePath"].as_str().or(b["path"].as_str())).collect();
    assert!(!bodies.is_empty(), "a discard write goes out");
    assert!(paths.iter().all(|p| !p.starts_with('/')), "relative to the repository root: {paths:?}");
    while let Some((task, _)) = rt.state.git.unsent.first().cloned() {
        rt.state.git.unsent.remove(0);
        rt.state.git_replied(task, Ok(serde_json::Value::Null));
    }
    assert_eq!(rt.state.chat.changes.phase, ui::chat::changes::Phase::Idle);
}

#[test]
fn the_visible_chat_reads_its_folder_and_again_after_its_tools_change() {
    let mut rt = changed_chat();
    rt.state.status = client::link::Status::Live;
    rt.state.git.unsent.clear();
    rt.state.chat_changes_tick();
    let routes: Vec<String> = rt.state.git.unsent.drain(..).map(|(_, r)| r.path).collect();
    assert!(routes.iter().any(|p| p == "/git/status"), "{routes:?}");
    rt.state.chat_changes_tick();
    assert!(rt.state.git.unsent.is_empty(), "nothing changed: no second read");
    rt.state.chat.acp.tool_calls.get_mut(CHAT).unwrap().push(tool("t3", "c.rs"));
    let due = rt.state.chat_changes_tick().expect("a debounced read");
    assert!(rt.state.git.unsent.is_empty());
    rt.state.now = due;
    rt.state.chat_changes_tick();
    assert!(rt.state.git.unsent.iter().any(|(_, r)| r.path == "/git/status"));
}

fn select(rt: &mut Runtime<State>, text: &str) {
    let context = Context { text: text.into(), language: Some("rust".into()) };
    rt.update_if(|s, _| {
        s.transcript_selected(CHAT, Some(ui::chat::Selected { context: context.clone(), dragging: false }));
        true
    });
    settle(rt);
}

fn contexts(s: &State) -> Vec<Pill> {
    let draft = s.draft(&Host::Chat(CHAT.into())).expect("the chat's draft");
    ui::composer::field::doc_of(&draft.edit).pills().filter(|p| matches!(p, Pill::Context { .. })).cloned().collect()
}

#[test]
fn ctrl_l_adds_the_selection_to_the_chats_composer() {
    let mut rt = changed_chat();
    select(&mut rt, "fn main() {}");
    assert!(rt.state.can_add_selection());
    let mac = rt.state.shortcuts.platform.mac;
    let mods = if mac { rune::Mods { cmd: true, ..rune::Mods::default() } } else { rune::Mods { ctrl: true, cmd: true, ..rune::Mods::default() } };
    rt.update_if(|s, tx| crate::keys::on_key(s, &rune::KeyEvent { key: rune::Key::Command('l'), mods }, tx));
    assert_eq!(contexts(&rt.state), [Pill::Context { text: "fn main() {}".into(), language: Some("rust".into()) }]);
    assert!(rt.state.chat.selection.held.is_none());
}

#[test]
fn a_cleared_selection_is_dropped_unless_the_pointer_is_on_the_button() {
    let mut rt = changed_chat();
    select(&mut rt, "one");
    rt.state.transcript_selected(CHAT, None);
    assert!(rt.state.chat.selection.held.is_none());
    select(&mut rt, "two");
    rt.state.selection_button_hover(true);
    rt.state.transcript_selected(CHAT, None);
    assert!(rt.state.chat.selection.held.as_ref().is_some_and(|h| h.cleared), "the press on the button keeps it");
    assert!(!rt.state.can_add_selection(), "the shortcut needs a live selection");
    rt.state.selection_button_hover(false);
    assert!(rt.state.chat.selection.held.is_none(), "leaving the button lets it go");
}
