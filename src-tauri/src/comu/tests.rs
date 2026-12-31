use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::sync::Notify;
use troupe_comu_engine::{
    ComuCallOutput, ComuContentBlock, OsPermissionKind, OsPermissionsStatus, WindowOwnerInfo,
};

use crate::acp::host_ticket::ComuTicketRequest;
use crate::browser_automation::core::ports::{ConsentOption, TicketOutcome};

use super::consent::{ComuTicketPort, ConsentFuture};
use super::host::{ComuBackend, DesktopComuHost};
use super::policy::{ComuCallerScope, ComuPolicyService};
use super::{
    clear_comu_host, describe_tools, dispatch, set_comu_host, ComuFuture, ComuHost,
    TEST_COMU_HOST_LOCK,
};

const OWN_PID: u32 = 4242;
const OTHER_PID: i64 = 9001;

struct ScriptedTickets {
    answers: Mutex<VecDeque<TicketOutcome>>,
    requests: Mutex<Vec<ComuTicketRequest>>,
    cancelled_sessions: Mutex<Vec<String>>,
}

impl ScriptedTickets {
    fn new(outcomes: impl IntoIterator<Item = TicketOutcome>) -> Arc<Self> {
        Arc::new(Self {
            answers: Mutex::new(outcomes.into_iter().collect()),
            requests: Mutex::new(Vec::new()),
            cancelled_sessions: Mutex::new(Vec::new()),
        })
    }

    fn prompt_count(&self) -> usize {
        self.requests.lock().len()
    }
}

impl ComuTicketPort for ScriptedTickets {
    fn request_comu(
        &self,
        ticket: ComuTicketRequest,
        _wait: Duration,
    ) -> ConsentFuture<'_, TicketOutcome> {
        self.requests.lock().push(ticket);
        let outcome = self
            .answers
            .lock()
            .pop_front()
            .unwrap_or(TicketOutcome::Unattended);
        Box::pin(async move { outcome })
    }

    fn cancel_comu_session(&self, session_id: &str) {
        self.cancelled_sessions.lock().push(session_id.to_string());
    }
}

struct FakeComuBackend {
    windows: Mutex<Vec<WindowOwnerInfo>>,
    calls: Arc<AtomicUsize>,
    observed_calls: Mutex<Vec<(String, Value)>>,
    cursor_states: Mutex<Vec<(String, bool, Option<String>)>>,
    ended_sessions: Mutex<Vec<String>>,
    started_calls: Option<Arc<Notify>>,
    hold_calls: Mutex<Option<Arc<Notify>>>,
    fail_window_state: Arc<AtomicBool>,
}

impl FakeComuBackend {
    fn new(windows: Vec<WindowOwnerInfo>) -> Arc<Self> {
        Arc::new(Self {
            windows: Mutex::new(windows),
            calls: Arc::new(AtomicUsize::new(0)),
            observed_calls: Mutex::new(Vec::new()),
            cursor_states: Mutex::new(Vec::new()),
            ended_sessions: Mutex::new(Vec::new()),
            started_calls: None,
            hold_calls: Mutex::new(None),
            fail_window_state: Arc::new(AtomicBool::new(false)),
        })
    }

    fn blocking(
        windows: Vec<WindowOwnerInfo>,
        started: Arc<Notify>,
        hold: Arc<Notify>,
    ) -> Arc<Self> {
        Arc::new(Self {
            windows: Mutex::new(windows),
            calls: Arc::new(AtomicUsize::new(0)),
            observed_calls: Mutex::new(Vec::new()),
            cursor_states: Mutex::new(Vec::new()),
            ended_sessions: Mutex::new(Vec::new()),
            started_calls: Some(started),
            hold_calls: Mutex::new(Some(hold)),
            fail_window_state: Arc::new(AtomicBool::new(false)),
        })
    }

    fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    fn set_fail_window_state(&self, fail: bool) {
        self.fail_window_state.store(fail, Ordering::SeqCst);
    }

    fn observed_count(&self, tool_name: &str) -> usize {
        self.observed_calls
            .lock()
            .iter()
            .filter(|(name, _)| name == tool_name)
            .count()
    }

    fn last_args(&self, tool_name: &str) -> Option<Value> {
        self.observed_calls
            .lock()
            .iter()
            .rev()
            .find(|(name, _)| name == tool_name)
            .map(|(_, args)| args.clone())
    }
}

impl ComuBackend for FakeComuBackend {
    fn definitions(&self) -> Vec<Value> {
        troupe_comu_engine::tool_definitions()
    }

    fn call_tool<'a>(
        &'a self,
        _session_id: &'a str,
        tool_name: &'a str,
        args: Value,
    ) -> ComuFuture<'a, ComuCallOutput> {
        let calls = Arc::clone(&self.calls);
        let started = self.started_calls.clone();
        let hold = self.hold_calls.lock().take();
        let fail_window_state = Arc::clone(&self.fail_window_state);
        let name = tool_name.to_string();
        self.observed_calls
            .lock()
            .push((name.clone(), args.clone()));
        Box::pin(async move {
            if troupe_comu_engine::resolve_driver_tool_name(&name).is_none() {
                return ComuCallOutput::error_text(
                    "unknown_tool",
                    format!("unknown Trellis Comu tool `{name}`"),
                );
            }
            if name == "comu_get_window_state" && fail_window_state.load(Ordering::SeqCst) {
                return ComuCallOutput::error_text(
                    "observe_failed",
                    "simulated auto-observe failure",
                );
            }
            calls.fetch_add(1, Ordering::SeqCst);
            if let Some(s) = started {
                s.notify_waiters();
            }
            if let Some(notify) = hold {
                notify.notified().await;
            }
            if args.get("simulate_error").and_then(Value::as_bool) == Some(true) {
                return ComuCallOutput::error_text("step_failed", "simulated step failure");
            }
            if name == "comu_zoom" {
                return ComuCallOutput {
                    ok: true,
                    blocks: vec![ComuContentBlock::Image {
                        data: "iVBORw0KGgo=".to_string(),
                        mime_type: "image/png".to_string(),
                    }],
                    structured: Some(json!({ "status": "completed", "tool": name })),
                };
            }
            if name == "comu_get_window_state" {
                return ComuCallOutput {
                    ok: true,
                    blocks: vec![
                        ComuContentBlock::Text {
                            text: "window_id=200 pid=9001 elements=1\r\n\r\n\r\n- Pane \"\"\r\n- [0] Button   \"Save\"   [actions=[invoke]]\r\n".to_string(),
                        },
                        ComuContentBlock::Image {
                            data: "iVBORw0KGgo=".to_string(),
                            mime_type: "image/png".to_string(),
                        },
                    ],
                    structured: Some(json!({
                        "status": "completed",
                        "tool": name,
                        "element_count": 1
                    })),
                };
            }
            if name == "comu_get_desktop_state" {
                return ComuCallOutput {
                    ok: true,
                    blocks: vec![
                        ComuContentBlock::Text {
                            text: "desktop screenshot 1440x900 px".to_string(),
                        },
                        ComuContentBlock::Image {
                            data: "iVBORw0KGgo=".to_string(),
                            mime_type: "image/png".to_string(),
                        },
                    ],
                    structured: Some(json!({
                        "status": "completed",
                        "tool": name
                    })),
                };
            }
            ComuCallOutput {
                ok: true,
                blocks: vec![ComuContentBlock::Text {
                    text: format!("executed {name}"),
                }],
                structured: Some(json!({ "status": "completed", "tool": name })),
            }
        })
    }

    fn list_windows_snapshot<'a>(
        &'a self,
        _session_id: &'a str,
    ) -> ComuFuture<'a, Vec<WindowOwnerInfo>> {
        let snap = self.windows.lock().clone();
        Box::pin(async move { snap })
    }

    fn configure_session_cursor<'a>(
        &'a self,
        session_id: &'a str,
        enabled: bool,
        badge_label: Option<&'a str>,
    ) -> ComuFuture<'a, ()> {
        self.cursor_states.lock().push((
            session_id.to_string(),
            enabled,
            badge_label.map(str::to_string),
        ));
        Box::pin(async {})
    }

    fn end_session<'a>(&'a self, session_id: &'a str) -> ComuFuture<'a, ()> {
        self.ended_sessions.lock().push(session_id.to_string());
        Box::pin(async {})
    }

    fn check_os_permissions(&self) -> OsPermissionsStatus {
        OsPermissionsStatus {
            platform: "linux".to_string(),
            accessibility_granted: true,
            screen_recording_granted: true,
            display_available: true,
            ready: true,
            summary: "Ready".to_string(),
        }
    }

    fn request_os_permission(&self, _kind: OsPermissionKind) -> OsPermissionsStatus {
        self.check_os_permissions()
    }
}

