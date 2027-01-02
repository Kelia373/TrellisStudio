//! `isPersistedTwin` on the cases the vectors' plain prompts do not reach,
//! and a load whose session is dropped before its read answers.

use serde_json::{Value, json};

use super::older::is_persisted_twin;
use super::types::ChatMessage;
use super::{Effect, Env, Event, State, step};
use crate::Ids;

fn bubble(role: &str, blocks: Value, streaming: bool) -> ChatMessage {
    serde_json::from_value(json!({
        "id": "m", "role": role, "blocks": blocks, "streaming": streaming, "timestamp": 1
    }))
    .expect("a message")
}

fn said(role: &str, text: &str) -> ChatMessage {
    bubble(role, json!([{ "type": "text", "text": text }]), false)
}

#[test]
fn a_twin_has_the_same_role() {
    assert!(is_persisted_twin(
        &said("user", "hi"),
        &said("user", "hi"),
        false
    ));
    assert!(!is_persisted_twin(
        &said("agent", "hi"),
        &said("user", "hi"),
        false
    ));
}

#[test]
fn a_twin_compares_its_text_trimmed() {
    assert!(is_persisted_twin(
        &said("agent", "hi \n"),
        &said("agent", " hi"),
        false
    ));
}

#[test]
fn a_user_twin_carries_the_same_attachments() {
    let chip = |name: &str| json!([{ "type": "text", "text": "see" }, { "type": "resource_link", "name": name, "uri": "file:///a" }]);
    let persisted = bubble("user", chip("a.rs"), false);
    assert!(is_persisted_twin(
        &persisted,
        &bubble("user", chip("a.rs"), false),
        false
    ));
    assert!(!is_persisted_twin(
        &persisted,
        &bubble("user", chip("b.rs"), false),
        false
    ));
    assert!(!is_persisted_twin(&persisted, &said("user", "see"), false));
    // Other roles never carry chips: the text decides.
    assert!(is_persisted_twin(
        &bubble("agent", chip("a.rs"), false),
        &said("agent", "see"),
        false
    ));
}

#[test]
fn twins_without_text_compare_their_blocks() {
    let image = |mime: &str| json!([{ "type": "image", "mimeType": mime, "data": "x" }]);
    let persisted = bubble("agent", image("image/png"), false);
    assert!(is_persisted_twin(
        &persisted,
        &bubble("agent", image("image/png"), false),
        false
    ));
    assert!(!is_persisted_twin(
        &persisted,
        &bubble("agent", image("image/gif"), false),
        false
    ));
}

#[test]
fn a_streaming_bubble_folds_its_prefix_only_at_the_seam() {
    let persisted = said("agent", "partial answer");
    let live = bubble(
        "agent",
        json!([{ "type": "text", "text": "partial" }]),
        true,
    );
    assert!(is_persisted_twin(&persisted, &live, true));
    assert!(!is_persisted_twin(&persisted, &live, false));
    let settled = said("agent", "partial");
    assert!(!is_persisted_twin(&persisted, &settled, true));
}

struct Counter(u64);

impl Ids for Counter {
    fn next_id(&mut self) -> String {
        self.0 += 1;
        format!("id-{}", self.0)
    }
}

fn apply(state: &mut State, event: Event) -> Vec<Effect> {
    let mut ids = Counter(0);
    let mut env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
    host_persistence: true,
    transcript_budget: None,
    };
    step(state, event, &mut env)
}

#[test]
fn a_dropped_session_lets_its_next_load_read_again() {
    let mut state: State = serde_json::from_value(json!({
        "sessions": {}, "messages": { "s1": [] }, "toolCalls": {}, "plans": {}, "commands": {},
        "commandsSeq": {}, "sessionUsage": {}, "sessionIndex": [], "pendingPermissions": {},
        "pendingQuestions": {}, "pendingElicitations": {}, "pendingBrowserConsents": {},
        "agentStatus": {}, "turnEndNotices": {}, "promptQueues": {}, "suppressQueueFlush": {},
        "agentOptionsCache": {}, "configToLiveAgent": {}, "activeSessionId": null,
        "preparedSessions": {}, "agentSwitches": {}, "agents": {}, "pendingSignIn": {},
        "autoOpenBrowserUrl": {}, "launchingSessionIds": {}, "discoveredSessions": {},
        "book": { "seq": 0, "historyWatermarks": {} }
    }))
    .expect("a state");
    let reads = |effects: &[Effect]| {
        effects
            .iter()
            .filter(|effect| matches!(effect, Effect::ReadSessionPayload { .. }))
            .count()
    };
    let load = || Event::LoadOlderMessages("s1".into(), 2);
    assert_eq!(reads(&apply(&mut state, load())), 1);
    assert_eq!(reads(&apply(&mut state, load())), 0, "one load at a time");
    apply(&mut state, Event::DropSessionTranscript("s1".into()));
    assert_eq!(reads(&apply(&mut state, load())), 1);
}

