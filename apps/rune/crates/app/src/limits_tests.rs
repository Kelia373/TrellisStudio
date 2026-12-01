//! The usage-limit docks, the context card's Compact and the Background rail at work: a
//! near-limit warning and its dismiss, the at-limit notice that switches and continues with
//! the switch notice, continuing when the window resets, the host's own switch the chat
//! follows, `/compact` from the desktop ring, and the commands the agent left running.

use client::ws::Output;
use rune::Runtime;
use serde_json::{Value, json};
use troupe_protocol::ws::{WsEvent, WsEventType, WsRequestType};

use crate::State;
use crate::composer_accounts_tests::{answer, calls, claude_chat, claude_snapshot, reopen, settle};
use crate::tests::{present, tap};

const CHAT: &str = "chat-1";
const DOCK: &str = "limit-claude-chat-1";

fn set_limit(rt: &mut Runtime<State>, limit: Value) {
    rt.update_if(|s, _| {
        let usage = json!({ "used": 50000, "size": 200000, "baselineUsed": 0, "updatedAt": 1.0, "source": "acp", "rateLimit": limit });
        s.chat.acp.session_usage.insert(CHAT.into(), serde_json::from_value(usage).expect("usage"));
        true
    });
    settle(rt);
}

fn texts(rt: &Runtime<State>) -> Vec<String> {
    rt.elements().into_iter().filter(|e| !e.exiting).filter_map(|e| e.text).collect()
}

fn shows(rt: &Runtime<State>, words: &str) -> bool {
    texts(rt).iter().any(|t| t.contains(words))
}

fn deliver(rt: &mut Runtime<State>, kind: WsEventType, seq: u64, payload: Value) {
    rt.update_if(|s, _| {
        s.apply(Output::Event(WsEvent { sid: Some(CHAT.into()), seq, kind, payload: payload.clone() }));
        true
    });
    settle(rt);
}

#[test]
fn a_chat_near_its_limit_warns_until_dismissed() {
    let mut rt = claude_chat();
    set_limit(&mut rt, json!({ "status": "allowed_warning", "percent": 84.4, "kind": "five_hour", "resetsAt": null }));
    assert!(present(&rt, DOCK), "the warning docks on the composer");
    assert!(shows(&rt, "Personal has used 84% of its 5-hour limit."));
    assert!(present(&rt, &format!("{DOCK}-menu")), "Claude offers its other Accounts in a menu");
    tap(&mut rt, &format!("{DOCK}-dismiss"));
    settle(&mut rt);
    assert!(!present(&rt, DOCK), "Dismiss hides it for this window");
    set_limit(&mut rt, json!({ "status": "allowed_warning", "percent": 90, "kind": "five_hour", "resetsAt": 99 }));
    assert!(present(&rt, DOCK), "a new window shows it again");
}

#[test]
fn at_the_limit_the_chat_switches_and_continues_with_the_switch_notice() {
    let mut rt = claude_chat();
    set_limit(&mut rt, json!({ "status": "rejected", "kind": "five_hour", "resetsAt": null }));
    assert!(present(&rt, DOCK));
    assert!(shows(&rt, "Personal reached its 5-hour limit. It resets soon. Your draft is kept."));
    assert!(shows(&rt, "Go on with"));
    tap(&mut rt, &format!("{DOCK}-switch"));
    let (_, set) = calls(&rt.state, WsRequestType::SetChatClaudeAccount).pop().expect("the switch goes to the host");
    assert_eq!(set, json!({ "projectId": "p-a", "sessionId": CHAT, "accountId": "work", "expectedAccountId": "personal" }));
    settle(&mut rt);
    assert!(shows(&rt, "Switching to Work and continuing…"));
    answer(&mut rt, WsRequestType::SetChatClaudeAccount, json!({ "applied": true }));
    answer(&mut rt, WsRequestType::CloseSession, json!({}));
    reopen(&mut rt, "agent-2");
    let prompts = calls(&rt.state, WsRequestType::SendPrompt);
    let text = prompts.last().map(|(_, p)| p["content"][0]["text"].clone()).expect("the chat continues with a prompt");
    assert_eq!(
        text,
        json!("You moved this chat from Claude account Personal to Work because Personal reached its 5-hour limit. Continue the task you were working on. Subagents and background commands that were running before the switch were stopped; restart the ones that are still needed.")
    );
    assert_eq!(rt.state.chat.acp.session_usage[CHAT].rate_limit, None, "the limit clears once the chat runs again");
    assert!(rt.state.composer.limits.switching.is_empty());
    assert!(!present(&rt, DOCK));
}

