use super::*;

#[test]
fn the_authenticated_history_mode_drives_host_persistence_for_the_acp_env() {
    let mut state = State::default();
    state.apply(Output::Authenticated(
        troupe_protocol::ws::AcpAuthenticateReply {
            history_mode: Some(troupe_protocol::ws::HistoryMode::LiveOnly),
            runtime_policy: None,
            protocol_version: None,
        },
    ));
    assert!(
        !state.host_persistence,
        "a live_only host must not enable durable-host trimming/eviction"
    );
    state.apply(Output::Authenticated(
        troupe_protocol::ws::AcpAuthenticateReply {
            history_mode: Some(troupe_protocol::ws::HistoryMode::Server),
            runtime_policy: None,
            protocol_version: None,
        },
    ));
    assert!(state.host_persistence);
}

#[test]
fn malformed_chat_does_not_hide_valid_neighbors() {
    let (chats, namespaces) = parse_chat_list(serde_json::json!([
        {"sessionId": "one", "lastActivityAt": 1, "stableAgentNamespace": "config:claude"},
        {"sessionId": "bad", "title": 42},
        {"sessionId": "two", "title": null, "lastActivityAt": 2}
    ])).unwrap();
    assert_eq!(chats.len(), 2);
    assert_eq!(chats[0].session_id, "one");
    assert_eq!(chats[1].session_id, "two");
    assert!(chats.iter().all(|chat| chat.title == "Untitled Chat"));
    assert_eq!(namespaces, vec![("one".to_owned(), "config:claude".to_owned())]);
}

#[test]
fn an_unknown_history_mode_fails_closed_for_host_persistence() {
    let mut state = State::default();
    assert!(!state.host_persistence, "default is fail-closed until authenticated");
    state.apply(Output::Authenticated(
        troupe_protocol::ws::AcpAuthenticateReply {
            history_mode: None,
            runtime_policy: None,
            protocol_version: None,
        },
    ));
    assert!(
        !state.host_persistence,
        "unknown history mode must not enable durable-host probes/trimming"
    );
}

#[test]
fn a_recovered_snapshot_delivers_its_events_to_the_chat() {
    let mut state = State::default();
    state.chat.acp.sessions.insert(
        "s1".into(),
        serde_json::from_value(serde_json::json!({
            "id": "s1", "agentId": "agent-1", "status": "active", "title": null,
            "activeTurn": false, "openTurnId": null
        }))
        .expect("a session"),
    );
    state.chat.loaded.insert("s1".into());
    state.apply(Output::Snapshot(troupe_protocol::ws::SessionSnapshotEvent {
        session_id: "s1".into(),
        watermark: 5,
        head_seq: 5,
        log_epoch: "e1".into(),
        durable_seq: 3,
        events: vec![troupe_protocol::ws::WsEvent {
            sid: Some("s1".into()),
            seq: 1,
            kind: troupe_protocol::ws::WsEventType::MessageChunk,
            payload: serde_json::json!({
                "agentId": "agent-1", "sessionId": "s1", "role": "agent",
                "content": { "type": "text", "text": "from snapshot" }
            }),
        }],
        pending_permissions: None,
        pending_questions: None,
        pending_elicitations: None,
        pending_mcp_installs: None,
    }));
    let messages = state.chat.acp.messages.get("s1").cloned().unwrap_or_default();
    assert!(
        messages.iter().any(|m| m.blocks.iter().any(|b| b.get("text") == Some(&serde_json::json!("from snapshot")))),
        "snapshot events must not be dropped: {messages:?}"
    );
}