#[test]
fn at_the_oldest_message_new_rows_do_not_read_again_until_a_new_head() {
    let row = |id: &str| json!({ "id": id, "role": "agent", "blocks": [{ "type": "text", "text": id }], "streaming": false, "timestamp": 1, "hostSeq": 1 });
    let mut state: State = serde_json::from_value(json!({
        "sessions": {}, "messages": { "s1": [row("a")] }, "toolCalls": {}, "plans": {}, "commands": {},
        "commandsSeq": {}, "sessionUsage": {}, "sessionIndex": [], "pendingPermissions": {},
        "pendingQuestions": {}, "pendingElicitations": {}, "pendingBrowserConsents": {},
        "agentStatus": {}, "turnEndNotices": {}, "promptQueues": {}, "suppressQueueFlush": {},
        "agentOptionsCache": {}, "configToLiveAgent": {}, "activeSessionId": null,
        "preparedSessions": {}, "agentSwitches": {}, "agents": {}, "pendingSignIn": {},
        "autoOpenBrowserUrl": {}, "launchingSessionIds": {}, "discoveredSessions": {},
        "book": { "seq": 0, "historyWatermarks": {} }
    }))
    .expect("a state");
    let read = |effects: &[Effect]| effects.iter().find(|effect| matches!(effect, Effect::ReadSessionPayload { .. })).cloned();
    let load = || Event::LoadOlderMessages("s1".into(), 2);
    let first = read(&apply(&mut state, load())).expect("the first scroll-up reads");
    // The payload holds nothing before the head: the chat is at its oldest message.
    let payload = json!({ "messages": [row("a")], "toolCalls": [], "metadata": {} });
    apply(&mut state, Event::SessionPayloadRead(first, Ok(Some(payload))));
    assert!(read(&apply(&mut state, load())).is_none(), "no second read at the same head");
    // A streamed row with the top still on screen fires the load again: still nothing.
    let streamed: ChatMessage = serde_json::from_value(row("b")).expect("a row");
    state.messages.get_mut("s1").expect("the chat").push(streamed);
    assert!(read(&apply(&mut state, load())).is_none());
    // A budget trim or a restored older page moves the head: it may have
    // older history again.
    let older: ChatMessage = serde_json::from_value(row("older")).expect("a row");
    state
        .messages
        .get_mut("s1")
        .expect("the chat")
        .insert(0, older);
    assert!(read(&apply(&mut state, load())).is_some(), "a new head reads again");
}

#[test]
fn a_head_the_payload_cannot_anchor_is_not_the_oldest() {
    let row = |id: &str| json!({ "id": id, "role": "agent", "blocks": [{ "type": "text", "text": id }], "streaming": false, "timestamp": 1, "hostSeq": 1 });
    let local = json!({ "id": "msg-local", "role": "agent", "blocks": [{ "type": "text", "text": "live" }], "streaming": false, "timestamp": 1 });
    let mut state: State = serde_json::from_value(json!({
        "sessions": {}, "messages": { "s1": [local] }, "toolCalls": {}, "plans": {}, "commands": {},
        "commandsSeq": {}, "sessionUsage": {}, "sessionIndex": [], "pendingPermissions": {},
        "pendingQuestions": {}, "pendingElicitations": {}, "pendingBrowserConsents": {},
        "agentStatus": {}, "turnEndNotices": {}, "promptQueues": {}, "suppressQueueFlush": {},
        "agentOptionsCache": {}, "configToLiveAgent": {}, "activeSessionId": null,
        "preparedSessions": {}, "agentSwitches": {}, "agents": {}, "pendingSignIn": {},
        "autoOpenBrowserUrl": {}, "launchingSessionIds": {}, "discoveredSessions": {},
        "book": { "seq": 0, "historyWatermarks": {} }
    }))
    .expect("a state");
    let read = |effects: &[Effect]| effects.iter().find(|effect| matches!(effect, Effect::ReadSessionPayload { .. })).cloned();
    let load = || Event::LoadOlderMessages("s1".into(), 2);
    let first = read(&apply(&mut state, load())).expect("the first scroll-up reads");
    // The live head is in neither the payload's ids nor its seqs: nothing anchors it.
    let payload = json!({ "messages": [row("x"), row("y")], "toolCalls": [], "metadata": {} });
    let fx = apply(&mut state, Event::SessionPayloadRead(first, Ok(Some(payload))));
    // A payload that does not reach the head is read again from the host; it has nothing newer.
    let reload = fx.iter().find(|effect| matches!(effect, Effect::ReloadSessionPayload { .. })).cloned().expect("a re-read");
    apply(&mut state, Event::SessionPayloadRead(reload, Ok(None)));
    assert!(!state.book.at_oldest.contains_key("s1"), "an unanchored head is not the oldest");
    assert!(read(&apply(&mut state, load())).is_some(), "the next scroll-up reads again");
}

