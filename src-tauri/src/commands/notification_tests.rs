#[cfg(not(target_os = "windows"))]
use super::notification_click_should_focus;
use super::{
    dispatch_notification_click, notification_response_should_focus, NotificationClickedPayload,
    NotificationTarget, NOTIFICATION_CLICKED_EVENT,
};
use notify_rust::{CloseReason, NotificationResponse};
use serde_json::{json, Value};
use std::cell::RefCell;

fn chat_target(session_id: &str) -> NotificationTarget {
    NotificationTarget::Chat {
        session_id: session_id.to_string(),
    }
}

fn terminal_target(terminal_id: &str) -> NotificationTarget {
    NotificationTarget::Terminal {
        terminal_id: terminal_id.to_string(),
    }
}

#[test]
fn notification_targets_serialize_to_exact_chat_and_terminal_json() {
    assert_eq!(
        serde_json::to_value(chat_target("sess-42")).unwrap(),
        json!({ "kind": "chat", "sessionId": "sess-42" })
    );
    assert_eq!(
        serde_json::to_value(terminal_target("term-7")).unwrap(),
        json!({ "kind": "terminal", "terminalId": "term-7" })
    );
    assert_eq!(
        serde_json::from_value::<NotificationTarget>(
            json!({ "kind": "chat", "sessionId": "sess-42" })
        )
        .unwrap(),
        chat_target("sess-42")
    );
    assert_eq!(
        serde_json::from_value::<NotificationTarget>(
            json!({ "kind": "terminal", "terminalId": "term-7" })
        )
        .unwrap(),
        terminal_target("term-7")
    );
}

#[test]
fn notification_clicked_payload_is_the_exact_target_envelope() {
    assert_eq!(NOTIFICATION_CLICKED_EVENT, "notification-clicked");
    let payload = NotificationClickedPayload {
        target: chat_target("sess-42"),
    };
    assert_eq!(
        serde_json::to_value(payload).unwrap(),
        json!({ "target": { "kind": "chat", "sessionId": "sess-42" } })
    );
    let payload = NotificationClickedPayload {
        target: terminal_target("term-7"),
    };
    assert_eq!(
        serde_json::to_value(payload).unwrap(),
        json!({ "target": { "kind": "terminal", "terminalId": "term-7" } })
    );
}

#[test]
fn notification_target_rejects_mismatched_missing_and_extra_fields() {
    for invalid in [
        json!({ "kind": "chat", "terminalId": "term-7" }),
        json!({ "kind": "terminal", "sessionId": "sess-42" }),
        json!({ "kind": "chat", "sessionId": "sess-42", "terminalId": "term-7" }),
        json!({ "kind": "chat", "sessionId": "sess-42", "extra": true }),
        json!({ "kind": "terminal", "terminalId": "term-7", "extra": true }),
        json!({ "kind": "other", "sessionId": "sess-42" }),
        json!({ "sessionId": "sess-42" }),
        json!({ "kind": "terminal" }),
        json!({ "kind": "terminal", "terminalId": 7 }),
    ] {
        assert!(
            serde_json::from_value::<NotificationTarget>(invalid.clone()).is_err(),
            "invalid target shape must be rejected: {invalid}"
        );
    }
}

