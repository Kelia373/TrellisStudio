//! OS notification that focuses the main window when the user clicks it.
//!
//! The Tauri notification plugin shows a toast and drops the click handle, so
//! a click never reaches the renderer. This command owns the `notify-rust`
//! handle and focuses `main` on the default body click. On Windows, a caller
//! may pass an optional navigation target (`chat` + `sessionId`, or
//! `terminal` + `terminalId`); on a default body click the window is focused
//! first and `notification-clicked` with `{ target }` is then emitted to
//! `main`. Other backends keep `wait_for_action` and focus only.
//!
//! Windows uses `wait_for_response`: `notify-rust` 4.18's legacy
//! `wait_for_action` maps a body click (`NotificationResponse::Default`) and a
//! dismissal (`NotificationResponse::Closed`) to the same `"__closed"` string.
//! Other backends keep `wait_for_action` and never dispatch a target.
//!
//! Notification title/body and navigation targets are never logged or
//! persisted here.

use serde::{Deserialize, Serialize};
#[cfg(target_os = "windows")]
use tauri::Emitter;
use tauri::{AppHandle, Manager};

/// Event emitted on Windows to the `main` webview after a body click focused
/// the window.
#[cfg(any(target_os = "windows", test))]
pub(crate) const NOTIFICATION_CLICKED_EVENT: &str = "notification-clicked";

/// Navigation target carried by a notification click.
///
/// The wire shape is exact: `{"kind":"chat","sessionId":"..."}` or
/// `{"kind":"terminal","terminalId":"..."}`. Extra or mismatched fields are
/// rejected by deserialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum NotificationTarget {
    #[serde(rename = "chat")]
    Chat {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    #[serde(rename = "terminal")]
    Terminal {
        #[serde(rename = "terminalId")]
        terminal_id: String,
    },
}

/// Windows payload emitted on `notification-clicked`; always the exact
/// `{ target }` envelope rather than a flattened target.
#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct NotificationClickedPayload {
    pub(crate) target: NotificationTarget,
}

/// Non-Windows backends report a body click as the legacy `"default"` action.
#[cfg(not(target_os = "windows"))]
pub(crate) fn notification_click_should_focus(action: &str) -> bool {
    action == "default"
}

/// A Windows body click is `NotificationResponse::Default`. Named actions,
/// replies, and every close/expiry reason are not body clicks.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn notification_response_should_focus(
    response: &notify_rust::NotificationResponse,
) -> bool {
    matches!(response, notify_rust::NotificationResponse::Default)
}

/// Focus the main window before any target dispatch. Returns `true` only when
/// `set_focus` succeeded so a missing/failed window cannot navigate.
fn focus_main_window(app: &AppHandle) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        log::warn!("notification click: main window is missing");
        return false;
    };
    if let Err(error) = window.unminimize() {
        log::warn!("notification click: unminimize failed: {error}");
    }
    if let Err(error) = window.show() {
        log::warn!("notification click: show failed: {error}");
    }
    if let Err(error) = window.set_focus() {
        log::warn!("notification click: set_focus failed: {error}");
        return false;
    }
    log::info!("notification click focused the main window");
    true
}

/// Windows-only click dispatch: focus first; only after focus succeeds, emit
/// `{ target }` when the caller supplied a navigation target. Logs never
/// include title, body, or target.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn dispatch_notification_click<F, E>(
    target: Option<&NotificationTarget>,
    focus_main: F,
    emit_clicked: E,
) where
    F: FnOnce() -> bool,
    E: FnOnce(NotificationClickedPayload) -> Result<(), String>,
{
    if !focus_main() {
        return;
    }
    let Some(target) = target else {
        return;
    };
    let payload = NotificationClickedPayload {
        target: target.clone(),
    };
    if let Err(error) = emit_clicked(payload) {
        log::warn!("notification click: event emit failed: {error}");
    }
}

