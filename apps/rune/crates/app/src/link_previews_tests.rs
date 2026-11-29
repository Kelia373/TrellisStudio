use model::acp::types::Role;
use model::link_previews::LinkPreviews;
use serde_json::json;

use super::*;

fn message_with_id(id: &str, role: Role, text: &str, streaming: bool) -> ChatMessage {
    serde_json::from_value(json!({
        "id": id,
        "role": match role { Role::User => "user", Role::Agent => "agent", Role::Thought => "thought" },
        "blocks": [{ "type": "text", "text": text }],
        "streaming": streaming,
        "timestamp": 1.0,
    }))
    .expect("message")
}

fn message(role: Role, text: &str, streaming: bool) -> ChatMessage {
    message_with_id("m", role, text, streaming)
}

#[test]
fn scan_finds_user_bare_links_and_settled_agent_bare_links_only() {
    let mut scan = LinkScan::default();
    let messages = [
        message_with_id("user", Role::User, "see https://user.dev/a.", false),
        message_with_id(
            "pill",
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
        message_with_id(
            "agent",
            Role::Agent,
            "reply https://agent.dev/x and [mine](https://explicit.dev/)",
            false,
        ),
        message_with_id("streaming", Role::Agent, "streaming https://skip.dev/", true),
        message_with_id("thought", Role::Thought, "https://thought.dev/", false),
    ];
    for message in &messages {
        scan.scan_message("chat-1", message);
    }
    let urls = scan.take_rendered();
    assert!(urls.contains("https://user.dev/a"));
    assert!(urls.contains("https://agent.dev/x"));
    assert!(!urls.contains("https://explicit.dev/"));
    assert!(!urls.contains("https://skip.dev/"));
    assert!(!urls.contains("https://thought.dev/"));
    assert!(!urls.contains("https://inside-pill.dev/file"));
}

#[test]
fn scanning_the_same_message_version_twice_does_not_parse_it_again() {
    let mut scan = LinkScan::default();
    let user = message(Role::User, "see https://user.dev/a.", false);
    scan.scan_message("chat-1", &user);
    scan.scan_message("chat-1", &user);
    assert_eq!(scan.parsed(), 1);

    let mut agent = message(Role::Agent, "reply https://agent.dev/x", true);
    scan.scan_message("chat-1", &agent);
    scan.scan_message("chat-1", &agent);
    assert_eq!(scan.parsed(), 1, "a streaming reply has nothing to resolve yet");

    agent.streaming = false;
    scan.scan_message("chat-1", &agent);
    scan.scan_message("chat-1", &agent);
    assert_eq!(scan.parsed(), 2, "settling the same content parses it once");
    assert!(scan.take_rendered().contains("https://agent.dev/x"));
}

#[test]
fn staying_rendered_does_not_reenter_but_leaving_and_returning_does() {
    let mut scan = LinkScan::default();
    let user = message_with_id("links", Role::User, "see https://user.dev/a.", false);
    scan.scan_message("chat-1", &user);
    assert_eq!(scan.take_rendered().len(), 1);

    scan.scan_message("chat-1", &user);
    assert!(scan.take_rendered().is_empty(), "staying on screen does not requeue it");
    assert!(scan.take_rendered().is_empty(), "a poll before the next render keeps the active set");
    scan.scan_message("chat-1", &user);
    assert!(scan.take_rendered().is_empty());

    scan.scan_message("chat-1", &message_with_id("plain", Role::User, "plain", false));
    assert!(scan.take_rendered().is_empty(), "the link row left the rendered report");
    scan.scan_message("chat-1", &user);
    assert!(scan.take_rendered().contains("https://user.dev/a"), "returning to the row reports it again");
}

#[test]
fn five_hundred_links_never_have_more_than_four_fetches_inflight() {
    let text = (0..500).map(|n| format!("https://l{n}.dev/")).collect::<Vec<_>>().join(" ");
    let mut scan = LinkScan::default();
    scan.scan_message("chat-1", &message(Role::User, &text, false));
    let rendered = scan.take_rendered();
    assert_eq!(rendered.len(), 500);

    let mut cache = LinkPreviews::default();
    let first = preview_sends(&mut cache, &rendered);
    assert_eq!(first.len(), MAX_INFLIGHT);
    assert_eq!(cache.inflight_len(), MAX_INFLIGHT);
    assert_eq!(cache.queued_len(), 500 - MAX_INFLIGHT);
    assert!(preview_sends(&mut cache, &rendered).is_empty());

    cache.settle(&first[0], None);
    let next = preview_sends(&mut cache, &rendered);
    assert_eq!(next.len(), 1);
    assert_eq!(cache.inflight_len(), MAX_INFLIGHT);
}

#[test]
fn malformed_and_null_replies_settle_as_misses_without_panicking() {
    let mut state = State::default();
    for (name, body) in [("malformed", json!({ "title": 3 })), ("null", Value::Null)] {
        let url = format!("https://{name}.example.com/");
        state.chat.previews.borrow_mut().begin(&url);
        state.link_preview_fetched(url.clone(), Ok(body));
        assert_eq!(state.chat.previews.borrow().peek(&url), link_previews::Peek::Miss);
    }
}
