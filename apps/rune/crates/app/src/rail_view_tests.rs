use client::ws::Output;
use rune::Runtime;
use serde_json::json;

use super::{hidden_count, row_shown};
use crate::State;
use crate::tests::{connected, present, projects_frame, read_reply, runtime_with, tap};

/// The seeded state with `n` chats in alpha, `chat-0` the newest.
fn with_chats(n: usize) -> Runtime<State> {
    let mut s = connected();
    for call in 1..=5 {
        s.apply(read_reply(call, serde_json::Value::Null));
    }
    s.apply(projects_frame());
    let chats: Vec<_> = (0..n)
        .map(|i| json!({ "sessionId": format!("chat-{i}"), "projectId": "p-a", "title": format!("Chat {i}"), "lastActivityAt": 1000.0 - i as f64 }))
        .collect();
    s.apply(Output::Reply { call: 6, result: Ok(Some(json!(chats))) });
    runtime_with(s, (1280.0, 800.0))
}

fn label(rt: &Runtime<State>, key: &str) -> Option<String> {
    rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key) && !e.exiting)?.label
}

fn listed(rt: &Runtime<State>) -> usize {
    (0..20).filter(|i| present(rt, &format!("rail-chat-chat-{i}"))).count()
}

#[test]
fn a_long_list_shows_five_chats_then_opens_to_all_and_back() {
    let mut rt = with_chats(8);
    assert_eq!(listed(&rt), 5);
    assert_eq!(label(&rt, "rail-show-more-p-a").as_deref(), Some("Show 3 more"));
    tap(&mut rt, "rail-show-more-p-a");
    assert_eq!(listed(&rt), 8);
    assert_eq!(label(&rt, "rail-show-more-p-a").as_deref(), Some("Show less"));
    tap(&mut rt, "rail-show-more-p-a");
    assert_eq!(listed(&rt), 5);
}

#[test]
fn a_short_list_has_no_show_more_row() {
    let rt = with_chats(5);
    assert_eq!(listed(&rt), 5);
    assert!(!present(&rt, "rail-show-more-p-a"));
}

#[test]
fn the_chevron_folds_a_projects_chats_and_the_layout_keeps_it() {
    let mut rt = with_chats(3);
    tap(&mut rt, "project-chats-toggle-p-a");
    assert_eq!(listed(&rt), 0);
    assert_eq!(rt.state.layout.record.chats_hidden_by_project.get("p-a"), Some(&true));
    tap(&mut rt, "project-chats-toggle-p-a");
    assert_eq!(listed(&rt), 3);
    assert!(!rt.state.layout.record.chats_hidden_by_project.contains_key("p-a"));
}

#[test]
fn a_project_without_chats_has_no_chevron() {
    let rt = with_chats(2);
    assert!(present(&rt, "project-chats-toggle-p-a"));
    assert!(!present(&rt, "project-chats-toggle-p-b"));
}

#[test]
fn the_open_chat_past_the_limit_stays_listed_and_leaves_the_count() {
    assert!(row_shown(7, Some(7), false));
    assert!(!row_shown(6, Some(7), false));
    assert_eq!(hidden_count(8, Some(7)), 2);
    assert_eq!(hidden_count(8, Some(2)), 3);
    assert_eq!(hidden_count(4, None), 0);
}
