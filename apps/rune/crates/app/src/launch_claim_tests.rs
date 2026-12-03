//! A Send from the launcher takes the warm session the launcher prepared, as `AgentLauncher`
//! claims it before `launchChat`, instead of starting a second agent for the chat.

use client::ws::{Command, Output};
use serde_json::{Value, json};
use troupe_protocol::ws::WsRequestType;

use crate::State;
use crate::composer::Host;
use crate::tests::{read_reply, showing_alpha};

/// Alpha shown and one agent read.
fn ready() -> State {
    let mut s = showing_alpha();
    s.apply(read_reply(8, Value::Null));
    s.apply(read_reply(9, Value::Null));
    s.agents_loaded(Some(json!([{ "id": "cfg-a", "name": "A", "command": "a" }])));
    s.last_agent_loaded(Some(json!({ "agentId": "cfg-a", "mode": "acp" })));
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

fn reply(s: &mut State, kind: WsRequestType, result: Value) {
    let (call, _) = calls(s, kind).pop().unwrap_or_else(|| panic!("no {kind:?} sent"));
    s.apply(Output::Reply { call, result: Ok(Some(result)) });
    s.flush_chat();
}

/// The launcher on screen, its agent warmed into `warm-1` on `agent-w`.
fn warmed() -> (State, Host) {
    let mut s = ready();
    s.open_new_chat(None, None, "test");
    let host = Host::Launcher("p-a".into());
    s.composer.attach.shown.borrow_mut().push(host.clone());
    s.launcher_warm();
    s.flush_chat();
    reply(&mut s, WsRequestType::SpawnAgent, json!({ "agentId": "agent-w" }));
    reply(&mut s, WsRequestType::CreateSession, json!({ "sessionId": "warm-1" }));
    let cwd = s.selector_ctx(&host).cwd;
    assert!(s.chat.acp.prepare_status("cfg-a", &cwd).prepared, "the launcher's agent is warm");
    (s, host)
}

#[test]
fn a_send_from_the_launcher_takes_the_warm_session_instead_of_starting_another_agent() {
    let (mut s, host) = warmed();
    s.draft_mut(&host).edit.insert("go");
    s.composer_send(&host);
    s.flush_chat();
    assert!(s.composer.launching.is_none(), "no agent starts for the chat");
    let promoted = calls(&s, WsRequestType::PromoteSession);
    assert_eq!(promoted.last().map(|(_, p)| p["sessionId"].clone()), Some(json!("warm-1")), "the warm session becomes the chat");
    let prompt = calls(&s, WsRequestType::SendPrompt).pop().expect("the first prompt goes");
    assert_eq!((prompt.1["sessionId"].clone(), prompt.1["agentId"].clone()), (json!("warm-1"), json!("agent-w")));
}
