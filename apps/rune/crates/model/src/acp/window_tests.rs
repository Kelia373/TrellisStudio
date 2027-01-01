//! Transcript retention cases the vectors leave out because each would
//! snapshot a large transcript at every step. Live chat history is bounded by
//! the renderer's global byte budget (Item #270), not by fixed counts: a
//! transcript past the old 300-message bound and a tool-call list past the old
//! 500-call bound stay intact without a durability probe.

use serde_json::{Value, json};

use super::types::Object;
use super::window::{CHAT_PAYLOAD_CACHE_BYTE_BUDGET, CHAT_TRANSCRIPT_BYTE_BUDGET};
use super::{Effect, Env, Event, State, step};
use crate::Ids;

struct Counter(u32);

impl Ids for Counter {
    fn next_id(&mut self) -> String {
        self.0 += 1;
        format!("id-{}", self.0)
    }
}

/// An active chat holding `messages` finished user messages.
fn chat(messages: usize) -> State {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({ "s1": {
        "id": "s1",
        "agentId": "agent-1",
        "status": "active",
        "title": null,
        "activeTurn": true,
        "openTurnId": "turn:t1",
        "lastError": null,
    }});
    let list: Vec<Value> = (0..messages)
        .map(|index| {
            json!({ "id": format!("m{index}"), "role": "user", "blocks": [], "streaming": false, "timestamp": 1 })
        })
        .collect();
    value["messages"] = json!({ "s1": list });
    serde_json::from_value(value).expect("a state")
}

fn apply(state: &mut State, event: Value) -> Vec<Effect> {
    let mut ids = Counter(0);
    let mut env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
    };
    let event: Event = serde_json::from_value(event).expect("an event");
    step(state, event, &mut env)
}

fn probes(effects: &[Effect]) -> usize {
    effects
        .iter()
        .filter(|effect| matches!(effect, Effect::ReadSessionPayload { .. }))
        .count()
}

fn call(id: &str, status: &str) -> Object {
    json!({ "toolCallId": id, "status": status })
        .as_object()
        .cloned()
        .expect("an object")
}

#[test]
fn a_transcript_past_the_old_message_bound_neither_trims_nor_probes() {
    let mut state = chat(301);
    let fx = apply(
        &mut state,
        json!({ "_onMessageChunk": [{ "sessionId": "s1", "role": "agent", "content": { "type": "text", "text": "a" } }] }),
    );
    assert_eq!(state.messages["s1"].len(), 302);
    assert_eq!(probes(&fx), 0, "no count-based durability probe");
    let fx = apply(&mut state, json!({ "clearSessionBackfill": "s1" }));
    assert_eq!(probes(&fx), 0, "nor when the reader returns to the edge");
    assert_eq!(state.messages["s1"].len(), 302);
}

#[test]
fn retention_budgets_are_64_and_32_mib() {
    assert_eq!(CHAT_TRANSCRIPT_BYTE_BUDGET, 64 * 1024 * 1024);
    assert_eq!(CHAT_PAYLOAD_CACHE_BYTE_BUDGET, 32 * 1024 * 1024);
}

#[test]
fn live_only_host_never_evicts_or_probes_under_budget_pressure() {
    let mut state = chat(2);
    state.book.host_persistence = Some(false);
    state.book.transcript_budget = Some(10);
    state.messages.get_mut("s1").expect("messages")[0].blocks =
        vec![json!({ "type": "text", "text": "x".repeat(200) })];
    let fx = apply(&mut state, json!({ "clearSessionBackfill": "s1" }));
    assert_eq!(state.messages["s1"].len(), 2);
    assert_eq!(probes(&fx), 0, "no durability probe without host persistence");
    assert!(state.sessions["s1"]
        .rest
        .get("transcriptReleased")
        .is_none());
}

#[test]
fn tool_calls_past_the_old_bound_all_stay_live() {
    let mut state = chat(1);
    let calls: Vec<Object> = (0..600)
        .map(|index| call(&format!("c{index}"), "completed"))
        .collect();
    state
        .tool_calls
        .insert("s1".into(), calls);
    state.book.history_watermarks.insert("s1".into(), 40.0);
    let fx = apply(
        &mut state,
        json!({ "_onToolCall": [
            { "agentId": "agent-1", "sessionId": "s1",
              "toolCall": { "toolCallId": "c600", "status": "completed" } }
        ] }),
    );
    assert_eq!(probes(&fx), 0);
    assert_eq!(state.tool_calls["s1"].len(), 601);
}