fn sample_windows() -> Vec<WindowOwnerInfo> {
    vec![
        WindowOwnerInfo {
            window_id: 100,
            pid: i64::from(OWN_PID),
            app_name: "Trellis".to_string(),
            bundle_id: Some("com.trellis-studio.app".to_string()),
            bounds: Some([10.0, 10.0, 800.0, 600.0]),
        },
        WindowOwnerInfo {
            window_id: 200,
            pid: OTHER_PID,
            app_name: "Calculator".to_string(),
            bundle_id: Some("com.apple.calculator".to_string()),
            bounds: Some([900.0, 100.0, 400.0, 500.0]),
        },
    ]
}

fn refusal_code(out: &ComuCallOutput) -> Option<&str> {
    out.structured
        .as_ref()?
        .pointer("/refusal/code")?
        .as_str()
}

#[tokio::test]
async fn dispatch_without_registered_host_fails_closed() {
    let _guard = TEST_COMU_HOST_LOCK.lock().await;
    clear_comu_host();

    let defs = describe_tools();
    assert_eq!(defs.len(), super::COMU_TOOL_PAIRS.len());

    let out = dispatch("sess-1", "agent-1", "comu_list_windows", json!({})).await;
    assert!(!out.ok);
    assert_eq!(refusal_code(&out), Some("capability_unavailable"));
}

#[tokio::test]
async fn self_guard_blocks_own_pid_window_desktop_click_and_run_steps() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([TicketOutcome::Answered(ConsentOption::AllowSession)]);
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    // 1. Direct own PID
    let out = host
        .execute("s1", "a1", "comu_kill_app", json!({ "pid": OWN_PID }))
        .await;
    assert!(!out.ok);
    assert_eq!(refusal_code(&out), Some("self_target_blocked"));

    // 2. Own window_id
    let out = host
        .execute(
            "s1",
            "a1",
            "comu_click",
            json!({ "window_id": 100, "x": 50.0, "y": 50.0 }),
        )
        .await;
    assert!(!out.ok);
    assert_eq!(refusal_code(&out), Some("self_target_blocked"));

    // 3. Desktop click landing inside Trellis window bounds [10, 10, 800, 600]
    let out = host
        .execute("s1", "a1", "comu_click", json!({ "x": 200.0, "y": 200.0 }))
        .await;
    assert!(!out.ok);
    assert_eq!(refusal_code(&out), Some("self_target_blocked"));

    // 4. Nested comu_run_steps targeting Trellis window
    let out = host
        .execute(
            "s1",
            "a1",
            "comu_run_steps",
            json!({
                "steps": [
                    { "tool": "comu_click", "args": { "window_id": 200, "x": 920.0, "y": 150.0 } },
                    { "tool": "comu_type_text", "args": { "window_id": 100, "text": "rm -rf" } }
                ]
            }),
        )
        .await;
    assert!(!out.ok);
    assert_eq!(refusal_code(&out), Some("self_target_blocked"));
    assert_eq!(backend.call_count(), 0);
    assert_eq!(tickets.prompt_count(), 0);
}

#[tokio::test]
async fn consent_caches_session_grant_and_persists_project_approval() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([TicketOutcome::Answered(ConsentOption::AllowProject)]);
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy.clone(),
        Arc::new(|_| "proj-alpha".to_string()),
        OWN_PID,
    );
    host.name_agent("a1", "Claude Code");

    // First call to Calculator prompts once and persists to proj-alpha.
    let first = host
        .execute(
            "sess-1",
            "a1",
            "comu_click",
            json!({ "window_id": 200, "x": 920.0, "y": 150.0 }),
        )
        .await;
    assert!(first.ok);
    assert_eq!(tickets.prompt_count(), 1);

    // Second call in same session uses cached grant without prompting.
    let second = host
        .execute(
            "sess-1",
            "a1",
            "comu_type_text",
            json!({ "window_id": 200, "text": "42" }),
        )
        .await;
    assert!(second.ok);
    assert_eq!(tickets.prompt_count(), 1);

    // Brand-new session in the same project reads persisted Allowed Apps without prompting!
    let third = host
        .execute(
            "sess-2",
            "a1",
            "comu_click",
            json!({ "window_id": 200, "x": 920.0, "y": 150.0 }),
        )
        .await;
    assert!(third.ok);
    assert_eq!(tickets.prompt_count(), 1);
    assert_eq!(backend.call_count(), 3);

    let proj_view = policy
        .project_view(&ComuCallerScope::App, "proj-alpha")
        .await
        .unwrap();
    assert_eq!(proj_view.allowed_apps, vec!["com.apple.calculator"]);
}

#[tokio::test]
async fn disabled_master_switch_refuses_calls() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    policy
        .apply_app(
            &ComuCallerScope::App,
            0,
            &json!({ "op": "set_enabled", "enabled": false }),
        )
        .await
        .unwrap();

    let tickets = ScriptedTickets::new([]);
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend,
        vec![],
        tickets,
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    let out = host
        .execute("s1", "a1", "comu_list_windows", json!({}))
        .await;
    assert!(!out.ok);
    assert_eq!(refusal_code(&out), Some("comu_disabled"));
}

