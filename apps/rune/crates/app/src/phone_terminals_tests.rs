use client::terminal::{Command, Output};
use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::json;
use troupe_protocol::terminal::WebTerminalRequestType;

use super::{RENAME_FIELD, Section, rows};
use crate::State;
use crate::tests::{present, tap};

/// Spawn reply `call` makes `id` a live terminal tab in the active pane.
fn spawned(s: &mut State, call: u64, id: &str) {
    let pane = s.workspace.tree().active_pane_id.clone();
    s.terms.sessions.spawn(call, "p-a", Some(pane));
    s.terminal_output(Output::Reply {
        call,
        result: Ok(json!({ "id": id, "shell": "bash", "cwd": "/a", "pid": 10, "cols": 40, "rows": 20, "claim": "c" })),
    });
}

/// A phone showing project `p-a` with the drawer open on its Terminals section.
fn drawer(terminals: &[&str]) -> Runtime<State> {
    let mut s = crate::tests::showing_alpha();
    s.apply(client::ws::Output::Reply { call: 7, result: Ok(None) });
    s.apply(client::ws::Output::Reply { call: 8, result: Ok(None) });
    for (i, id) in terminals.iter().enumerate() {
        spawned(&mut s, 41 + i as u64, id);
    }
    s.overlays.open(crate::DRAWER);
    let mut rt = Runtime::new(s, crate::view, (390.0, 844.0), rune::Env::new(true, 1.0));
    rt.frame(0.0);
    rt.frame(0.016);
    tap(&mut rt, "drawer-tab-terminals");
    rt
}

fn spawns(rt: &Runtime<State>) -> usize {
    rt.state.terms.sent.iter().filter(|c| matches!(c, Command::Call { kind: WebTerminalRequestType::Spawn, .. })).count()
}

#[test]
fn the_terminals_tab_lists_the_open_terminals_and_offers_a_new_one() {
    let mut rt = drawer(&["pty-1", "pty-2"]);
    assert_eq!(rt.state.phone.section, Section::Terminals);
    let tabs: Vec<String> = rows(&rt.state).into_iter().map(|r| r.terminal).collect();
    assert_eq!(tabs, ["pty-1", "pty-2"]);
    for r in rows(&rt.state) {
        assert!(present(&rt, &format!("drawer-terminal-{}", r.tab)), "a row for {}", r.terminal);
    }
    assert!(!present(&rt, "drawer-search"), "the chat search is the Chats section's");
    assert!(!present(&rt, "drawer-new-chat"));
    let before = spawns(&rt);
    tap(&mut rt, "drawer-new-terminal");
    assert_eq!(spawns(&rt), before + 1, "New terminal opens a shell");
    assert!(!rt.state.overlays.is_open(crate::DRAWER), "and the drawer closes");
}

#[test]
fn a_project_without_terminals_says_so() {
    let mut rt = drawer(&[]);
    assert!(present(&rt, "drawer-terminals"));
    assert!(rows(&rt.state).is_empty());
    tap(&mut rt, "drawer-tab-chats");
    assert!(present(&rt, "drawer-search"), "Chats brings the search back");
    assert!(present(&rt, "drawer-new-chat"));
}

#[test]
fn a_row_shows_its_terminal_renames_it_and_closes_it() {
    let mut rt = drawer(&["pty-1", "pty-2"]);
    let first = rows(&rt.state).remove(0);
    tap(&mut rt, &format!("drawer-terminal-{}", first.tab));
    let active = rt.state.workspace.tree().active_pane_id.clone();
    let shown = model::workspace::leaves(rt.state.workspace.root())
        .into_iter()
        .find(|l| l.id == active)
        .and_then(|l| l.active_tab_id.clone());
    assert_eq!(shown.as_deref(), Some(first.tab.as_str()), "the row's tab shows");
    assert!(!rt.state.overlays.is_open(crate::DRAWER));

    rt.update_if(|s, _| {
        s.overlays.open(crate::DRAWER);
        true
    });
    rt.frame(0.1);
    tap(&mut rt, "drawer-terminal-rename-pty-1");
    assert!(present(&rt, RENAME_FIELD), "the inline field opens");
    let select_all = KeyEvent { key: Key::Command('a'), mods: Mods::default() };
    rt.key(select_all);
    for ch in "build".chars() {
        rt.key(KeyEvent { key: Key::Text(ch.to_string()), mods: Mods::default() });
    }
    rt.key(KeyEvent { key: Key::Enter, mods: Mods::default() });
    rt.frame(0.2);
    assert_eq!(rt.state.terms.names.get("pty-1").map(String::as_str), Some("build"));
    assert!(!present(&rt, RENAME_FIELD));

    tap(&mut rt, "drawer-terminal-rename-pty-1");
    rt.key(KeyEvent { key: Key::Text("x".into()), mods: Mods::default() });
    rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
    rt.frame(0.3);
    assert_eq!(rt.state.terms.names.get("pty-1").map(String::as_str), Some("build"), "Escape keeps the name");
    assert!(rt.state.phone.rename.is_none());

    rt.state.reap_closed_tabs();
    rt.state.terms.sent.clear();
    tap(&mut rt, &format!("drawer-terminal-close-{}", first.tab));
    let left: Vec<String> = rows(&rt.state).into_iter().map(|r| r.terminal).collect();
    assert_eq!(left, ["pty-2"], "the row's tab closed");
    rt.state.reap_closed_tabs();
    assert!(
        rt.state.terms.sent.iter().any(|c| matches!(c, Command::Call { kind: WebTerminalRequestType::Kill, payload, .. } if payload["terminalId"] == "pty-1")),
        "and its shell went with it"
    );
}

#[test]
fn a_blank_rename_keeps_the_old_name() {
    let mut s = crate::tests::showing_alpha();
    s.terms.names.insert("pty-1".into(), "Terminal 1".into());
    s.phone.rename = Some(("pty-1".into(), rune::TextEdit::new("   ")));
    s.drawer_end_rename(true);
    assert_eq!(s.terms.names.get("pty-1").map(String::as_str), Some("Terminal 1"));
}

#[test]
fn the_drawer_opens_on_the_section_of_the_active_tab() {
    let mut rt = drawer(&["pty-1"]);
    rt.update_if(|s, _| {
        s.close(crate::DRAWER);
        s.phone.section = Section::Chats;
        true
    });
    rt.frame(0.2);
    tap(&mut rt, "phone-menu");
    assert_eq!(rt.state.phone.section, Section::Terminals, "a terminal shows, so Terminals is preselected");
}

#[test]
fn a_row_leaves_the_quick_chat_view_to_show_its_terminal() {
    let mut rt = drawer(&["pty-1"]);
    rt.update_if(|s, _| {
        s.new_chat.quick = Some(crate::new_chat::QuickView::Launcher);
        true
    });
    let first = rows(&rt.state).remove(0);
    tap(&mut rt, &format!("drawer-terminal-{}", first.tab));
    assert!(rt.state.new_chat.quick.is_none(), "the terminal is no longer hidden");
}
