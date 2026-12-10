use serde_json::json;

use super::{Event, State, Status, step};

#[test]
fn the_chat_column_defaults_clamps_and_commits() {
    let record = super::sanitize(&json!({}));
    assert_eq!(record.chat_column_width, 768.0);
    assert_eq!(
        super::sanitize(&json!({ "chatColumnWidth": 2000 })).chat_column_width,
        1200.0
    );
    assert_eq!(
        super::sanitize(&json!({ "chatColumnWidth": 10 })).chat_column_width,
        400.0
    );
    assert_eq!(
        super::sanitize(&json!({ "chatColumnWidth": "wide" })).chat_column_width,
        768.0
    );

    let mut state = State { status: Status::Ready, ..State::default() };
    let effects = step(&mut state, Event::SetChatColumnWidth(json!(900.5)));
    assert_eq!(state.record.chat_column_width, 901.0);
    assert!(!effects.is_empty());
}
