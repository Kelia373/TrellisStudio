use serde_json::{Value, json};

use super::Follow;
use crate::acp::State;
use crate::acp::types::SessionStatus;

const CLAUDE: &str = "acp-registry:claude-acp";

fn state() -> State {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({ "s1": {
        "id": "s1", "agentId": "old", "status": "active", "title": null, "activeTurn": false,
        "openTurnId": null, "lastError": null, "cwd": "/p", "projectId": "proj",
    } });
    value["sessionUsage"] = json!({ "s1": { "used": 1, "size": 10, "baselineUsed": 0, "source": "acp", "rateLimit": { "status": "rejected" } } });
    serde_json::from_value(value).expect("a state")
}

#[test]
fn a_follow_waits_for_the_new_agent_then_moves_the_chat_and_clears_its_limit() {
    let mut s = state();
    assert_eq!(s.follow_limit_agent("s1", Some("other"), "new", CLAUDE, true), Follow::Stale, "the chat moved elsewhere first");
    assert_eq!(s.follow_limit_agent("s1", Some("old"), "new", CLAUDE, true), Follow::Waiting);
    s.agent_status.insert("new".into(), json!("connected"));
    assert_eq!(s.follow_limit_agent("s1", Some("old"), "new", CLAUDE, true), Follow::Followed);
    let session = &s.sessions["s1"];
    assert_eq!((session.agent_id.as_str(), session.status), ("new", SessionStatus::Active));
    assert_eq!(s.session_usage["s1"].rate_limit, None);
    let keyed = s.config_to_live_agent.values().any(|v| v.as_str() == Some("new"));
    assert!(keyed, "the new agent takes the Project's key");
    assert!(!s.config_to_live_agent.keys().any(|k| k.contains("\0chat\0")), "a chat following its Project gets no key of its own");
}

#[test]
fn a_chat_with_its_own_account_keeps_a_key_of_its_own() {
    let mut s = state();
    s.book.own_account_chats.insert("s1".into());
    s.agent_status.insert("new".into(), json!("connected"));
    assert_eq!(s.follow_limit_agent("s1", Some("old"), "new", CLAUDE, true), Follow::Followed);
    let chat_key = s.config_to_live_agent.iter().find(|(k, _)| k.contains("\0chat\0s1")).map(|(_, v)| v.clone());
    assert_eq!(chat_key, Some(Value::from("new")));
}

#[test]
fn a_closed_chat_is_not_reopened_by_a_waiting_follow() {
    let mut s = state();
    s.sessions.get_mut("s1").expect("chat").status = SessionStatus::Closed;
    s.agent_status.insert("new".into(), json!("connected"));
    assert_eq!(s.follow_limit_agent("s1", Some("old"), "new", CLAUDE, false), Follow::Stale);
    assert_eq!(s.sessions["s1"].status, SessionStatus::Closed);
}