#[tokio::test]
async fn stop_latch_interrupts_inflight_call_blocks_followup_and_clears_on_user_turn() {
    let _guard = TEST_COMU_HOST_LOCK.lock().await;
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([TicketOutcome::Answered(ConsentOption::AllowSession)]);
    let started = Arc::new(Notify::new());
    let hold = Arc::new(Notify::new());
    let backend = FakeComuBackend::blocking(sample_windows(), started.clone(), hold.clone());
    let host = DesktopComuHost::with_backend(
        backend,
        vec![],
        tickets,
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );
    set_comu_host(host.clone());

    let started_waiter = started.notified();
    let host_for_task = host.clone();
    let inflight = tokio::spawn(async move {
        host_for_task
            .execute(
                "sess-stop",
                "a1",
                "comu_click",
                json!({ "window_id": 200, "x": 950.0, "y": 150.0 }),
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), started_waiter)
        .await
        .expect("backend call_tool should start before Stop");
    assert!(host.stop("sess-stop"));

    let interrupted = inflight.await.unwrap();
    assert!(!interrupted.ok);
    assert_eq!(refusal_code(&interrupted), Some("stopped_by_user"));

    // Subsequent call in same turn is immediately refused.
    let blocked = host
        .execute("sess-stop", "a1", "comu_list_windows", json!({}))
        .await;
    assert!(!blocked.ok);
    assert_eq!(refusal_code(&blocked), Some("stopped_by_user"));

    // User's next prompt turn clears Stop and allows new calls to succeed.
    host.user_turn("sess-stop");
    let resumed = host
        .execute("sess-stop", "a1", "comu_list_windows", json!({}))
        .await;
    assert!(resumed.ok);
    hold.notify_waiters();

    // Idle Stop (zero active receivers) followed by user_turn also recovers cleanly.
    assert!(host.stop("sess-idle"));
    host.user_turn("sess-idle");
    let after_idle_stop = host
        .execute("sess-idle", "a1", "comu_list_windows", json!({}))
        .await;
    assert!(after_idle_stop.ok);

    clear_comu_host();
}

#[tokio::test]
async fn distinct_bundle_ids_sharing_display_name_do_not_cross_authorize() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([
        TicketOutcome::Answered(ConsentOption::AllowSession),
        TicketOutcome::Answered(ConsentOption::Deny),
    ]);
    let windows = vec![
        WindowOwnerInfo {
            window_id: 301,
            pid: 9101,
            app_name: "Helper".to_string(),
            bundle_id: Some("com.vendor-a.helper".to_string()),
            bounds: Some([0.0, 0.0, 400.0, 400.0]),
        },
        WindowOwnerInfo {
            window_id: 302,
            pid: 9102,
            app_name: "Helper".to_string(),
            bundle_id: Some("com.vendor-b.helper".to_string()),
            bounds: Some([500.0, 0.0, 400.0, 400.0]),
        },
    ];
    let backend = FakeComuBackend::new(windows);
    let host = DesktopComuHost::with_backend(
        backend,
        vec![],
        tickets.clone(),
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    let first = host
        .execute("s1", "a1", "comu_click", json!({ "window_id": 301, "x": 10.0, "y": 10.0 }))
        .await;
    assert!(first.ok);
    assert_eq!(tickets.prompt_count(), 1);

    let second = host
        .execute("s1", "a1", "comu_click", json!({ "window_id": 302, "x": 510.0, "y": 10.0 }))
        .await;
    assert!(!second.ok);
    assert_eq!(tickets.prompt_count(), 2);
}

#[tokio::test]
async fn saved_display_name_entry_does_not_authorize_stable_id_app_and_empty_bundle_id_falls_back() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    // Persist a display-name-only approval ("Helper") in proj-1.
    policy.record_project_approval("proj-1", "Helper").await;

    let tickets = ScriptedTickets::new([
        // 1. Stable-ID app with display name "Helper" MUST still prompt (Deny proves it prompted).
        TicketOutcome::Answered(ConsentOption::Deny),
        // 2. Launch with empty bundle_id + non-empty path MUST fall back to path and prompt.
        TicketOutcome::Answered(ConsentOption::AllowSession),
    ]);
    let windows = vec![
        WindowOwnerInfo {
            window_id: 401,
            pid: 9201,
            app_name: "Helper".to_string(),
            bundle_id: None,
            bounds: Some([0.0, 0.0, 300.0, 300.0]),
        },
        WindowOwnerInfo {
            window_id: 402,
            pid: 9202,
            app_name: "Helper".to_string(),
            bundle_id: Some("com.vendor-b.helper".to_string()),
            bounds: Some([400.0, 0.0, 300.0, 300.0]),
        },
    ];
    let backend = FakeComuBackend::new(windows);
    let host = DesktopComuHost::with_backend(
        backend,
        vec![],
        tickets.clone(),
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    // Unidentified target with display name "Helper" matches the saved display-name entry.
    let unidentified = host
        .execute("s1", "a1", "comu_click", json!({ "window_id": 401, "x": 10.0, "y": 10.0 }))
        .await;
    assert!(unidentified.ok);
    assert_eq!(tickets.prompt_count(), 0);

    // Stable-ID target sharing display name "Helper" does NOT match the saved display name.
    let stable = host
        .execute("s1", "a1", "comu_click", json!({ "window_id": 402, "x": 410.0, "y": 10.0 }))
        .await;
    assert!(!stable.ok);
    assert_eq!(refusal_code(&stable), Some("consent_denied"));
    assert_eq!(tickets.prompt_count(), 1);

    // Empty bundle_id does not mask launch path.
    let launched = host
        .execute(
            "s1",
            "a1",
            "comu_launch_app",
            json!({ "bundle_id": "  ", "path": "C:\\Tools\\helper.exe" }),
        )
        .await;
    assert!(launched.ok);
    assert_eq!(tickets.prompt_count(), 2);
    assert_eq!(
        tickets.requests.lock()[1].app_id,
        "C:\\Tools\\helper.exe"
    );
}

#[tokio::test]
async fn run_steps_rejects_nested_batches_normalizes_raw_names_and_preserves_step_outputs() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([TicketOutcome::Answered(ConsentOption::AllowSession)]);
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    // 1. Nested run_steps is rejected before prompting or dispatching.
    let nested = host
        .execute(
            "s1",
            "a1",
            "comu_run_steps",
            json!({
                "steps": [
                    {
                        "tool": "run_steps",
                        "args": {
                            "steps": [{ "tool": "click", "args": { "window_id": 200, "x": 920.0, "y": 150.0 } }]
                        }
                    }
                ]
            }),
        )
        .await;
    assert!(!nested.ok);
    assert_eq!(refusal_code(&nested), Some("disallowed_step_tool"));
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 0);

    // 2. Raw step names (`get_screen_size`, `zoom`, `click`) normalize to `comu_*`
    //    and `stop_on_error: false` preserves structured output, image blocks, and error text.
    let batch = host
        .execute(
            "s1",
            "a1",
            "comu_run_steps",
            json!({
                "window_id": 200,
                "stop_on_error": false,
                "steps": [
                    { "tool": "get_screen_size", "args": {} },
                    { "tool": "zoom", "args": { "x": 910.0, "y": 120.0 } },
                    { "tool": "click", "args": { "x": 920.0, "y": 150.0, "simulate_error": true } }
                ]
            }),
        )
        .await;
    assert!(!batch.ok);
    let summary = batch.structured.expect("batch summary");
    assert_eq!(summary["status"], "partial");
    assert_eq!(summary["steps"][0]["tool"], "comu_get_screen_size");
    assert_eq!(summary["steps"][0]["ok"], true);
    assert_eq!(summary["steps"][0]["structured"]["tool"], "comu_get_screen_size");
    assert_eq!(summary["steps"][2]["ok"], false);
    assert_eq!(
        summary["steps"][2]["structured"]["refusal"]["code"],
        "step_failed"
    );
    assert!(
        batch
            .blocks
            .iter()
            .any(|b| matches!(b, ComuContentBlock::Image { .. })),
        "expected zoom image block to be preserved in batch blocks"
    );
    assert!(
        batch.blocks.iter().any(|b| match b {
            ComuContentBlock::Text { text } => text.contains("simulated step failure"),
            ComuContentBlock::Image { .. } => false,
        }),
        "expected failing step error text in batch blocks"
    );
}



