//! Transcript retention cases the vectors leave out because each would
//! snapshot a large transcript at every step. Live chat history is bounded by
//! the renderer's global byte budget (Item #270), not by fixed counts: a
//! transcript past the old 300-message bound and a tool-call list past the old
//! 500-call bound stay intact without a durability probe.

use serde_json::{Value, json};

use super::types::Object;
use super::window::PayloadRead;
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
    host_persistence: true,
    transcript_budget: None,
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


fn apply_with(
    state: &mut State,
    event: Value,
    host_persistence: bool,
    transcript_budget: Option<f64>,
) -> Vec<Effect> {
    let mut ids = Counter(0);
    let mut env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
        host_persistence,
        transcript_budget,
    };
    let event: Event = serde_json::from_value(event).expect("an event");
    step(state, event, &mut env)
}

fn big_chat(messages: usize, chars: usize, streaming: bool) -> State {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({ "s1": {
        "id": "s1",
        "agentId": "agent-1",
        "status": "active",
        "title": null,
        "activeTurn": false,
        "openTurnId": null,
        "lastError": null,
        "createdAt": 1
    }});
    let list: Vec<Value> = (0..messages)
        .map(|index| {
            json!({
                "id": format!("m{index}"),
                "role": if index % 2 == 0 { "user" } else { "agent" },
                "blocks": [{ "type": "text", "text": format!("{}{index}", "x".repeat(chars)) }],
                "streaming": streaming,
                "timestamp": index + 1,
                "seq": index + 1
            })
        })
        .collect();
    value["messages"] = json!({ "s1": list });
    value["activeSessionId"] = json!("s1");
    serde_json::from_value(value).expect("a state")
}

fn payload_for(state: &State, tool_calls: Vec<Value>) -> Value {
    let messages = state.messages["s1"].clone();
    let last_seq = messages.iter().filter_map(|m| m.seq).fold(0.0, f64::max);
    json!({
        "metadata": { "id": "s1", "lastSeq": last_seq },
        "messages": messages,
        "toolCalls": tool_calls
    })
}

fn trim_effect(effects: &[Effect]) -> Option<Effect> {
    effects.iter().find(|effect| matches!(
        effect,
        Effect::ReadSessionPayload { read: PayloadRead::Trim, .. }
    )).cloned()
}

fn finish_probe(
    state: &mut State,
    effect: Effect,
    payload: Value,
    transcript_budget: Option<f64>,
) -> Vec<Effect> {
    let mut ids = Counter(0);
    let mut env = Env {
        now: 2_000.0,
        ids: &mut ids,
        server_history: false,
        host_persistence: true,
        transcript_budget,
    };
    step(
        state,
        Event::SessionPayloadRead(effect, Ok(Some(payload))),
        &mut env,
    )
}

#[test]
fn budget_probe_answers_trim_confirmed_prefix_and_do_not_reprobe_same_content() {
    let mut state = big_chat(6, 120, false);
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(700.0));
    let probe = trim_effect(&fx).expect("a budget probe effect");
    assert_eq!(state.messages["s1"].len(), 6, "no trim before payload confirms");
    let payload = payload_for(&state, Vec::new());
    let fx = finish_probe(&mut state, probe, payload, Some(700.0));
    assert!(state.messages["s1"].len() < 6, "confirmed prefix trimmed");
    assert!(fx.iter().any(|effect| matches!(
        effect,
        Effect::Log { source, .. } if source == "acp.transcriptBudget"
    )));
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(700.0));
    assert!(trim_effect(&fx).is_none(), "same content version is not re-probed");
}

#[test]
fn budget_live_only_never_probes_or_trims() {
    let mut state = big_chat(6, 120, false);
    let before = state.messages["s1"].clone();
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), false, Some(300.0));
    assert!(fx.is_empty(), "live_only has no durable host payload to probe");
    assert_eq!(state.messages["s1"], before);
}

