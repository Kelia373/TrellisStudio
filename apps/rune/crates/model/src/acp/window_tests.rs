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
        "metadata": { "id": "s1", "lastSeq": last_seq, "durableSeq": last_seq, "logEpoch": "epoch-1" },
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
        "metadata": { "id": "s1", "lastSeq": 101, "durableSeq": 101, "logEpoch": "epoch-1" },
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
fn budget_page_head_only_keeps_its_completed_bot_tool_card() {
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
    value["messages"] = json!({ "s1": [
        { "id": "u1", "role": "user", "blocks": [{ "type": "text", "text": format!("bot {}", "p".repeat(800)) }], "streaming": false, "timestamp": 1, "seq": 1 }
    ]});
    value["toolCalls"] = json!({ "s1": [
        { "toolCallId": "bot-send", "title": "mcp__troupe__bot_send", "status": "completed", "seq": 2, "rawInput": { "to_bot_slug": "dev", "body": "done" } }
    ]});
    value["activeSessionId"] = json!("s1");
    let mut state: State = serde_json::from_value(value).expect("a state");
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(120.0));
    let probe = trim_effect(&fx).expect("probe for tool candidates");
    let host = json!({
        "metadata": { "id": "s1", "lastSeq": 2, "durableSeq": 2, "logEpoch": "epoch-1" },
        "messages": [
            { "id": "u1", "role": "user", "blocks": [{ "type": "text", "text": format!("bot {}", "p".repeat(800)) }], "streaming": false, "timestamp": 1, "seq": 1 }
        ],
        "toolCalls": [
            { "toolCallId": "bot-send", "title": "mcp__troupe__bot_send", "status": "completed", "seq": 2, "rawInput": { "to_bot_slug": "dev", "body": "done" } }
        ]
    });
    finish_probe(&mut state, probe, host, Some(120.0));
    let calls: Vec<&str> = state.tool_calls["s1"]
        .iter()
        .filter_map(|call| call.get("toolCallId").and_then(Value::as_str))
        .collect();
    assert_eq!(calls, vec!["bot-send"], "page-head-only chat keeps its card");
    assert!(
        state.tool_calls["s1"][0].get("restoredSummary").is_none(),
        "the card was not replaced by a summary"
    );
}

#[test]
fn budget_trims_a_tool_card_only_inside_the_backfill_page_interval() {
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
    let head = json!({
        "id": "head",
        "role": "agent",
        "blocks": [{ "type": "text", "text": "current head" }],
        "streaming": false,
        "timestamp": 2,
        "seq": 1000
    });
    value["messages"] = json!({ "s1": [head.clone()] });
    value["toolCalls"] = json!({ "s1": [
        { "toolCallId": "old-in-page", "kind": "read", "status": "completed", "seq": 500, "rawInput": { "blob": "x".repeat(600) } },
        { "toolCallId": "after-head", "kind": "read", "status": "completed", "seq": 1200, "rawInput": { "blob": "y".repeat(600) } }
    ]});
    value["activeSessionId"] = json!("s1");
    let mut state: State = serde_json::from_value(value).expect("a state");
    let payload = json!({
        "metadata": { "id": "s1", "lastSeq": 1200, "durableSeq": 1200, "logEpoch": "epoch-1" },
        "messages": [
            { "id": "older", "role": "user", "blocks": [{ "type": "text", "text": "older page row" }], "streaming": false, "timestamp": 1, "seq": 0 },
            head
        ],
        "toolCalls": [
            { "toolCallId": "old-in-page", "kind": "read", "status": "completed", "seq": 500 },
            { "toolCallId": "after-head", "kind": "read", "status": "completed", "seq": 1200 }
        ]
    });
    state
        .book
        .cached_payloads
        .insert("s1".into(), super::budget::cached_payload_from(&payload));
    let history: super::transcript::HistoryPayload =
        serde_json::from_value(payload.clone()).expect("payload");
    state.note_history_watermark("s1", &history);
    let _ = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(400.0));
    let calls: Vec<&str> = state.tool_calls["s1"]
        .iter()
        .filter_map(|call| call.get("toolCallId").and_then(Value::as_str))
        .collect();
    assert!(
        !calls.contains(&"old-in-page"),
        "a card inside the backfillable older page is trimmed"
    );
    assert!(
        calls.contains(&"after-head"),
        "a card newer than the head is outside the backfill interval and kept"
    );
}