/// The in-chat "The agent is using Computer Use on this machine." bar must
/// clear when the turn (or the agent's own work) that drove Computer Use ends,
/// not linger until the chat closes.
#[test]
fn turn_end_clears_the_active_computer_use_indicator() {
    use crate::web::sink::{AcpEvent, EventSink};

    #[derive(Default)]
    struct ActiveEvents(Mutex<Vec<bool>>);
    impl EventSink for ActiveEvents {
        fn emit(&self, event: &AcpEvent) {
            if event.type_ == super::stop::EVENT_COMU_SESSION_ACTIVE {
                self.0.lock().push(event.payload["active"] == true);
            }
        }
    }

    let sink = Arc::new(ActiveEvents::default());
    let registry = super::stop::ComuStopRegistry::new(vec![sink.clone()]);
    let session = "sess-comu-indicator";
    registry.mark_active(session);
    assert!(super::stop::session_runtime_state(session).active);

    registry.mark_inactive(session);
    assert!(!super::stop::session_runtime_state(session).active);
    // A second end is a no-op; the next action shows the bar again.
    registry.mark_inactive(session);
    registry.mark_active(session);
    assert_eq!(*sink.0.lock(), vec![true, false, true]);
    registry.forget_session(session);
}

#[derive(Default)]
struct RecordingIndicator {
    calls: Mutex<Vec<String>>,
    ids: Vec<i64>,
}

impl super::indicator::ComuScreenIndicator for RecordingIndicator {
    fn show(&self, label: &str) {
        self.calls.lock().push(format!("show:{label}"));
    }
    fn hide(&self) {
        self.calls.lock().push("hide".to_string());
    }
    fn window_ids(&self) -> Vec<i64> {
        self.ids.clone()
    }
}

fn indicator_host(
    windows: Vec<WindowOwnerInfo>,
    policy: Arc<ComuPolicyService>,
    indicator: Arc<RecordingIndicator>,
) -> Arc<DesktopComuHost> {
    let tickets = ScriptedTickets::new(
        std::iter::repeat_n(TicketOutcome::Answered(ConsentOption::AllowSession), 8),
    );
    let host = DesktopComuHost::with_backend(
        FakeComuBackend::new(windows),
        vec![],
        tickets,
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );
    host.install_screen_indicator(indicator);
    host
}

fn calculator_click() -> Value {
    json!({ "window_id": 200, "x": 950.0, "y": 150.0 })
}