#[test]
fn legacy_notification_invoke_without_target_still_parses_as_none() {
    // A probe with the same argument types as `notification_show`, invoked via
    // Tauri's real IPC deserializer so omission of the optional target is
    // covered without showing an OS notification.
    #[tauri::command]
    fn notification_args_probe(
        title: String,
        body: String,
        target: Option<NotificationTarget>,
    ) -> Value {
        json!({ "title": title, "body": body, "target": target })
    }

    let app = tauri::test::mock_builder()
        .invoke_handler(tauri::generate_handler![notification_args_probe])
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app");
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("mock webview");
    let url: tauri::Url = if cfg!(any(target_os = "windows", target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
    .parse()
    .unwrap();

    let invoke = |body: Value| {
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "notification_args_probe".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.clone(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .map(|response| response.deserialize::<Value>().unwrap())
        .map_err(|error| error.to_string())
    };

    let legacy = invoke(json!({ "title": "Build done", "body": "Ready" }))
        .expect("old two-argument invoke still works");
    assert_eq!(
        legacy,
        json!({ "title": "Build done", "body": "Ready", "target": null })
    );

    let targeted = invoke(json!({
        "title": "Build done",
        "body": "Ready",
        "target": { "kind": "terminal", "terminalId": "term-7" }
    }))
    .expect("targeted invoke works");
    assert_eq!(
        targeted,
        json!({
            "title": "Build done",
            "body": "Ready",
            "target": { "kind": "terminal", "terminalId": "term-7" }
        })
    );

    let invalid = invoke(json!({
        "title": "Build done",
        "body": "Ready",
        "target": { "kind": "chat", "terminalId": "term-7" }
    }))
    .expect_err("mismatched target kind must be rejected at the command boundary");
    assert!(
        invalid.contains("invalid args") || invalid.contains("sessionId"),
        "unexpected rejection: {invalid}"
    );
}

#[test]
fn default_body_click_focuses_the_window() {
    assert!(notification_response_should_focus(
        &NotificationResponse::Default
    ));
}

#[test]
fn action_and_reply_responses_do_not_focus_the_window() {
    for action in ["", "default", "__closed", "clicked_a", "Show"] {
        assert!(
            !notification_response_should_focus(&NotificationResponse::Action(action.to_owned())),
            "action {action:?} must not be treated as a body click"
        );
    }
    assert!(!notification_response_should_focus(
        &NotificationResponse::Reply("reply".to_owned())
    ));
}

#[test]
fn close_and_expiry_responses_do_not_focus_the_window() {
    for reason in [
        CloseReason::Expired,
        CloseReason::Dismissed,
        CloseReason::CloseAction,
        CloseReason::Other(0),
    ] {
        assert!(
            !notification_response_should_focus(&NotificationResponse::Closed(reason)),
            "close reason {reason:?} must not focus the window"
        );
    }
}

#[test]
fn targeted_click_focuses_first_then_emits_exact_target_payload() {
    let target = terminal_target("term-7");
    let calls = RefCell::new(Vec::new());
    let mut emitted = None;
    dispatch_notification_click(
        Some(&target),
        || {
            calls.borrow_mut().push("focus");
            true
        },
        |payload| {
            calls.borrow_mut().push("emit");
            emitted = Some(payload);
            Ok(())
        },
    );
    assert_eq!(calls.into_inner(), ["focus", "emit"]);
    assert_eq!(
        serde_json::to_value(emitted.expect("payload emitted")).unwrap(),
        json!({ "target": { "kind": "terminal", "terminalId": "term-7" } })
    );
}

#[test]
fn click_without_target_only_focuses_and_never_emits() {
    let mut focused = false;
    let mut emitted = false;
    dispatch_notification_click(
        None,
        || {
            focused = true;
            true
        },
        |_| {
            emitted = true;
            Ok(())
        },
    );
    assert!(focused);
    assert!(!emitted, "a targetless click must not emit navigation");
}

#[test]
fn focus_failure_does_not_emit_the_navigation_target() {
    let target = chat_target("sess-42");
    let calls = RefCell::new(Vec::new());
    dispatch_notification_click(
        Some(&target),
        || {
            calls.borrow_mut().push("focus");
            false
        },
        |_| {
            calls.borrow_mut().push("emit");
            Ok(())
        },
    );
    assert_eq!(calls.into_inner(), ["focus"]);
    assert_eq!(
        serde_json::to_value(chat_target("sess-42")).unwrap(),
        json!({ "kind": "chat", "sessionId": "sess-42" })
    );
}

#[test]
fn emit_failure_after_focus_is_contained_without_a_second_focus() {
    let target = chat_target("sess-42");
    let calls = RefCell::new(Vec::new());
    dispatch_notification_click(
        Some(&target),
        || {
            calls.borrow_mut().push("focus");
            true
        },
        |_| {
            calls.borrow_mut().push("emit");
            Err("main webview unavailable".to_string())
        },
    );
    assert_eq!(calls.into_inner(), ["focus", "emit"]);
}

#[cfg(not(target_os = "windows"))]
#[test]
fn non_windows_default_action_focuses_the_window() {
    assert!(notification_click_should_focus("default"));
}

#[cfg(not(target_os = "windows"))]
#[test]
fn non_windows_closed_and_other_actions_do_not_focus_the_window() {
    assert!(!notification_click_should_focus("__closed"));
    assert!(!notification_click_should_focus(""));
    assert!(!notification_click_should_focus("Show"));
}