#[cfg(target_os = "windows")]
fn handle_notification_click(app: &AppHandle, target: Option<&NotificationTarget>) {
    dispatch_notification_click(
        target,
        || focus_main_window(app),
        |payload| {
            app.emit_to("main", NOTIFICATION_CLICKED_EVENT, payload)
                .map_err(|error| error.to_string())
        },
    );
}

/// Show a system notification. The command returns after the toast is posted.
/// On Windows, a later default body click focuses the main window and, when
/// `target` is supplied, emits `notification-clicked` with `{ target }` to
/// `main`. Other platforms keep the focus-only default-action behavior and do
/// not dispatch a target. The title, body, and target are not logged or
/// persisted.
#[tauri::command]
pub fn notification_show(
    app: AppHandle,
    title: String,
    body: String,
    target: Option<NotificationTarget>,
) -> Result<(), String> {
    show_notification(app, &title, &body, target)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
fn show_notification(
    app: AppHandle,
    title: &str,
    body: &str,
    target: Option<NotificationTarget>,
) -> Result<(), String> {
    // Non-Windows backends intentionally accept but never dispatch a target.
    #[cfg(not(target_os = "windows"))]
    let _ = target;

    #[cfg(target_os = "macos")]
    {
        let identifier = app.config().identifier.clone();
        let bundle_id = if tauri::is_dev() {
            "com.apple.Terminal"
        } else {
            identifier.as_str()
        };
        if let Err(error) = notify_rust::set_application(bundle_id) {
            log::warn!("notification show: set_application failed: {error}");
        }
    }

    let mut notification = notify_rust::Notification::new();
    notification.summary(title).body(body).auto_icon();

    #[cfg(target_os = "windows")]
    apply_windows_app_id(&mut notification, app.config().identifier.as_str());

    let handle = match notification.show() {
        Ok(handle) => handle,
        Err(error) => {
            log::warn!("notification show failed: {error}");
            return Err(error.to_string());
        }
    };

    if let Err(error) = std::thread::Builder::new()
        .name("notification-click".to_string())
        .spawn(move || {
            #[cfg(target_os = "windows")]
            {
                if let Err(error) =
                    handle.wait_for_response(|response: &notify_rust::NotificationResponse| {
                        if notification_response_should_focus(response) {
                            handle_notification_click(&app, target.as_ref());
                        }
                    })
                {
                    log::warn!("notification click watcher failed: {error}");
                }
            }

            #[cfg(not(target_os = "windows"))]
            {
                handle.wait_for_action(|action| {
                    if notification_click_should_focus(action) {
                        focus_main_window(&app);
                    }
                });
            }
        })
    {
        log::warn!("notification click watcher failed to start: {error}");
    }

    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn show_notification(
    _app: AppHandle,
    _title: &str,
    _body: &str,
    _target: Option<NotificationTarget>,
) -> Result<(), String> {
    log::warn!("notification show is unavailable on this platform");
    Err("notifications are unavailable on this platform".to_string())
}

/// Installed Windows builds set the toast AppUserModelID. Dev builds under
/// `target/debug` or `target/release` skip it, matching the notification plugin.
#[cfg(target_os = "windows")]
fn apply_windows_app_id(notification: &mut notify_rust::Notification, identifier: &str) {
    let Ok(exe) = tauri::utils::platform::current_exe() else {
        return;
    };
    let Some(exe_dir) = exe.parent() else {
        return;
    };
    let curr_dir = exe_dir.display().to_string();
    let debug_suffix = format!(
        "{}target{}debug",
        std::path::MAIN_SEPARATOR,
        std::path::MAIN_SEPARATOR
    );
    let release_suffix = format!(
        "{}target{}release",
        std::path::MAIN_SEPARATOR,
        std::path::MAIN_SEPARATOR
    );
    if curr_dir.ends_with(&debug_suffix) || curr_dir.ends_with(&release_suffix) {
        return;
    }
    notification.app_id(identifier);
}