fn text_of(out: &ComuCallOutput) -> String {
    out.blocks
        .iter()
        .filter_map(|block| match block {
            ComuContentBlock::Text { text } => Some(text.as_str()),
            ComuContentBlock::Image { .. } => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn enable_turbo(policy: &ComuPolicyService) {
    let enabled = policy
        .apply_app(
            &ComuCallerScope::App,
            0,
            &json!({ "op": "set_turbo_mode", "enabled": true }),
        )
        .await
        .unwrap();
    assert!(enabled.turbo_mode);
}

/// Turbo mode stays off by default; v2 compacts text and keeps screenshots,
/// leaving caller arguments untouched.
#[tokio::test]
async fn turbo_mode_off_is_unchanged_and_on_compacts_without_stripping_screenshots() {
    use super::turbo::TURBO_BATCH_HINT;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new(std::iter::repeat_n(
        TicketOutcome::Answered(ConsentOption::AllowSession),
        16,
    ));
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets,
        policy.clone(),
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );
    let raw_tree = "window_id=200 pid=9001 elements=1\r\n\r\n\r\n- Pane \"\"\r\n- [0] Button   \"Save\"   [actions=[invoke]]\r\n";
    let original_args = json!({ "pid": 9001, "window_id": 200 });

    // turbo_mode=false: image, original text (even redundant whitespace), and
    // caller arguments all pass through untouched.
    let off = host
        .execute("s1", "a1", "comu_get_window_state", original_args.clone())
        .await;
    assert!(off.ok);
    assert!(off
        .blocks
        .iter()
        .any(|b| matches!(b, ComuContentBlock::Image { .. })));
    assert!(off.blocks.iter().any(|b| match b {
        ComuContentBlock::Text { text } => text == raw_tree,
        ComuContentBlock::Image { .. } => false,
    }));
    assert!(!off.blocks.iter().any(|b| match b {
        ComuContentBlock::Text { text } => text.contains("Turbo Comu active:"),
        ComuContentBlock::Image { .. } => false,
    }));
    assert_eq!(
        backend.last_args("comu_get_window_state"),
        Some(original_args.clone())
    );

    // Toggle on through the persisted policy; it takes effect on the next call.
    let enabled = policy
        .apply_app(
            &ComuCallerScope::App,
            0,
            &json!({ "op": "set_turbo_mode", "enabled": true }),
        )
        .await
        .unwrap();
    assert!(enabled.turbo_mode);

    let on = host
        .execute("s1", "a1", "comu_get_window_state", original_args.clone())
        .await;
    assert!(on.ok);
    // Turbo v2 never strips screenshots from state responses.
    assert!(on
        .blocks
        .iter()
        .any(|b| matches!(b, ComuContentBlock::Image { .. })));
    let on_text = on
        .blocks
        .iter()
        .filter_map(|b| match b {
            ComuContentBlock::Text { text } => Some(text.as_str()),
            ComuContentBlock::Image { .. } => None,
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!on_text.contains('\r'));
    assert!(!on_text.contains("- Pane \"\""));
    assert!(on_text.contains("- [0] Button \"Save\" [actions=[invoke]]"));
    assert!(on_text.contains(TURBO_BATCH_HINT));
    assert_eq!(on_text.matches("Turbo Comu active:").count(), 1);
    // Caller arguments pass through byte-for-byte (no forced include_screenshot:false).
    assert_eq!(
        backend.last_args("comu_get_window_state"),
        Some(original_args.clone())
    );

    // Explicit screenshot request keeps its argument and its image.
    let explicit = host
        .execute(
            "s1",
            "a1",
            "comu_get_window_state",
            json!({ "pid": 9001, "window_id": 200, "include_screenshot": true }),
        )
        .await;
    assert!(explicit.ok);
    assert_eq!(
        backend.last_args("comu_get_window_state").unwrap()["include_screenshot"],
        true
    );
    assert!(explicit
        .blocks
        .iter()
        .any(|b| matches!(b, ComuContentBlock::Image { .. })));

    // Desktop state has no UIA tree and keeps its image, args unchanged,
    // batch hint still attached.
    let desktop = host
        .execute("s1", "a1", "comu_get_desktop_state", json!({}))
        .await;
    assert!(desktop.ok);
    assert!(desktop
        .blocks
        .iter()
        .any(|b| matches!(b, ComuContentBlock::Image { .. })));
    assert_eq!(backend.last_args("comu_get_desktop_state"), Some(json!({})));
    assert!(desktop.blocks.iter().any(|b| match b {
        ComuContentBlock::Text { text } => text.contains(TURBO_BATCH_HINT),
        ComuContentBlock::Image { .. } => false,
    }));

    // comu_zoom keeps its image and gets no state-tool hint.
    let zoom = host
        .execute(
            "s1",
            "a1",
            "comu_zoom",
            json!({ "window_id": 200, "pid": 9001 }),
        )
        .await;
    assert!(zoom.ok);
    assert_eq!(zoom.blocks.len(), 1);
    assert!(matches!(zoom.blocks[0], ComuContentBlock::Image { .. }));

    // Turning Turbo off restores the original behavior immediately.
    let disabled = policy
        .apply_app(
            &ComuCallerScope::App,
            1,
            &json!({ "op": "set_turbo_mode", "enabled": false }),
        )
        .await
        .unwrap();
    assert!(!disabled.turbo_mode);
    let restored = host
        .execute("s1", "a1", "comu_get_window_state", original_args.clone())
        .await;
    assert!(restored
        .blocks
        .iter()
        .any(|b| matches!(b, ComuContentBlock::Image { .. })));
    assert!(restored.blocks.iter().any(|b| match b {
        ComuContentBlock::Text { text } => text == raw_tree,
        ComuContentBlock::Image { .. } => false,
    }));
    assert_eq!(
        backend.last_args("comu_get_window_state"),
        Some(original_args)
    );
}

/// turbo_mode=false keeps action outputs byte-for-byte unchanged and never
/// fires an Auto-Observe call.
#[tokio::test]
async fn turbo_off_actions_have_no_auto_observe_receipt() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([TicketOutcome::Answered(ConsentOption::AllowSession)]);
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets,
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    let out = host
        .execute("s1", "a1", "comu_click", calculator_click())
        .await;
    assert!(out.ok);
    assert_eq!(text_of(&out), "executed comu_click");
    assert_eq!(out.blocks.len(), 1);
    assert_eq!(backend.call_count(), 1);
    assert_eq!(backend.observed_count("comu_get_window_state"), 0);
}

/// Turbo v2 attaches a compacted UIA receipt after a successful action and
/// degrades silently when the Auto-Observe call itself fails.
#[tokio::test]
async fn turbo_v2_action_auto_observe_attaches_receipt_and_fails_silently() {
    use super::turbo::TURBO_AUTO_OBSERVE_HINT;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    enable_turbo(&policy).await;
    let tickets = ScriptedTickets::new(std::iter::repeat_n(
        TicketOutcome::Answered(ConsentOption::AllowSession),
        8,
    ));
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets,
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    let out = host
        .execute("s1", "a1", "comu_click", calculator_click())
        .await;
    assert!(out.ok);
    assert!(!out
        .blocks
        .iter()
        .any(|b| matches!(b, ComuContentBlock::Image { .. })));
    let text = text_of(&out);
    assert!(text.starts_with("executed comu_click"));
    assert!(text.contains(TURBO_AUTO_OBSERVE_HINT));
    assert!(text.contains("- [0] Button \"Save\" [actions=[invoke]]"));
    assert!(!text.contains("- Pane \"\""));
    assert_eq!(backend.observed_count("comu_get_window_state"), 1);
    let observe_args = backend.last_args("comu_get_window_state").unwrap();
    assert_eq!(observe_args["window_id"], 200);
    assert_eq!(observe_args["pid"], 9001);
    assert_eq!(observe_args["include_screenshot"], false);

    // Observation failure is silently ignored; the action result still succeeds.
    backend.set_fail_window_state(true);
    let degraded = host
        .execute(
            "s1",
            "a1",
            "comu_type_text",
            json!({ "window_id": 200, "text": "42" }),
        )
        .await;
    assert!(degraded.ok);
    assert_eq!(text_of(&degraded), "executed comu_type_text");
    assert!(!text_of(&degraded).contains("Turbo v2 Auto-Observe:"));
    assert_eq!(backend.observed_count("comu_get_window_state"), 2);
}

/// Turbo v2 `comu_run_steps` supports host-level wait steps (early match via
/// window snapshots), adds a settle buffer after dialog-risky shortcuts, and
/// performs exactly one Auto-Observe at batch end.
#[tokio::test]
async fn turbo_v2_run_steps_wait_early_hit_buffer_and_single_batch_observe() {
    use super::turbo::TURBO_AUTO_OBSERVE_HINT;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    enable_turbo(&policy).await;
    let tickets = ScriptedTickets::new([TicketOutcome::Answered(ConsentOption::AllowSession)]);
    let backend = FakeComuBackend::new(sample_windows());
    let host = DesktopComuHost::with_backend(
        backend.clone(),
        vec![],
        tickets,
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
    );

    let started = std::time::Instant::now();
    let batch = host
        .execute(
            "s1",
            "a1",
            "comu_run_steps",
            json!({
                "pid": 9001,
                "window_id": 200,
                "steps": [
                    { "tool": "wait", "args": { "title_contains": "calc", "timeout_ms": 5000 } },
                    { "tool": "comu_click", "args": { "x": 950.0, "y": 150.0 } },
                    { "tool": "comu_hotkey", "args": { "keys": ["ctrl", "s"] } },
                    { "tool": "comu_click", "args": { "x": 960.0, "y": 160.0 } }
                ]
            }),
        )
        .await;
    let elapsed = started.elapsed();
    assert!(batch.ok);
    let summary = batch.structured.as_ref().expect("batch summary");
    assert_eq!(summary["status"], "completed");
    assert_eq!(summary["steps"].as_array().unwrap().len(), 4);
    assert_eq!(summary["steps"][0]["tool"], "comu_wait");
    assert_eq!(summary["steps"][0]["ok"], true);
    assert!(!summary["steps"][0]["structured"]["matched_window_id"].is_null());
    // Early hit (snapshot already contains Calculator) instead of waiting 5s.
    assert!(elapsed < Duration::from_secs(2), "elapsed={elapsed:?}");
    // Ctrl+S followed by another step inserts a 200ms settle buffer.
    assert!(elapsed >= Duration::from_millis(190), "elapsed={elapsed:?}");
    let text = text_of(&batch);
    assert!(text.contains(TURBO_AUTO_OBSERVE_HINT));
    assert!(text.contains("- [0] Button \"Save\" [actions=[invoke]]"));
    // Exactly one Auto-Observe for the whole batch, not one per step.
    assert_eq!(backend.observed_count("comu_get_window_state"), 1);
    let observe_args = backend.last_args("comu_get_window_state").unwrap();
    assert_eq!(observe_args["window_id"], 200);
    assert_eq!(observe_args["pid"], 9001);
    assert_eq!(observe_args["include_screenshot"], false);
}

/// The screen-edge indicator shows while a session drives the computer and
/// goes away on turn end, Stop, and close.
#[tokio::test]
async fn screen_indicator_follows_driving_sessions() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let indicator = Arc::new(RecordingIndicator::default());
    let host = indicator_host(sample_windows(), policy, indicator.clone());
    host.name_agent("a1", "Claude");

    // Passive probes do not count as driving.
    assert!(host.execute("s1", "a1", "comu_list_windows", json!({})).await.ok);
    assert!(indicator.calls.lock().is_empty());

    assert!(host.execute("s1", "a1", "comu_click", calculator_click()).await.ok);
    host.turn_ended("s1");

    assert!(host.execute("s2", "a1", "comu_click", calculator_click()).await.ok);
    host.stop("s2");

    assert!(host.execute("s3", "a1", "comu_click", calculator_click()).await.ok);
    host.session_ended("s3");

    assert_eq!(
        *indicator.calls.lock(),
        vec![
            "show:Claude is using this computer",
            "hide",
            "show:Claude is using this computer",
            "hide",
            "show:Claude is using this computer",
            "hide",
        ]
    );
}

#[tokio::test]
async fn screen_indicator_respects_the_policy_toggle() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    policy
        .apply_app(
            &ComuCallerScope::App,
            0,
            &json!({ "op": "set_screen_indicator_enabled", "enabled": false }),
        )
        .await
        .unwrap();
    let indicator = Arc::new(RecordingIndicator::default());
    let host = indicator_host(sample_windows(), policy, indicator.clone());

    assert!(host.execute("s1", "a1", "comu_click", calculator_click()).await.ok);
    host.turn_ended("s1");
    assert!(indicator.calls.lock().is_empty());
}

