//! Item #258: a host index snapshot landing mid-launch must not add the durable
//! row beside the local `launch-*` placeholder that already represents it.

use serde_json::{Map, Value, json};

use super::types::Object;
use super::{Env, Event, State, step};
use crate::Ids;

struct NoIds;

impl Ids for NoIds {
    fn next_id(&mut self) -> String {
        unreachable!("these steps draw no ids")
    }
}

fn object(value: Value) -> Object {
    value.as_object().cloned().expect("an object")
}

fn apply(state: &mut State, entries: Vec<Value>) -> Vec<super::Effect> {
    let entries: Vec<Object> = entries.into_iter().map(object).collect();
    let mut ids = NoIds;
    let mut env = Env {
        now: 1_000.0,
        ids: &mut ids,
        server_history: true,
    host_persistence: true,
    transcript_budget: None,
    };
    step(state, Event::ApplySessionIndexSnapshot(entries), &mut env)
}

fn placeholder() -> Value {
    json!({
        "id": "launch-p1",
        "agentId": "",
        "title": "hello main chat",
        "cwd": "/bots/arch",
        "projectId": "",
        "createdAt": 1000,
        "lastActivityAt": 1000,
        "messageCount": 1,
        "status": "initializing",
        "discovered": false,
        "botSessionKind": "chat",
        "botSlug": "arch",
        "botHome": true,
    })
}

fn host_row(id: &str, extra: Value) -> Value {
    let mut row: Map<String, Value> = object(json!({
        "id": id,
        "agentId": "agent-1",
        "title": "Untitled Chat",
        "cwd": "/bots/arch",
        "projectId": "",
        "createdAt": 1000,
        "lastActivityAt": 1000,
        "messageCount": 0,
        "status": "active",
        "discovered": false,
        "botSessionKind": "chat",
        "botSlug": "arch",
        "botHome": true,
    }));
    if let Some(extra) = extra.as_object() {
        for (key, value) in extra {
            row.insert(key.clone(), value.clone());
        }
    }
    Value::Object(row)
}

fn state_with(placeholder: Value, launching: bool) -> State {
    let mut value = serde_json::to_value(State::default()).expect("a state");
    value["sessionIndex"] = json!([placeholder]);
    value["sessions"] = json!({
        "launch-p1": {
            "id": "launch-p1",
            "agentId": "",
            "status": "initializing",
            "title": null,
            "activeTurn": false,
            "openTurnId": null,
            "lastError": null,
        }
    });
    value["launchingSessionIds"] = if launching {
        json!({ "launch-p1": true })
    } else {
        json!({})
    };
    serde_json::from_value(value).expect("a state")
}

fn index_ids(state: &State) -> Vec<String> {
    state
        .session_index
        .iter()
        .filter_map(|entry| entry.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

#[test]
fn a_host_row_landing_mid_launch_stays_hidden_behind_its_placeholder() {
    let mut state = state_with(placeholder(), true);
    apply(&mut state, vec![host_row("sess-main", json!({}))]);
    assert_eq!(index_ids(&state), vec!["launch-p1".to_owned()]);
}

#[test]
fn an_unrelated_host_row_is_not_hidden_by_an_inflight_placeholder() {
    let mut state = state_with(placeholder(), true);
    apply(
        &mut state,
        vec![
            host_row("sess-main", json!({})),
            host_row(
                "sess-side",
                json!({ "botHome": null, "title": "Side chat" }),
            ),
        ],
    );
    let ids = index_ids(&state);
    assert!(ids.contains(&"launch-p1".to_owned()), "{ids:?}");
    assert!(ids.contains(&"sess-side".to_owned()), "{ids:?}");
    assert!(!ids.contains(&"sess-main".to_owned()), "{ids:?}");
}

#[test]
fn the_host_row_installs_once_the_launch_is_no_longer_in_flight() {
    let mut state = state_with(placeholder(), false);
    state.sessions.clear();
    apply(&mut state, vec![host_row("sess-main", json!({}))]);
    assert_eq!(index_ids(&state), vec!["sess-main".to_owned()]);
}
