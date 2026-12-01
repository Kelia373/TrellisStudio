use client::ws::{Command, Output};
use rune::{Key, KeyEvent, Mods, Runtime};
use serde_json::{Value, json};
use troupe_protocol::ws::{WsError, WsRequestType};

use super::IMPORT_CHATS;
use crate::State;
use crate::tests::{loaded, present, runtime_with, tap};

const CLAUDE: &str = "acp-registry:claude-acp";

/// Alpha active with its one chat, and Codex and Claude configured.
fn ready_state() -> State {
    let mut s = loaded();
    s.agents_loaded(Some(json!([
        { "id": "codex", "name": "Codex", "command": "codex-acp" },
        { "id": CLAUDE, "name": "Claude Code", "command": "claude-acp" },
    ])));
    s
}

fn calls(s: &State, kind: WsRequestType) -> Vec<(u64, Value)> {
    s.sync
        .sent
        .iter()
        .filter_map(|c| match c {
            Command::Call { call, kind: k, payload, .. } if *k == kind => Some((*call, payload.clone())),
            _ => None,
        })
        .collect()
}

fn reply(rt: &mut Runtime<State>, kind: WsRequestType, result: Result<Value, WsError>) {
    let (call, _) = calls(&rt.state, kind).pop().unwrap_or_else(|| panic!("no {kind:?} sent"));
    rt.update_if(|s, _| {
        s.apply(Output::Reply { call, result: result.clone().map(Some) });
        s.flush_chat();
        true
    });
    rt.frame(rt.state.now + 0.2);
    rt.frame(rt.state.now + 0.4);
}

fn answer(rt: &mut Runtime<State>, kind: WsRequestType, value: Value) {
    reply(rt, kind, Ok(value));
}

fn open(rt: &mut Runtime<State>) {
    rt.update_if(|s, _| {
        s.open_import_chats();
        s.flush_chat();
        true
    });
    rt.frame(0.1);
}

/// The dialog open on Claude with its agent up and `sessions` listed.
fn listed(sessions: Value) -> Runtime<State> {
    let mut rt = runtime_with(ready_state(), (1280.0, 800.0));
    open(&mut rt);
    assert!(!calls(&rt.state, WsRequestType::SpawnAgent).is_empty(), "the agent starts");
    assert_eq!(rt.state.import_config_id().as_deref(), Some(CLAUDE), "Claude is the default agent");
    let capabilities = json!({ "loadSession": true, "sessionCapabilities": { "list": {} } });
    answer(&mut rt, WsRequestType::SpawnAgent, json!({ "agentId": "agent-1", "capabilities": capabilities, "authMethods": [] }));
    let (_, list) = calls(&rt.state, WsRequestType::ListSessions).pop().expect("a page is asked for");
    assert_eq!(list, json!({ "agentId": "agent-1", "cwd": "/w/alpha", "cursor": null, "projectId": "p-a" }));
    answer(&mut rt, WsRequestType::ListSessions, json!({ "sessions": sessions }));
    rt
}

#[test]
fn the_rail_menu_offers_the_import_on_the_open_project() {
    let mut rt = runtime_with(ready_state(), (1280.0, 800.0));
    tap(&mut rt, "rail-add-project");
    assert_eq!(rt.state.overlays.top(), Some(crate::rail::ADD_MENU));
    // New project, New folder group, the separator, then Import chats.
    tap(&mut rt, "add-project-menu-item3");
    assert_eq!(rt.state.overlays.top(), Some(IMPORT_CHATS));
    assert!(present(&rt, "import-chats-loading"), "it looks for chats first");
    assert!(present(&rt, "import-chats-agent-field"), "two agents: the Agent select shows");
}

#[test]
fn a_listing_offers_the_chats_the_history_lacks_and_imports_the_picked_ones() {
    let mut rt = listed(json!([
        { "sessionId": "s-1", "title": "Fix the login", "updatedAt": "2026-11-30T10:00:00Z" },
        { "sessionId": "chat-1", "title": "Already here" },
        { "sessionId": "s-2" },
    ]));
    assert!(present(&rt, "import-chat-s-1"));
    assert!(present(&rt, "import-chat-s-2"));
    assert!(!present(&rt, "import-chat-chat-1"), "a chat the rail lists is not offered");
    assert_eq!(rt.state.import_ui.chats.footer_status().as_deref(), Some("0 selected"));
    tap(&mut rt, "import-chat-s-1");
    assert_eq!(rt.state.import_ui.chats.primary_label(), "Import 1 chat");
    tap(&mut rt, "import-chats-import");
    let (_, import) = calls(&rt.state, WsRequestType::ImportAgentSession).pop().expect("the chat is imported");
    assert_eq!(import["sessionId"], "s-1");
    assert_eq!(import["cwd"], "/w/alpha");
    assert_eq!(import["projectId"], "p-a");
    assert_eq!(import["title"], "Fix the login");
    assert_eq!(import["updatedAt"], 1_796_032_800_000_i64);
    assert_eq!(rt.state.import_ui.chats.footer_status().as_deref(), Some("Importing 1 of 1…"));
    let row = json!({ "sessionId": "s-1", "projectId": "p-a", "title": "Fix the login", "lastActivityAt": 5.0 });
    answer(&mut rt, WsRequestType::ImportAgentSession, row.clone());
    let chat = json!({ "sessionId": "chat-1", "projectId": "p-a", "title": "How does the web client decide", "lastActivityAt": 0.0 });
    answer(&mut rt, WsRequestType::ListPersistedSessions, json!([chat, row]));
    assert!(!rt.state.overlays.is_open(IMPORT_CHATS), "every chosen chat came in: the dialog closes");
    assert!(rt.state.chats.get("s-1").is_some(), "the rail lists the imported chat");
    assert!(present(&rt, "rail-chat-s-1"));
}

