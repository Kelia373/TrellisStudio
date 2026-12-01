use serde_json::json;

use super::preserved_entry;

#[test]
fn a_preserved_entry_needs_this_tab_id_and_a_claim() {
    let reply = json!({
        "projectId": "alpha",
        "terminals": [
            { "id": "pty-1", "shell": "/bin/bash", "cwd": "/w/alpha", "pid": 77, "cols": 100, "rows": 30, "claim": "c1", "hasLiveAttachment": false },
            { "id": "pty-2", "shell": "/bin/bash", "cwd": "/w/alpha", "pid": 78, "cols": 80, "rows": 24, "hasLiveAttachment": true }
        ]
    });
    let found = preserved_entry(&reply, "pty-1").expect("pty-1 has a claim");
    assert_eq!((found.pid, found.cols, found.rows, found.claim.as_str()), (77, 100, 30, "c1"));
    assert!(preserved_entry(&reply, "pty-2").is_none(), "no claim, nothing to attach with");
    assert!(preserved_entry(&reply, "pty-3").is_none(), "not preserved");
}

#[test]
fn the_screens_rows_reach_the_accessibility_tree_as_text_runs() {
    let mut rt = crate::term_select::tests::shown(b"hello rows\r\nsecond line");
    rt.frame(0.1);
    let tree = rt.accessibility_tree();
    let runs: Vec<String> = tree
        .nodes
        .iter()
        .filter(|(_, node)| format!("{:?}", node.role()) == "TextRun")
        .filter_map(|(_, node)| node.value().map(str::to_owned))
        .collect();
    assert_eq!(runs.get(..3), Some(&["hello rows\n".to_owned(), "second line\n".to_owned(), "\n".to_owned()][..]), "{runs:?}");
    assert_eq!(runs.len(), 24, "one run per screen row");
}

#[test]
fn a_finished_commands_dot_shows_in_the_padding_outside_the_screens_clip() {
    let mut rt = crate::term_select::tests::shown(b"\x1b]133;A;termul\x07ls /nope\r\nno such file\r\n\x1b]133;D;2;termul\x07");
    rt.frame(0.1);
    let elements = rt.elements();
    let dot = elements
        .iter()
        .find(|e| e.label.as_deref() == Some("Command failed (exit code 2)") && !e.exiting)
        .expect("the failure dot");
    assert_eq!((dot.visible[2], dot.visible[3]), (6.0, 6.0), "drawn whole, not clipped: {:?}", dot.visible);
    let grid = elements.iter().find(|e| e.key.as_deref().is_some_and(|k| k.ends_with("-grid"))).expect("the grid").rect;
    assert_eq!(grid[0] - (dot.rect[0] + dot.rect[2]), 5.0, "5 px left of the text");
}

/// Spawn reply `call` makes `id` a live terminal tab of `p-a` in the active pane.
fn spawned(s: &mut crate::State, call: u64, id: &str) {
    let pane = s.workspace.tree().active_pane_id.clone();
    s.terms.sessions.spawn(call, "p-a", Some(pane));
    s.terminal_output(client::terminal::Output::Reply {
        call,
        result: Ok(json!({ "id": id, "shell": "bash", "cwd": "/a", "pid": 10, "cols": 40, "rows": 20, "claim": "c" })),
    });
}

/// The terminal layouts written so far, oldest first.
fn layout_writes(s: &crate::State) -> Vec<serde_json::Value> {
    s.sync
        .sent
        .iter()
        .filter_map(|c| match c {
            client::ws::Command::Call { payload, .. } if payload["key"].as_str().is_some_and(|k| k.ends_with("/terminals/p-a")) && payload.get("value").is_some() => {
                Some(payload["value"]["data"].clone())
            }
            _ => None,
        })
        .collect()
}

/// Alpha on screen with its workspace record and terminal layout read (`saved` terminals).
fn alpha_with_layout(saved: serde_json::Value) -> crate::State {
    let mut s = crate::tests::showing_alpha();
    s.apply(crate::tests::read_reply(7, serde_json::Value::Null));
    s.apply(crate::tests::read_reply(8, saved));
    s.persist_workspace();
    s
}