#[test]
fn budget_backfill_allowance_protects_restored_page_until_clear() {
    let payload_messages = || -> Vec<Value> {
        (0..6)
            .map(|index| json!({
                "id": format!("m{index}"),
                "role": if index % 2 == 0 { "user" } else { "agent" },
                "blocks": [{ "type": "text", "text": format!("{}{index}", "x".repeat(120)) }],
                "streaming": false,
                "timestamp": index + 1,
                "seq": index + 1
            }))
            .collect()
    };
    let mut state = big_chat(6, 120, false);
    let payload = json!({
        "metadata": { "id": "s1", "lastSeq": 6, "durableSeq": 6, "logEpoch": "epoch-1" },
        "messages": payload_messages(),
        "toolCalls": []
    });
    state
        .book
        .cached_payloads
        .insert("s1".into(), super::budget::cached_payload_from(&payload));
    let history: super::transcript::HistoryPayload =
        serde_json::from_value(payload.clone()).expect("payload");
    state.note_history_watermark("s1", &history);
    let mut ids = Counter(0);
    let env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
        host_persistence: true,
        transcript_budget: Some(300.0),
    };
    // The whole transcript is inside the scroll-back allowance: no trim.
    let total: f64 = state.messages["s1"]
        .iter()
        .map(super::budget::message_bytes)
        .sum();
    state
        .book
        .backfill_protected_bytes
        .insert("s1".into(), total);
    let mut fx = Vec::new();
    state.enforce_transcript_budget(&env, &mut fx);
    assert_eq!(
        state.messages["s1"].len(),
        6,
        "protected restored page is not re-trimmed while scrolled up"
    );
    // Returning to the live edge releases the allowance and enforcement runs.
    let _ = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(300.0));
    assert!(
        state.messages["s1"].len() < 6,
        "clearSessionBackfill re-applies the byte budget"
    );
}

#[test]
fn whole_session_eviction_succeeds_and_hydrates_the_transcript_back() {
    let big = |index: usize| json!({
        "id": format!("m{index}"),
        "role": if index % 2 == 0 { "user" } else { "agent" },
        "blocks": [{ "type": "text", "text": format!("{}{index}", "x".repeat(120)) }],
        "streaming": false,
        "timestamp": index + 1,
        "seq": index + 1
    });
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({
        "s1": { "id": "s1", "agentId": "agent-1", "status": "active", "title": null, "activeTurn": false, "openTurnId": null, "lastError": null, "createdAt": 1 },
        "s2": { "id": "s2", "agentId": "agent-1", "status": "closed", "title": null, "activeTurn": false, "openTurnId": null, "lastError": null, "createdAt": 2 }
    });
    value["messages"] = json!({
        "s1": [{ "id": "s1-u", "role": "user", "blocks": [{ "type": "text", "text": "stay" }], "streaming": false, "timestamp": 1, "seq": 1 }],
        "s2": (0..6).map(big).collect::<Vec<_>>()
    });
    value["activeSessionId"] = json!("s1");
    let mut state: State = serde_json::from_value(value).expect("a state");
    let payload = json!({
        "metadata": { "id": "s2", "lastSeq": 12, "durableSeq": 12, "logEpoch": "epoch-1" },
        "messages": (0..6).map(big).collect::<Vec<_>>(),
        "toolCalls": []
    });
    state
        .book
        .cached_payloads
        .insert("s2".into(), super::budget::cached_payload_from(&payload));
    let history: super::transcript::HistoryPayload =
        serde_json::from_value(payload.clone()).expect("payload");
    state.note_history_watermark("s2", &history);
    let mut ids = Counter(0);
    let mut env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
        host_persistence: true,
        transcript_budget: Some(1400.0),
    };
    let mut fx = Vec::new();
    state.enforce_transcript_budget(&env, &mut fx);
    assert!(
        !state.messages.contains_key("s2"),
        "the cold host-confirmed session is evicted whole"
    );
    assert_eq!(
        state.sessions["s2"].rest.get("transcriptReleased"),
        Some(&json!(true))
    );
    // The reader switched to the evicted chat before it hydrates, and the cold
    // chat no longer holds the budget alone.
    state.messages.remove("s1");
    state.active_session_id = Some("s2".into());
    env.transcript_budget = Some(1400.0);
    let fx = step(&mut state, Event::HydrateColdSession("s2".into()), &mut env);
    let read = fx
        .iter()
        .find(|effect| matches!(effect, Effect::ReadSessionPayload { .. }))
        .cloned()
        .expect("hydrate reads the host payload");
    let fx = step(&mut state, Event::SessionPayloadRead(read, Ok(Some(payload))), &mut env);
    assert!(fx.is_empty(), "hydration installs without extra effects: {fx:?}");
    assert_eq!(
        state.messages["s2"]
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["m0", "m1", "m2", "m3", "m4", "m5"]
    );
    assert!(
        !state.sessions["s2"].rest.contains_key("transcriptReleased"),
        "hydration clears the released marker"
    );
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
            "metadata": { "id": session_id, "lastSeq": 30, "durableSeq": 30, "logEpoch": "epoch-1" },
            "messages": messages,
            "toolCalls": []
        });
        finish_probe(&mut state, probe, payload, Some(6000.0));
    }
    let fx = apply_with(&mut state, json!({ "clearSessionBackfill": "s1" }), true, Some(6000.0));
    assert!(trim_effect(&fx).is_none(), "no second probe while over-budget suffix is protected");
}

