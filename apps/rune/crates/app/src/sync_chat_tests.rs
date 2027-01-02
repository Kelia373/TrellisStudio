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