/// The indicator covers every monitor and is click-through, so a desktop
/// click under it must not count as clicking Trellis. Trellis's main window and
/// targeting the indicator directly stay blocked.
#[tokio::test]
async fn self_guard_hit_test_skips_the_screen_indicator_window() {
    const OVERLAY_ID: i64 = 300;
    let mut windows = sample_windows();
    windows.push(WindowOwnerInfo {
        window_id: OVERLAY_ID,
        pid: i64::from(OWN_PID),
        app_name: "Trellis".to_string(),
        bundle_id: Some("com.trellis-studio.app".to_string()),
        bounds: Some([0.0, 0.0, 3000.0, 2000.0]),
    });
    let desktop_click = json!({ "x": 1500.0, "y": 900.0 });
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));

    // Without the indicator's ids the overlay blocks every desktop click.
    let unaware = indicator_host(
        windows.clone(),
        Arc::clone(&policy),
        Arc::new(RecordingIndicator::default()),
    );
    let out = unaware.execute("s1", "a1", "comu_click", desktop_click.clone()).await;
    assert_eq!(refusal_code(&out), Some("self_target_blocked"));

    let host = indicator_host(
        windows,
        policy,
        Arc::new(RecordingIndicator {
            ids: vec![OVERLAY_ID],
            ..RecordingIndicator::default()
        }),
    );
    let out = host.execute("s1", "a1", "comu_click", desktop_click).await;
    assert_ne!(refusal_code(&out), Some("self_target_blocked"));

    let main_window = host
        .execute("s1", "a1", "comu_click", json!({ "x": 200.0, "y": 200.0 }))
        .await;
    assert_eq!(refusal_code(&main_window), Some("self_target_blocked"));

    let overlay_by_id = host
        .execute(
            "s1",
            "a1",
            "comu_click",
            json!({ "window_id": OVERLAY_ID, "x": 10.0, "y": 10.0 }),
        )
        .await;
    assert_eq!(refusal_code(&overlay_by_id), Some("self_target_blocked"));
}

/// A `comu_run_steps` batch starts driving at its first acting step.
#[tokio::test]
async fn screen_indicator_ignores_read_only_batches() {
    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let indicator = Arc::new(RecordingIndicator::default());
    let host = indicator_host(sample_windows(), policy, indicator.clone());
    host.name_agent("a1", "Claude");

    let read_only = json!({ "steps": [{ "tool": "comu_list_windows", "args": {} }] });
    host.execute("s1", "a1", "comu_run_steps", read_only).await;
    host.execute("s1", "a1", "comu_run_steps", json!({ "steps": [] }))
        .await;
    // A read-only step that fails stops the batch before its acting step.
    let fails_first = json!({
        "steps": [
            { "tool": "comu_list_windows", "args": { "simulate_error": true } },
            { "tool": "comu_click", "args": calculator_click() }
        ]
    });
    host.execute("s1", "a1", "comu_run_steps", fails_first).await;
    assert!(indicator.calls.lock().is_empty());

    let acting = json!({
        "steps": [
            { "tool": "comu_list_windows", "args": {} },
            { "tool": "comu_click", "args": calculator_click() }
        ]
    });
    host.execute("s1", "a1", "comu_run_steps", acting).await;
    assert_eq!(
        *indicator.calls.lock(),
        vec!["show:Claude is using this computer"]
    );
}

#[test]
fn self_guard_blocks_trellis_identifiers() {
    for candidate in [
        "trellis-studio",
        "trellis-studio.exe",
        "Trellis.exe",
        "com.trellis-studio.app",
        "com.trellis-studio.app.dev",
    ] {
        let args = json!({ "name": candidate });
        assert!(
            super::self_guard::check_not_self_target(OWN_PID, "comu_launch_app", &args, &[], &[])
                .is_err(),
            "{candidate} must be recognised as Trellis itself"
        );
    }
    assert!(
        super::self_guard::check_not_self_target(
            OWN_PID,
            "comu_launch_app",
            &json!({ "name": "Calculator" }),
            &[],
            &[]
        )
        .is_ok()
    );
}

#[test]
fn allowed_apps_rejects_trellis_studio_identifiers() {
    for candidate in [
        "trellis-studio",
        "trellis-studio.exe",
        "com.trellis-studio.app",
    ] {
        assert!(
            super::policy::model::normalize_app_entry(candidate).is_err(),
            "{candidate} must not be addable to Allowed Apps"
        );
    }
}

/// Minimal native fast-engine fake for host-level routing/consent/self-guard tests.
#[cfg(windows)]
struct HostFastOps {
    windows: Mutex<Vec<super::fast_engine::FastWindowInfo>>,
    elements: Mutex<Vec<super::fast_engine::FastElement>>,
    calls: Mutex<Vec<String>>,
}

#[cfg(windows)]
impl HostFastOps {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            windows: Mutex::new(vec![
                super::fast_engine::FastWindowInfo {
                    hwnd: 100,
                    pid: OWN_PID,
                    title: "Trellis".to_string(),
                    rect: [10, 10, 800, 600],
                    is_foreground: false,
                },
                super::fast_engine::FastWindowInfo {
                    hwnd: 200,
                    pid: OTHER_PID as u32,
                    title: "Calculator".to_string(),
                    rect: [900, 100, 400, 500],
                    is_foreground: true,
                },
            ]),
            elements: Mutex::new(vec![super::fast_engine::FastElement {
                id: 1,
                hwnd: 200,
                pid: OTHER_PID as u32,
                window_title: "Calculator".to_string(),
                control_type: "Button".to_string(),
                name: "Save".to_string(),
                rect: [940, 160, 80, 30],
                cx: 980,
                cy: 175,
                enabled: true,
                focused: false,
            }]),
            calls: Mutex::new(Vec::new()),
        })
    }
}

#[cfg(windows)]
impl super::fast_engine::FastNativeOps for HostFastOps {
    fn list_windows(&self) -> Vec<super::fast_engine::FastWindowInfo> {
        self.windows.lock().clone()
    }

    fn window_info(&self, hwnd: u64) -> Option<super::fast_engine::FastWindowInfo> {
        self.windows.lock().iter().find(|w| w.hwnd == hwnd).cloned()
    }

    fn foreground_window(&self) -> Option<super::fast_engine::FastWindowInfo> {
        self.windows.lock().iter().find(|w| w.is_foreground).cloned()
    }

    fn observe_elements(
        &self,
        target_hwnd: Option<u64>,
        _max_depth: usize,
        _deadline: std::time::Instant,
    ) -> super::fast_engine::FastElementObservation {
        self.calls.lock().push("observe".to_string());
        super::fast_engine::FastElementObservation {
            elements: self.elements.lock().clone(),
            timed_out: false,
            target_hwnd,
            target_title: "Calculator".to_string(),
        }
    }