#[test]
fn budget_active_turn_keeps_its_completed_ordinary_read_card() {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({ "s1": {
        "id": "s1",
        "agentId": "agent-1",
        "status": "active",
        "title": null,
        "activeTurn": true,
        "openTurnId": "turn:1",
        "lastError": null,
        "createdAt": 1
    }});
    value["messages"] = json!({ "s1": [
        { "id": "old1", "role": "user", "blocks": [{ "type": "text", "text": "o".repeat(1200) }], "streaming": false, "timestamp": 1, "seq": 1 },
        { "id": "old2", "role": "agent", "blocks": [{ "type": "text", "text": "o".repeat(1200) }], "streaming": false, "timestamp": 2, "seq": 2 },
        { "id": "prompt", "role": "user", "blocks": [{ "type": "text", "text": "prompt" }], "streaming": false, "timestamp": 100, "seq": 100 },
        { "id": "reply", "role": "agent", "blocks": [{ "type": "text", "text": "reply" }], "streaming": false, "timestamp": 101, "seq": 101 }
    ]});
    value["toolCalls"] = json!({ "s1": [
        { "toolCallId": "old-read", "kind": "read", "status": "completed", "seq": 2, "rawInput": { "blob": "o".repeat(300) } },
        { "toolCallId": "active-read", "kind": "read", "status": "completed", "seq": 102, "rawInput": { "blob": "a".repeat(300) } }
    ]});
    value["activeSessionId"] = json!("s1");
    let mut state: State = serde_json::from_value(value).expect("a state");
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(500.0));
    let probe = trim_effect(&fx).expect("probe for trimmable prefix");
    let host = json!({
        "metadata": { "id": "s1", "lastSeq": 101 },
        "messages": [
            { "id": "old1", "role": "user", "blocks": [{ "type": "text", "text": "o".repeat(1200) }], "streaming": false, "timestamp": 1, "seq": 1 },
            { "id": "old2", "role": "agent", "blocks": [{ "type": "text", "text": "o".repeat(1200) }], "streaming": false, "timestamp": 2, "seq": 2 },
            { "id": "prompt", "role": "user", "blocks": [{ "type": "text", "text": "prompt" }], "streaming": false, "timestamp": 100, "seq": 100 },
            { "id": "reply", "role": "agent", "blocks": [{ "type": "text", "text": "reply" }], "streaming": false, "timestamp": 101, "seq": 101 }
        ],
        "toolCalls": [
            { "toolCallId": "old-read", "kind": "read", "status": "completed", "seq": 2 }
        ]
    });
    finish_probe(&mut state, probe, host, Some(500.0));
    let ids: Vec<&str> = state.messages["s1"].iter().map(|m| m.id.as_str()).collect();
    assert!(!ids.contains(&"old1"), "confirmed old prefix trimmed");
    assert!(ids.contains(&"prompt") && ids.contains(&"reply"));
    let calls: Vec<&str> = state.tool_calls["s1"]
        .iter()
        .filter_map(|c| c.get("toolCallId").and_then(Value::as_str))
        .collect();
    assert!(calls.contains(&"active-read"), "active completed read card kept");
    assert!(!calls.contains(&"old-read"), "recoverable old card trimmed");
}

#[test]
fn budget_staggered_active_turns_probe_host_once_each() {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    let session = |id: &str| json!({
        "id": id,
        "agentId": "agent-1",
        "status": "active",
        "title": null,
        "activeTurn": true,
        "openTurnId": "seed-turn",
        "lastError": null,
        "createdAt": 1
    });
    value["sessions"] = json!({ "s1": session("s1"), "s2": session("s2") });
    let history = || -> Vec<Value> {
        (0..10).map(|index| json!({
            "id": format!("m{index}"),
            "role": if index % 2 == 0 { "user" } else { "agent" },
            "blocks": [{ "type": "text", "text": format!("{}{index}", "x".repeat(80)) }],
            "streaming": false,
            "timestamp": index + 1,
            "seq": index + 1
        })).collect()
    };
    value["messages"] = json!({ "s1": history(), "s2": history() });
    let mut state: State = serde_json::from_value(value).expect("a state");
    let fx = apply_with(
        &mut state,
        json!({ "_onMessageChunk": [{
            "agentId": "agent-1",
            "sessionId": "s1",
            "role": "agent",
            "content": { "type": "text", "text": "Z".repeat(3200) },
            "messageId": "tail"
        }] }),
        true,
        Some(6000.0),
    );
    let probes: Vec<Effect> = fx.iter().filter(|effect| matches!(
        effect,
        Effect::ReadSessionPayload { read: PayloadRead::Trim, .. }
    )).cloned().collect();
    assert_eq!(probes.len(), 2, "one probe per over-budget active turn");
    for probe in probes {
        let session_id = match &probe {
            Effect::ReadSessionPayload { session_id, .. } => session_id.clone(),
            _ => unreachable!(),
        };
        let messages: Vec<Value> = state.messages[&session_id].iter().take(10).cloned().map(|m| serde_json::to_value(m).unwrap()).collect();
        let payload = json!({
            "metadata": { "id": session_id, "lastSeq": 30 },
            "messages": messages,
            "toolCalls": []
        });
        finish_probe(&mut state, probe, payload, Some(6000.0));
    }
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(6000.0));
    assert!(trim_effect(&fx).is_none(), "no second probe while over-budget suffix is protected");
}