#[test]
fn a_failed_chat_stays_listed_with_its_reason_and_the_rest_leave() {
    let mut rt = listed(json!([{ "sessionId": "s-1", "title": "One" }, { "sessionId": "s-2", "title": "Two" }]));
    tap(&mut rt, "import-chats-all");
    assert_eq!(rt.state.import_ui.chats.selected.len(), 2);
    tap(&mut rt, "import-chats-import");
    answer(&mut rt, WsRequestType::ImportAgentSession, json!({ "sessionId": "s-1" }));
    let error = WsError { code: "acp_error".into(), message: "ACP_IMPORT_INCOMPLETE: replay ended".into(), details: None };
    reply(&mut rt, WsRequestType::ImportAgentSession, Err(error));
    answer(&mut rt, WsRequestType::ListPersistedSessions, json!([]));
    let chats = &rt.state.import_ui.chats;
    assert!(rt.state.overlays.is_open(IMPORT_CHATS));
    assert_eq!(chats.footer_status().as_deref(), Some("1 imported, 1 failed"));
    assert_eq!(chats.row_errors.get("s-2").map(String::as_str), Some("Part of this chat's history could not be read."));
    assert_eq!(chats.primary_label(), "Try again");
    assert!(present(&rt, "import-chat-s-2"));
    assert!(!present(&rt, "import-chat-s-1"), "the imported chat leaves the list");
    // The relisting after the run asks the agent again.
    assert_eq!(calls(&rt.state, WsRequestType::ListSessions).len(), 2);
}

#[test]
fn escape_during_a_run_stops_it_instead_of_closing() {
    let mut rt = listed(json!([{ "sessionId": "s-1" }, { "sessionId": "s-2" }]));
    tap(&mut rt, "import-chats-all");
    tap(&mut rt, "import-chats-import");
    rt.key(KeyEvent { key: Key::Escape, mods: Mods::default() });
    rt.update_if(|s, _| s.close_top());
    rt.frame(1.0);
    assert!(rt.state.overlays.is_open(IMPORT_CHATS), "the dialog stays up");
    assert!(rt.state.import_ui.chats.stopping);
    assert!(present(&rt, "import-chats-stop"));
    answer(&mut rt, WsRequestType::ImportAgentSession, json!({ "sessionId": "s-1" }));
    assert_eq!(calls(&rt.state, WsRequestType::ImportAgentSession).len(), 1, "no other chat starts");
    answer(&mut rt, WsRequestType::ListPersistedSessions, json!([]));
    assert_eq!(rt.state.import_ui.chats.footer_status().as_deref(), Some("1 imported, 1 skipped"));
}

#[test]
fn a_dialog_opened_before_the_agents_load_lists_once_they_arrive() {
    let mut rt = runtime_with(loaded(), (1280.0, 800.0));
    open(&mut rt);
    assert!(present(&rt, "import-chats-no-agent"));
    assert!(calls(&rt.state, WsRequestType::SpawnAgent).is_empty());
    rt.update_if(|s, _| {
        s.agents_loaded(Some(json!([{ "id": CLAUDE, "name": "Claude Code", "command": "claude-acp" }])));
        s.flush_chat();
        true
    });
    rt.frame(0.3);
    assert_eq!(calls(&rt.state, WsRequestType::SpawnAgent).len(), 1, "the listing starts");
    assert!(present(&rt, "import-chats-loading"));
    rt.update_if(|s, _| {
        s.agents_loaded(Some(json!([{ "id": CLAUDE, "name": "Claude Code", "command": "claude-acp" }])));
        true
    });
    assert_eq!(calls(&rt.state, WsRequestType::SpawnAgent).len(), 1, "a listing out is not started twice");
}

#[test]
fn an_agent_that_cannot_list_says_so() {
    let mut rt = runtime_with(ready_state(), (1280.0, 800.0));
    open(&mut rt);
    answer(&mut rt, WsRequestType::SpawnAgent, json!({ "agentId": "agent-1", "capabilities": {}, "authMethods": [] }));
    assert!(present(&rt, "import-chats-unsupported"));
    assert!(calls(&rt.state, WsRequestType::ListSessions).is_empty());
}

#[test]
fn a_listing_that_failed_shows_the_error_and_tries_again() {
    let mut rt = runtime_with(ready_state(), (1280.0, 800.0));
    open(&mut rt);
    let capabilities = json!({ "loadSession": true, "sessionCapabilities": { "list": {} } });
    answer(&mut rt, WsRequestType::SpawnAgent, json!({ "agentId": "agent-1", "capabilities": capabilities, "authMethods": [] }));
    let error = WsError { code: "acp_error".into(), message: "the agent crashed".into(), details: None };
    reply(&mut rt, WsRequestType::ListSessions, Err(error));
    assert!(present(&rt, "import-chats-error"), "{:?}", rt.state.import_ui.chats.phase);
    assert!(rt.state.toasts.visible().is_empty(), "the error shows in the dialog, not as a send toast");
    tap(&mut rt, "import-chats-retry");
    assert_eq!(calls(&rt.state, WsRequestType::ListSessions).len(), 2);
}

#[test]
fn the_phone_drawer_opens_the_import() {
    let mut rt = runtime_with(ready_state(), (390.0, 844.0));
    rt.update_if(|s, _| {
        s.overlays.open(crate::DRAWER);
        true
    });
    rt.frame(0.2);
    tap(&mut rt, "drawer-import");
    assert_eq!(rt.state.overlays.top(), Some(IMPORT_CHATS));
    assert!(present(&rt, "import-chats-dialog"));
}