/// V1.0.3 R4-2 P1-1: an older page backfills tool cards inside [newHead,
/// oldHead), upgrades restoredSummary placeholders, sorts by seq and counts
/// their bytes in the backfill allowance.
#[test]
fn load_older_backfills_and_upgrades_tool_cards_in_the_page_interval() {
    let row = |id: &str, seq: f64| json!({
        "id": id, "role": "user", "blocks": [{ "type": "text", "text": id }],
        "streaming": false, "timestamp": seq, "seq": seq, "hostSeq": seq
    });
    let live: Vec<ChatMessage> = vec![
        serde_json::from_value(row("m3", 3.0)).unwrap(),
        serde_json::from_value(row("m4", 4.0)).unwrap(),
    ];
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({
        "s1": { "id": "s1", "agentId": "agent-1", "status": "active", "title": null,
                "activeTurn": false, "openTurnId": null, "lastError": null, "createdAt": 1 }
    });
    value["messages"] = json!({ "s1": live });
    value["toolCalls"] = json!({ "s1": [
        { "toolCallId": "bot-old", "title": "mcp__troupe__bot_send", "status": "completed",
          "seq": 2, "rawInput": { "body": "old" }, "restoredSummary": true },
        { "toolCallId": "keep-new", "title": "read", "status": "completed", "seq": 4 }
    ] });
    let mut state: State = serde_json::from_value(value).expect("a state");
    let read = read_of_older(&apply(&mut state, Event::LoadOlderMessages("s1".into(), 3)))
        .expect("older read");
    let payload = json!({
        "metadata": { "id": "s1", "lastSeq": 4, "durableSeq": 4, "logEpoch": "epoch-1" },
        "messages": [row("m0", 0.0), row("m1", 1.0), row("m2", 2.0), row("m3", 3.0)],
        "toolCalls": [
            { "toolCallId": "bot-old", "title": "mcp__troupe__bot_send", "status": "completed",
              "seq": 2, "rawInput": { "body": "old full input" } },
            { "toolCallId": "future", "title": "read", "status": "completed", "seq": 4 },
            { "toolCallId": "new-card", "title": "mcp__troupe__bot_send", "status": "completed",
              "seq": 2, "rawInput": { "body": "added card" } },
            { "toolCallId": "before", "title": "read", "status": "completed", "seq": -1 }
        ]
    });
    let _ = apply(&mut state, Event::SessionPayloadRead(read, Ok(Some(payload))));
    let ids: Vec<String> = state.messages["s1"].iter().map(|m| m.id.clone()).collect();
    assert_eq!(ids, ["m0", "m1", "m2", "m3", "m4"], "page head retained, no duplicate");
    let calls = &state.tool_calls["s1"];
    let ids: Vec<&str> = calls.iter().filter_map(|c| c.get("toolCallId").and_then(Value::as_str)).collect();
    assert_eq!(
        ids,
        ["bot-old", "new-card", "keep-new"],
        "the upgraded placeholder and one added interval card, sorted by seq"
    );
    assert!(
        calls[0].get("restoredSummary") != Some(&Value::Bool(true)),
        "restoredSummary placeholder upgraded to the full tool card"
    );
    assert!(
        !ids.contains(&"future") && !ids.contains(&"before"),
        "cards outside [newHead, oldHead) are not backfilled"
    );
    let added = calls.iter().find(|c| c.get("toolCallId") == Some(&Value::String("new-card".into()))).unwrap();
    let allowance = state.book.backfill_protected_bytes.get("s1").copied().unwrap_or(0.0);
    let expected: f64 = state.messages["s1"]
        .iter()
        .take(3)
        .map(super::budget::message_bytes)
        .sum::<f64>()
        + super::budget::tool_call_bytes(added);
    assert!(
        (allowance - expected).abs() < 0.01,
        "tool card bytes counted in the backfill allowance ({allowance} vs {expected})"
    );
}

fn read_of_older(effects: &[Effect]) -> Option<Effect> {
    effects
        .iter()
        .find(|effect| matches!(effect, Effect::ReadSessionPayload { .. }))
        .cloned()
}