/// V1.0.3 R4-2 P1-5: a late cold-hydration reply from an invalidated
/// generation is discarded; failures clear the in-flight marker so the next
/// visible pass retries.
#[test]
fn cold_hydration_discards_stale_generation_and_retries_after_failure() {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({
        "s2": {
            "id": "s2", "agentId": "agent-1", "status": "closed", "title": null,
            "activeTurn": false, "openTurnId": null, "lastError": null, "createdAt": 2,
            "transcriptReleased": true
        }
    });
    value["messages"] = json!({});
    value["activeSessionId"] = json!("s2");
    let mut state: State = serde_json::from_value(value).expect("a state");
    let mut ids = Counter(0);
    let mut env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
        host_persistence: true,
        transcript_budget: None,
    };
    let fx = step(&mut state, Event::HydrateColdSession("s2".into()), &mut env);
    let read = fx
        .iter()
        .find(|effect| matches!(effect, Effect::ReadSessionPayload { .. }))
        .cloned()
        .expect("first hydrate read");
    // A duplicate request while one is in flight is refused.
    let dup = step(&mut state, Event::HydrateColdSession("s2".into()), &mut env);
    assert!(
        !dup.iter().any(|effect| matches!(effect, Effect::ReadSessionPayload { .. })),
        "one cold hydrate read per session"
    );
    // The session incarnation changes (close/reopen); the old read lands late.
    state.invalidate_session_reopen("s2");
    let stale = json!({
        "metadata": { "id": "s2", "lastSeq": 1, "durableSeq": 1, "logEpoch": "epoch-old" },
        "messages": [{ "id": "old-1", "role": "user", "blocks": [{ "type": "text", "text": "stale" }], "streaming": false, "timestamp": 1, "seq": 1 }],
        "toolCalls": []
    });
    let _ = step(&mut state, Event::SessionPayloadRead(read, Ok(Some(stale))), &mut env);
    assert!(
        !state.messages.contains_key("s2"),
        "a stale-generation hydrate reply must not resurrect the transcript"
    );
    assert_eq!(
        state.sessions["s2"].rest.get("transcriptReleased"),
        Some(&json!(true))
    );

    // Failure clears the in-flight marker and keeps the retry marker; the next
    // visible pass reads again.
    let fx = step(&mut state, Event::HydrateColdSession("s2".into()), &mut env);
    let read = fx
        .iter()
        .find(|effect| matches!(effect, Effect::ReadSessionPayload { .. }))
        .cloned()
        .expect("retry read after stale generation");
    let fx = step(&mut state, Event::SessionPayloadRead(read, Err("disk gone".into())), &mut env);
    assert!(fx.iter().any(|effect| matches!(effect, Effect::Log { .. })));
    assert_eq!(
        state.sessions["s2"].rest.get("transcriptReleased"),
        Some(&json!(true))
    );
    let fx = step(&mut state, Event::HydrateColdSession("s2".into()), &mut env);
    assert!(
        fx.iter().any(|effect| matches!(effect, Effect::ReadSessionPayload { .. })),
        "failure allows the next visible pass to retry"
    );
}

/// V1.0.3 R4-2 P1-5: the currently visible session is protected from whole
/// session eviction even under budget pressure.
#[test]
fn budget_never_evicts_the_currently_viewed_session() {
    let big = |index: usize| json!({
        "id": format!("m{index}"),
        "role": if index % 2 == 0 { "user" } else { "agent" },
        "blocks": [{ "type": "text", "text": format!("{}{index}", "x".repeat(120)) }],
        "streaming": false,
        "timestamp": index + 1,
        "seq": index + 1
    });
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessions"] = json!({
        "s1": { "id": "s1", "agentId": "agent-1", "status": "active", "title": null, "activeTurn": false, "openTurnId": null, "lastError": null, "createdAt": 1 },
        "s2": { "id": "s2", "agentId": "agent-1", "status": "closed", "title": null, "activeTurn": false, "openTurnId": null, "lastError": null, "createdAt": 2 }
    });
    value["messages"] = json!({
        "s1": (0..6).map(big).collect::<Vec<_>>(),
        "s2": (0..6).map(big).collect::<Vec<_>>()
    });
    // s2 is the chat the reader is looking at (older recency must not evict it).
    value["activeSessionId"] = json!("s2");
    let mut state: State = serde_json::from_value(value).expect("a state");
    for (id, seq) in [("s1", 6), ("s2", 6)] {
        let payload = json!({
            "metadata": { "id": id, "lastSeq": seq, "durableSeq": seq, "logEpoch": "epoch-1" },
            "messages": (0..6).map(big).collect::<Vec<_>>(),
            "toolCalls": []
        });
        let history: super::transcript::HistoryPayload =
            serde_json::from_value(payload).expect("payload");
        state.note_history_watermark(id, &history);
    }
    let mut ids = Counter(0);
    let env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: false,
        host_persistence: true,
        transcript_budget: Some(900.0),
    };
    let mut fx = Vec::new();
    state.enforce_transcript_budget(&env, &mut fx);
    assert!(
        state.messages.contains_key("s2"),
        "viewed session stays in memory"
    );
    assert_ne!(
        state.sessions["s2"].rest.get("transcriptReleased"),
        Some(&json!(true)),
        "viewed session is never marked cold-released"
    );
    assert!(
        !state.messages.contains_key("s1"),
        "the cold background session is evicted instead"
    );
}