#[test]
fn terminal_names_are_saved_in_the_projects_terminal_layout() {
    let mut s = alpha_with_layout(serde_json::Value::Null);
    assert!(layout_writes(&s).is_empty(), "nothing changed since the read");
    spawned(&mut s, 41, "pty-1");
    // The attach names it; a test state has no terminal link to attach with.
    s.terms.names.insert("pty-1".into(), "Terminal 1".into());
    s.persist_workspace();
    let writes = layout_writes(&s);
    let last = writes.last().expect("the new terminal is saved");
    assert_eq!(last["terminals"][0]["id"], "pty-1");
    assert_eq!(last["terminals"][0]["name"], "Terminal 1");
    assert_eq!(last["terminals"][0]["cwd"], "/a");
    assert_eq!(last["activeTerminalId"], "pty-1");
    s.persist_workspace();
    assert_eq!(layout_writes(&s).len(), writes.len(), "an unchanged layout is not written again");
    s.phone.rename = Some(("pty-1".into(), rune::TextEdit::new("server")));
    s.drawer_end_rename(true);
    s.persist_workspace();
    assert_eq!(layout_writes(&s).last().expect("the rename is saved")["terminals"][0]["name"], "server");
}

#[test]
fn a_restored_terminal_takes_its_saved_name() {
    let saved = json!({ "activeTerminalId": "pty-1", "terminals": [{ "id": "pty-1", "name": "server", "shell": "bash", "scrollback": ["x"] }] });
    let mut s = alpha_with_layout(saved);
    s.terms.sessions.restore(90, "p-a", "pty-1");
    let reply = json!({ "projectId": "p-a", "terminals": [{ "id": "pty-1", "shell": "bash", "cwd": "/a", "pid": 7, "cols": 80, "rows": 24, "claim": "c1" }] });
    s.terminal_restored(90, Ok(reply));
    assert_eq!(s.terms.names.get("pty-1").map(String::as_str), Some("server"), "the name it had before the restart");
}

/// The call of the last terminal layout write.
fn last_layout_call(s: &crate::State) -> u64 {
    s.sync
        .sent
        .iter()
        .rev()
        .find_map(|c| match c {
            client::ws::Command::Call { call, payload, .. } if payload["key"].as_str().is_some_and(|k| k.ends_with("/terminals/p-a")) && payload.get("value").is_some() => Some(*call),
            _ => None,
        })
        .expect("a layout write")
}

#[test]
fn a_new_active_terminal_and_a_failed_write_are_saved_again() {
    let mut s = alpha_with_layout(serde_json::Value::Null);
    spawned(&mut s, 41, "pty-1");
    spawned(&mut s, 42, "pty-2");
    s.persist_workspace();
    assert_eq!(layout_writes(&s).last().expect("saved")["activeTerminalId"], "pty-2");
    let pane = s.workspace.tree().active_pane_id.clone();
    let tab = model::workspace::leaves(s.workspace.root())
        .into_iter()
        .flat_map(|leaf| leaf.tabs.iter())
        .find(|t| matches!(t, model::workspace::Tab::Terminal { terminal_id, .. } if terminal_id == "pty-1"))
        .map(|t| t.id().to_owned())
        .expect("pty-1's tab");
    s.workspace.step(model::workspace::Event::SetActiveTab(pane, tab));
    s.persist_workspace();
    assert_eq!(layout_writes(&s).last().expect("saved")["activeTerminalId"], "pty-1", "picking another terminal is saved");
    let writes = layout_writes(&s).len();
    let call = last_layout_call(&s);
    s.apply(client::ws::Output::Reply { call, result: Err(troupe_protocol::ws::WsError { code: "STORE".into(), message: "disk".into(), details: None }) });
    s.now += 1.0;
    s.persist_workspace();
    assert_eq!(layout_writes(&s).len(), writes, "a failed write waits before it is tried again");
    s.now += 5.0;
    s.persist_workspace();
    assert_eq!(layout_writes(&s).len(), writes + 1, "then the layout is written again");
}

#[test]
fn a_restore_reply_after_a_project_switch_names_from_its_own_project() {
    let mut s = alpha_with_layout(serde_json::Value::Null);
    s.terms.layouts.insert("p-b".into(), vec![json!({ "id": "pty-7", "name": "beta logs", "shell": "bash" })]);
    s.terms.sessions.restore(91, "p-b", "pty-7");
    let reply = json!({ "projectId": "p-b", "terminals": [{ "id": "pty-7", "shell": "bash", "cwd": "/b", "pid": 8, "cols": 80, "rows": 24, "claim": "c2" }] });
    s.terminal_restored(91, Ok(reply));
    assert_eq!(s.terms.names.get("pty-7").map(String::as_str), Some("beta logs"));
}