#[test]
fn with_no_other_account_the_chat_continues_when_the_window_resets() {
    let mut rt = claude_chat();
    let mut snapshot = claude_snapshot(json!({}), json!({}));
    snapshot["accounts"][1]["signedIn"] = json!(false);
    rt.update_if(|s, _| {
        s.account_group_mut(model::settings::accounts::Provider::Claude).snapshot = Some(snapshot.clone());
        true
    });
    set_limit(&mut rt, json!({ "status": "rejected", "kind": "five_hour", "resetsAt": 2_000_000_000.0 }));
    assert!(shows(&rt, "No other account has room left right now."));
    tap(&mut rt, &format!("{DOCK}-resume"));
    let (_, set) = calls(&rt.state, WsRequestType::SetClaudeResume).pop().expect("the continue goes to the host");
    assert_eq!(set, json!({ "sessionId": CHAT, "at": 2_000_000_000_000.0 }));
    answer(&mut rt, WsRequestType::SetClaudeResume, json!({}));
    deliver(&mut rt, WsEventType::ClaudeLimitAction, 1, json!({ "sessionId": CHAT, "projectId": "p-a", "action": "resume_scheduled", "at": 2_000_000_000_000.0 }));
    assert!(shows(&rt, "Continues at"), "the dock says when the chat continues");
    assert!(!present(&rt, &format!("{DOCK}-resume")));
    tap(&mut rt, &format!("{DOCK}-cancel-resume"));
    let (_, cancel) = calls(&rt.state, WsRequestType::SetClaudeResume).pop().expect("cancel");
    assert_eq!(cancel, json!({ "sessionId": CHAT, "at": null }));
    deliver(&mut rt, WsEventType::ClaudeLimitAction, 2, json!({ "sessionId": CHAT, "projectId": "p-a", "action": "failed", "reason": "no account" }));
    deliver(&mut rt, WsEventType::ClaudeLimitAction, 2, json!({ "sessionId": CHAT, "projectId": "p-a", "action": "failed", "reason": "no account" }));
    let failures = rt.state.toasts.visible().iter().filter(|t| t.title == "Troupe could not continue the chat").count();
    assert_eq!(failures, 1, "a replayed failure toasts once");
}

#[test]
fn a_chat_the_host_moved_follows_its_new_agent_once_it_connects() {
    let mut rt = claude_chat();
    set_limit(&mut rt, json!({ "status": "rejected", "kind": "five_hour", "resetsAt": null }));
    let switched = json!({ "sessionId": CHAT, "projectId": "p-a", "action": "switched",
        "from": { "id": "personal", "name": "Personal" }, "to": { "id": "work", "name": "Work" }, "fromAgentId": "agent-1", "newAgentId": "agent-9" });
    deliver(&mut rt, WsEventType::ClaudeLimitAction, 3, switched);
    assert_eq!(rt.state.chat.acp.sessions[CHAT].agent_id, "agent-1", "the new agent has not connected here yet");
    rt.update_if(|s, _| {
        s.chat.acp.agent_status.insert("agent-9".into(), json!("connected"));
        true
    });
    settle(&mut rt);
    assert_eq!(rt.state.chat.acp.sessions[CHAT].agent_id, "agent-9");
    assert_eq!(rt.state.chat.acp.session_usage[CHAT].rate_limit, None);
    assert!(rt.state.toasts.visible().iter().any(|t| t.title == "Personal reached its limit. Continued on Work."));
}

#[test]
fn the_desktop_context_card_compacts_once() {
    let mut rt = claude_chat();
    rt.update_if(|s, _| {
        s.chat.acp.commands.insert(CHAT.into(), vec![json!({ "name": "compact", "description": "Compact the context" })]);
        let wrote = json!({ "id": "u-1", "role": "user", "blocks": [{ "type": "text", "text": "hi" }], "streaming": false, "timestamp": 0 });
        s.chat.acp.messages.entry(CHAT.into()).or_default().push(serde_json::from_value(wrote).expect("message"));
        true
    });
    set_limit(&mut rt, Value::Null);
    tap(&mut rt, "composer-chat-chat-1-context");
    assert!(present(&rt, "composer-chat-chat-1-compact"), "the card offers Compact when the agent lists /compact");
    tap(&mut rt, "composer-chat-chat-1-compact");
    let prompts = calls(&rt.state, WsRequestType::SendPrompt);
    assert_eq!(prompts.len(), 1);
    assert_eq!(prompts[0].1["content"], json!([{ "type": "text", "text": "/compact" }]));
    tap(&mut rt, "composer-chat-chat-1-compact");
    assert_eq!(calls(&rt.state, WsRequestType::SendPrompt).len(), 1, "a pending request sends nothing more");
    assert!(shows(&rt, "Compacting…"));
}

#[test]
fn the_background_rail_lists_the_commands_the_agent_left_running() {
    let mut rt = claude_chat();
    rt.update_if(|s, _| {
        let session = s.chat.acp.sessions.get_mut(CHAT).expect("the chat");
        session.background_commands = Some(json!({ "agentId": "agent-1", "revision": 1, "commands": [
            { "toolCallId": "tc-1", "title": "Dev server", "command": "bun dev", "startedAtMs": 0, "state": "running" },
            { "toolCallId": "tc-2", "title": "", "command": "cargo test", "startedAtMs": 0, "endedAtMs": 65_000, "state": "ended" },
        ] }));
        true
    });
    settle(&mut rt);
    let key = "chat-background-chat-1";
    let label = rt.elements().into_iter().find(|e| e.key.as_deref() == Some(&format!("{key}-segment"))).and_then(|e| e.label);
    assert_eq!(label.as_deref(), Some("Background commands: 1 running, 1 ended"));
    tap(&mut rt, &format!("{key}-segment"));
    assert!(present(&rt, &format!("{key}-row-tc-1")));
    assert!(shows(&rt, "The agent gets each result when the command ends."));
    assert!(shows(&rt, "1m 05s"), "an ended command shows how long it ran");
    tap(&mut rt, &format!("{key}-row-tc-2"));
    assert_eq!(rt.state.chat.background_open, None, "a row closes the panel");
}