    fn capture_som(
        &self,
        _target_hwnd: Option<u64>,
        _elements: &[super::fast_engine::FastElement],
        _max_width: u32,
    ) -> Result<String, String> {
        Ok("iVBORw0KGgo=".to_string())
    }

    fn click(
        &self,
        x: i32,
        y: i32,
        _kind: super::fast_engine::FastClickKind,
    ) -> Result<(), String> {
        self.calls.lock().push(format!("click:{x},{y}"));
        Ok(())
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        self.calls.lock().push(format!("type:{text}"));
        Ok(())
    }

    fn hotkey(&self, combo: &str) -> Result<(), String> {
        self.calls.lock().push(format!("hotkey:{combo}"));
        Ok(())
    }

    fn key(&self, key: &str) -> Result<(), String> {
        self.calls.lock().push(format!("key:{key}"));
        Ok(())
    }

    fn move_window(
        &self,
        hwnd: u64,
        x: i32,
        y: i32,
        _width: Option<i32>,
        _height: Option<i32>,
    ) -> Result<(), String> {
        self.calls.lock().push(format!("move:{hwnd}:{x},{y}"));
        Ok(())
    }

    fn window_action(
        &self,
        request: &super::fast_engine::FastWindowRequest,
    ) -> Result<super::fast_engine::FastWindowResult, String> {
        self.calls.lock().push(format!("window:{}", request.action));
        Ok(super::fast_engine::FastWindowResult {
            hwnd: request.hwnd,
            title: Some("Calculator".to_string()),
            rect: Some([900, 100, 400, 500]),
        })
    }
}

/// Task 1: a full-access chat session inherits its permission into Comu: per-app,
/// foreground/desktop, and clipboard prompts are waived. The master switch, Stop,
/// and self_guard remain hard floors.
#[tokio::test]
async fn full_access_session_waives_comu_prompts_but_keeps_master_stop_and_self_guard() {
    use super::host::SessionFullAccessChecker;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([]);
    let backend = FakeComuBackend::new(sample_windows());
    let checker: SessionFullAccessChecker = Arc::new(|sid| sid == "full-s");
    let host = DesktopComuHost::with_backend_and_checker(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy.clone(),
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
        checker,
    );

    let foreground_click = json!({
        "window_id": 200,
        "pid": 9001,
        "x": 950.0,
        "y": 150.0,
        "delivery_mode": "foreground"
    });
    let click = host
        .execute("full-s", "a1", "comu_click", foreground_click.clone())
        .await;
    assert!(click.ok, "foreground/app prompts must be waived: {click:?}");
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 1);

    let clip = host
        .execute(
            "full-s",
            "a1",
            "comu_clipboard_read",
            json!({ "include_text": true }),
        )
        .await;
    assert!(clip.ok, "clipboard read prompt must be waived: {clip:?}");
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 2);

    // Hard floor 1: Comu global master switch off still blocks.
    policy
        .apply_app(
            &ComuCallerScope::App,
            0,
            &json!({ "op": "set_enabled", "enabled": false }),
        )
        .await
        .unwrap();
    let disabled = host
        .execute("full-s", "a1", "comu_click", foreground_click.clone())
        .await;
    assert!(!disabled.ok);
    assert_eq!(refusal_code(&disabled), Some("comu_disabled"));
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 2);

    // Re-enable, then hard floor 2: user Stop still wins.
    policy
        .apply_app(
            &ComuCallerScope::App,
            1,
            &json!({ "op": "set_enabled", "enabled": true }),
        )
        .await
        .unwrap();
    assert!(host.stop("full-s"));
    let stopped = host
        .execute("full-s", "a1", "comu_click", foreground_click.clone())
        .await;
    assert!(!stopped.ok);
    assert_eq!(refusal_code(&stopped), Some("stopped_by_user"));
    assert_eq!(backend.call_count(), 2);
    host.user_turn("full-s");

    // Hard floor 3: self_guard blocks targeting Trellis even in full access.
    let own_window = host
        .execute(
            "full-s",
            "a1",
            "comu_click",
            json!({ "window_id": 100, "x": 50.0, "y": 50.0 }),
        )
        .await;
    assert!(!own_window.ok);
    assert_eq!(refusal_code(&own_window), Some("self_target_blocked"));
    let desktop_on_self = host
        .execute("full-s", "a1", "comu_click", json!({ "x": 200.0, "y": 200.0 }))
        .await;
    assert_eq!(refusal_code(&desktop_on_self), Some("self_target_blocked"));
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 2);
}

/// Task 5: the Command Code `bypass` mode id reaches the shared access
/// registry as full access, so Comu consent is waived without a prompt.
#[tokio::test]
async fn bypass_mode_registry_session_waives_comu_consent_without_prompt() {
    use super::host::SessionFullAccessChecker;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([]);
    let backend = FakeComuBackend::new(sample_windows());
    let registry = Arc::new(crate::acp::session::SessionAccessRegistry::default());
    // The driver's permission authority is the sole writer: observing the
    // verified native `bypass` mode mirrors confirmed full access into the
    // shared registry the Comu consent checker reads.
    let mut driver = crate::acp::session::DriverState::new_with_access(Arc::clone(&registry));
    driver.set_session_mode("bypass-s", "bypass");
    let registry_for_checker = Arc::clone(&registry);
    let checker: SessionFullAccessChecker =
        Arc::new(move |sid| registry_for_checker.has_full_access(sid));
    assert!(registry.has_full_access("bypass-s"));
    let host = DesktopComuHost::with_backend_and_checker(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
        checker,
    );

    let click = host
        .execute(
            "bypass-s",
            "a1",
            "comu_click",
            json!({
                "window_id": 200,
                "pid": 9001,
                "x": 950.0,
                "y": 150.0,
                "delivery_mode": "foreground"
            }),
        )
        .await;
    assert!(click.ok, "bypass mode must waive Comu consent: {click:?}");
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 1);
}

/// Task 1 item 4: a normal (non-full-access) session keeps the classic Comu
/// foreground/desktop + per-app + clipboard prompt flow and session grants.
#[tokio::test]
async fn non_full_access_session_still_prompts_and_caches_grants() {
    use super::host::SessionFullAccessChecker;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    let tickets = ScriptedTickets::new([
        TicketOutcome::Answered(ConsentOption::AllowSession),
        TicketOutcome::Answered(ConsentOption::AllowSession),
        TicketOutcome::Answered(ConsentOption::AllowSession),
    ]);
    let backend = FakeComuBackend::new(sample_windows());
    let checker: SessionFullAccessChecker = Arc::new(|_| false);
    let host = DesktopComuHost::with_backend_and_checker(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
        checker,
    );

    let click = json!({
        "window_id": 200,
        "pid": 9001,
        "x": 950.0,
        "y": 150.0,
        "delivery_mode": "foreground"
    });
    let first = host.execute("s1", "a1", "comu_click", click.clone()).await;
    assert!(first.ok);
    // One foreground/desktop prompt + one per-app prompt.
    assert_eq!(tickets.prompt_count(), 2);

    let clip = host
        .execute(
            "s1",
            "a1",
            "comu_clipboard_read",
            json!({ "include_text": true }),
        )
        .await;
    assert!(clip.ok);
    // Clipboard read still asks in non-full-access mode.
    assert_eq!(tickets.prompt_count(), 3);

    let second = host.execute("s1", "a1", "comu_click", click).await;
    assert!(second.ok);
    // Same session reuses the cached foreground + app grants: no extra prompts.
    assert_eq!(tickets.prompt_count(), 3);
    assert_eq!(backend.call_count(), 3);
}

