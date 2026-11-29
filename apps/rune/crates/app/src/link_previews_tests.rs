use model::acp::types::Role;
use serde_json::json;

use super::*;

fn message(role: Role, text: &str, streaming: bool) -> ChatMessage {
    serde_json::from_value(json!({
        "id": format!("m-{text}"),
        "role": match role { Role::User => "user", Role::Agent => "agent", Role::Thought => "thought" },
        "blocks": [{ "type": "text", "text": text }],
        "streaming": streaming,
        "timestamp": 1.0,
    }))
    .expect("message")
}

#[test]
fn scan_finds_user_bare_links_and_settled_agent_bare_links_only() {
    let mut state = model::acp::State::default();
    state.messages.insert(
        "chat-1".into(),
        vec![
            message(Role::User, "see https://user.dev/a.", false),
            message(
                Role::User,
                &format!(
                    "{} plain",
                    ui::composer::Pill::File {
                        display: "https://inside-pill.dev/file".into(),
                        abs_path: "/tmp/file".into(),
                    }
                    .token()
                ),
                false,
            ),
            message(
                Role::Agent,
                "reply https://agent.dev/x and [mine](https://explicit.dev/)",
                false,
            ),
            message(Role::Agent, "streaming https://skip.dev/", true),
            message(Role::Thought, "https://thought.dev/", false),
        ],
    );
    let urls = scan_urls(&state);
    assert!(urls.contains("https://user.dev/a"));
    assert!(urls.contains("https://agent.dev/x"));
    assert!(!urls.contains("https://explicit.dev/"));
    assert!(!urls.contains("https://skip.dev/"));
    assert!(!urls.contains("https://thought.dev/"));
    assert!(!urls.contains("https://inside-pill.dev/file"));
}

#[test]
fn malformed_and_null_replies_settle_as_misses_without_panicking() {
    let mut state = State::default();
    let url = "https://example.com/".to_owned();
    state.chat.previews.borrow_mut().begin(&url);
    state.link_preview_fetched(url.clone(), Ok(json!({ "title": 3 })));
    assert_eq!(
        state.chat.previews.borrow().peek(&url),
        link_previews::Peek::Miss
    );
    state.link_preview_fetched(url.clone(), Ok(Value::Null));
    assert_eq!(
        state.chat.previews.borrow().peek(&url),
        link_previews::Peek::Miss
    );
}