/// Task 2: with turbo_mode=true the host advertises/routes the 3 native fast
/// tools (old tools stay compatible), honours full access, self_guard, and Stop,
/// while turbo_mode=false keeps the classic tool set and rejects fast tools.
/// The native fast engine is Windows-only.
#[cfg(windows)]
#[tokio::test]
async fn turbo_mode_routes_fast_tools_and_keeps_isolation_consent_and_guards() {
    use super::fast_engine::FastEngine;
    use super::host::SessionFullAccessChecker;

    let dir = TempDir::new().unwrap();
    let policy = Arc::new(ComuPolicyService::new(dir.path().to_path_buf(), vec![]));
    enable_turbo(&policy).await;
    let tickets = ScriptedTickets::new([]);
    let backend = FakeComuBackend::new(sample_windows());
    let fast_ops = HostFastOps::new();
    let fast = FastEngine::with_ops(fast_ops.clone(), OWN_PID);
    let checker: SessionFullAccessChecker = Arc::new(|sid| sid == "full-s");
    let host = DesktopComuHost::with_backend_and_fast(
        backend.clone(),
        vec![],
        tickets.clone(),
        policy.clone(),
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
        checker,
        fast,
    );

    // Tool definitions are the 3 minimal fast tools.
    let defs = host.tool_definitions();
    let names: Vec<&str> = defs.iter().filter_map(|d| d["name"].as_str()).collect();
    assert_eq!(
        names,
        vec![
            super::fast_engine::FAST_TOOL_OBSERVE,
            super::fast_engine::FAST_TOOL_BATCH,
            super::fast_engine::FAST_TOOL_WINDOW
        ]
    );

    // Fast observe routes to the native engine, not the legacy backend, and
    // inherits full access with zero prompts.
    let observed = host
        .execute("full-s", "a1", "comu_fast_observe", json!({}))
        .await;
    assert!(observed.ok, "fast observe failed: {observed:?}");
    assert!(text_of(&observed).contains("windows (2):"));
    assert!(text_of(&observed).contains("- [1] Button \"Save\""));
    assert_eq!(tickets.prompt_count(), 0);
    assert_eq!(backend.call_count(), 0);

    let batched = host
        .execute(
            "full-s",
            "a1",
            "comu_fast_batch",
            json!({
                "steps": [
                    { "type": "click", "element": 1 },
                    { "type": "type", "text": "42" },
                    { "type": "hotkey", "hotkey": "ctrl+s" },
                    { "type": "key", "key": "enter" }
                ]
            }),
        )
        .await;
    assert!(batched.ok, "fast batch failed: {batched:?}");
    assert!(fast_ops
        .calls
        .lock()
        .contains(&"click:980,175".to_string()));
    assert!(fast_ops.calls.lock().contains(&"type:42".to_string()));
    assert!(fast_ops.calls.lock().contains(&"hotkey:ctrl+s".to_string()));
    assert!(fast_ops.calls.lock().contains(&"key:enter".to_string()));
    assert!(text_of(&batched).contains(super::fast_engine::FAST_AUTO_OBSERVE_HINT));

    let windowed = host
        .execute(
            "full-s",
            "a1",
            "comu_fast_window",
            json!({ "action": "move", "title_contains": "Calculator", "x": 10, "y": 20 }),
        )
        .await;
    assert!(windowed.ok, "fast window failed: {windowed:?}");
    assert!(fast_ops
        .calls
        .lock()
        .contains(&"move:200:10,20".to_string()));

    // self_guard hard floor applies to all 3 fast tools.
    let own_observe = host
        .execute(
            "full-s",
            "a1",
            "comu_fast_observe",
            json!({ "window_hwnd": 100 }),
        )
        .await;
    assert_eq!(refusal_code(&own_observe), Some("self_target_blocked"));
    let own_click = host
        .execute(
            "full-s",
            "a1",
            "comu_fast_batch",
            json!({ "steps": [{ "type": "click", "x": 200, "y": 200 }] }),
        )
        .await;
    assert_eq!(refusal_code(&own_click), Some("self_target_blocked"));
    let own_close = host
        .execute(
            "full-s",
            "a1",
            "comu_fast_window",
            json!({ "action": "close", "hwnd": 100 }),
        )
        .await;
    assert_eq!(refusal_code(&own_close), Some("self_target_blocked"));
    let self_launch = host
        .execute(
            "full-s",
            "a1",
            "comu_fast_window",
            json!({ "action": "launch", "path": "trellis.exe" }),
        )
        .await;
    assert_eq!(refusal_code(&self_launch), Some("self_target_blocked"));

    // Stop hard floor applies to fast tools too.
    assert!(host.stop("full-s"));
    let stopped = host
        .execute("full-s", "a1", "comu_fast_observe", json!({}))
        .await;
    assert_eq!(refusal_code(&stopped), Some("stopped_by_user"));
    host.user_turn("full-s");

    // Non-full-access session still prompts for fast observe targeting an app.
    let tickets2 = ScriptedTickets::new([
        TicketOutcome::Answered(ConsentOption::AllowSession),
        TicketOutcome::Answered(ConsentOption::AllowSession),
    ]);
    let fast2 = FastEngine::with_ops(HostFastOps::new(), OWN_PID);
    let host2 = DesktopComuHost::with_backend_and_fast(
        FakeComuBackend::new(sample_windows()),
        vec![],
        tickets2.clone(),
        Arc::clone(&policy),
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
        Arc::new(|_| false),
        fast2,
    );
    let prompted = host2
        .execute(
            "s1",
            "a1",
            "comu_fast_observe",
            json!({ "window_hwnd": 200 }),
        )
        .await;
    assert!(prompted.ok, "non-full fast observe failed: {prompted:?}");
    // Foreground/desktop prompt + Calculator per-app prompt.
    assert_eq!(tickets2.prompt_count(), 2);

    // turbo_mode=false: classic definitions, legacy tools unchanged, fast tools
    // rejected (even for a full-access session).
    let dir_off = TempDir::new().unwrap();
    let policy_off = Arc::new(ComuPolicyService::new(dir_off.path().to_path_buf(), vec![]));
    let backend_off = FakeComuBackend::new(sample_windows());
    let tickets_off = ScriptedTickets::new([]);
    let host_off = DesktopComuHost::with_backend_and_fast(
        backend_off.clone(),
        vec![],
        tickets_off.clone(),
        policy_off,
        Arc::new(|_| "proj-1".to_string()),
        OWN_PID,
        Arc::new(|_| true),
        FastEngine::with_ops(HostFastOps::new(), OWN_PID),
    );
    assert_eq!(
        host_off.tool_definitions().len(),
        super::COMU_TOOL_PAIRS.len()
    );
    let rejected = host_off
        .execute("s1", "a1", "comu_fast_observe", json!({}))
        .await;
    assert!(!rejected.ok);
    assert_eq!(refusal_code(&rejected), Some("turbo_disabled"));
    let legacy = host_off
        .execute("s1", "a1", "comu_click", calculator_click())
        .await;
    assert!(legacy.ok);
    assert_eq!(text_of(&legacy), "executed comu_click");
    assert_eq!(backend_off.call_count(), 1);
    assert_eq!(tickets_off.prompt_count(), 0);
}

mod review;
