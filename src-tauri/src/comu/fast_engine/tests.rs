use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::json;
use troupe_comu_engine::ComuContentBlock;

use super::*;
use crate::comu::stop::ComuStopRegistry;

const OWN_PID: u32 = 4242;
const CALC_PID: u32 = 9001;
const CALC_HWND: u64 = 200;

type RecordedMove = (u64, i32, i32, Option<i32>, Option<i32>);

struct FakeFastOps {
    windows: Mutex<Vec<FastWindowInfo>>,
    pending_window: Mutex<Option<(usize, FastWindowInfo)>>,
    list_calls: AtomicUsize,
    elements: Mutex<Vec<FastElement>>,
    foreground: Mutex<Option<FastWindowInfo>>,
    calls: Mutex<Vec<String>>,
    moves: Mutex<Vec<RecordedMove>>,
    window_actions: Mutex<Vec<FastWindowRequest>>,
    block_observations: AtomicBool,
    observe_gate: (std::sync::Mutex<bool>, std::sync::Condvar),
    capture_requests: AtomicUsize,
}

impl FakeFastOps {
    fn new(windows: Vec<FastWindowInfo>) -> Arc<Self> {
        Arc::new(Self {
            windows: Mutex::new(windows),
            pending_window: Mutex::new(None),
            list_calls: AtomicUsize::new(0),
            elements: Mutex::new(Vec::new()),
            foreground: Mutex::new(None),
            calls: Mutex::new(Vec::new()),
            moves: Mutex::new(Vec::new()),
            window_actions: Mutex::new(Vec::new()),
            block_observations: AtomicBool::new(false),
            observe_gate: (std::sync::Mutex::new(false), std::sync::Condvar::new()),
            capture_requests: AtomicUsize::new(0),
        })
    }

    fn record(&self, call: &str) {
        self.calls.lock().push(call.to_string());
    }

    fn block_observe(&self) {
        self.block_observations.store(true, Ordering::SeqCst);
    }

    fn release_observe(&self) {
        *self
            .observe_gate
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = true;
        self.observe_gate.1.notify_all();
        self.block_observations.store(false, Ordering::SeqCst);
    }
}

impl FastNativeOps for FakeFastOps {
    fn list_windows(&self) -> Vec<FastWindowInfo> {
        let n = self.list_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let pending = self.pending_window.lock().clone();
        if let Some((after, window)) = pending {
            if n >= after {
                self.windows.lock().push(window);
                *self.pending_window.lock() = None;
            }
        }
        self.windows.lock().clone()
    }

    fn window_info(&self, hwnd: u64) -> Option<FastWindowInfo> {
        self.windows
            .lock()
            .iter()
            .find(|w| w.hwnd == hwnd)
            .cloned()
            .or_else(|| {
                self.pending_window
                    .lock()
                    .as_ref()
                    .map(|(_, w)| w)
                    .filter(|w| w.hwnd == hwnd)
                    .cloned()
            })
    }

    fn foreground_window(&self) -> Option<FastWindowInfo> {
        self.foreground.lock().clone()
    }

    fn observe_elements(
        &self,
        target_hwnd: Option<u64>,
        _max_depth: usize,
        deadline: Instant,
    ) -> FastElementObservation {
        self.record("observe");
        if self.block_observations.load(Ordering::SeqCst) {
            let guard = self
                .observe_gate
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _ = self.observe_gate.1.wait_timeout_while(
                guard,
                Duration::from_secs(5),
                |released: &mut bool| !*released,
            );
            return FastElementObservation {
                elements: Vec::new(),
                timed_out: true,
                target_hwnd,
                target_title: String::new(),
            };
        }
        if Instant::now() >= deadline {
            return FastElementObservation {
                elements: Vec::new(),
                timed_out: true,
                target_hwnd,
                ..FastElementObservation::default()
            };
        }
        let elements = self.elements.lock().clone();
        FastElementObservation {
            elements,
            timed_out: false,
            target_hwnd,
            target_title: "Untitled - Notepad".to_string(),
        }
    }

    fn capture_som(
        &self,
        _target_hwnd: Option<u64>,
        _elements: &[FastElement],
        _max_width: u32,
    ) -> Result<String, String> {
        self.capture_requests.fetch_add(1, Ordering::SeqCst);
        Ok("iVBORw0KGgo=".to_string())
    }

    fn click(&self, x: i32, y: i32, kind: FastClickKind) -> Result<(), String> {
        self.record(&format!("click:{kind:?}:{x},{y}"));
        Ok(())
    }

    fn type_text(&self, text: &str) -> Result<(), String> {
        self.record(&format!("type:{text}"));
        Ok(())
    }

    fn hotkey(&self, combo: &str) -> Result<(), String> {
        self.record(&format!("hotkey:{combo}"));
        Ok(())
    }

    fn key(&self, key: &str) -> Result<(), String> {
        self.record(&format!("key:{key}"));
        Ok(())
    }

    fn move_window(
        &self,
        hwnd: u64,
        x: i32,
        y: i32,
        width: Option<i32>,
        height: Option<i32>,
    ) -> Result<(), String> {
        self.record(&format!("move:{hwnd}:{x},{y}"));
        self.moves.lock().push((hwnd, x, y, width, height));
        Ok(())
    }

    fn window_action(&self, request: &FastWindowRequest) -> Result<FastWindowResult, String> {
        self.record(&format!("window:{}", request.action));
        self.window_actions.lock().push(request.clone());
        Ok(FastWindowResult {
            hwnd: request.hwnd,
            title: Some("Untitled - Notepad".to_string()),
            rect: Some([100, 100, 800, 600]),
        })
    }
}

fn calc_window() -> FastWindowInfo {
    FastWindowInfo {
        hwnd: CALC_HWND,
        pid: CALC_PID,
        title: "Calculator".to_string(),
        rect: [900, 100, 400, 500],
        is_foreground: true,
    }
}

fn trellis_window() -> FastWindowInfo {
    FastWindowInfo {
        hwnd: 100,
        pid: OWN_PID,
        title: "Trellis".to_string(),
        rect: [10, 10, 800, 600],
        is_foreground: false,
    }
}

fn sample_element(id: usize) -> FastElement {
    FastElement {
        id,
        hwnd: CALC_HWND,
        pid: CALC_PID,
        window_title: "Calculator".to_string(),
        control_type: "Button".to_string(),
        name: "Save".to_string(),
        rect: [940, 160, 80, 30],
        cx: 980,
        cy: 175,
        enabled: true,
        focused: false,
    }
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

fn has_image(out: &ComuCallOutput) -> bool {
    out.blocks
        .iter()
        .any(|block| matches!(block, ComuContentBlock::Image { .. }))
}

#[test]
fn fast_tool_definitions_are_three_minimal_self_contained_schemas() {
    let defs = tool_definitions();
    assert_eq!(defs.len(), 3);
    let names: Vec<&str> = defs.iter().filter_map(|d| d["name"].as_str()).collect();
    assert_eq!(
        names,
        vec![FAST_TOOL_OBSERVE, FAST_TOOL_BATCH, FAST_TOOL_WINDOW]
    );
    for def in &defs {
        let description = def["description"].as_str().unwrap();
        assert!(
            description.len() > 20,
            "fast schema needs a useful description"
        );
    }
    assert!(defs[0]["description"]
        .as_str()
        .unwrap()
        .contains("Self-contained"));
    let batch = &defs[1];
    assert_eq!(batch["inputSchema"]["required"], json!(["steps"]));
    let steps = &batch["inputSchema"]["properties"]["steps"];
    assert_eq!(steps["type"], "array");
    assert_eq!(steps["items"]["type"], "object");
    assert_eq!(
        steps["items"]["properties"]["type"]["enum"]
            .as_array()
            .unwrap()
            .len(),
        9
    );
    // The batch schema must survive the strict MCP parser (typed array items).
    let parsed = crate::acp::host_mcp::comu_tools::parse_tool_definitions(defs);
    assert_eq!(parsed.len(), 3);
}

#[tokio::test]
async fn observe_caches_numbered_elements_and_uses_them_for_element_clicks() {
    let ops = FakeFastOps::new(vec![trellis_window(), calc_window()]);
    ops.elements.lock().push(sample_element(1));
    ops.elements.lock().push(sample_element(2));
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    let out = engine
        .call_tool("s1", FAST_TOOL_OBSERVE, json!({}), &mut stop)
        .await
        .expect("observe output");
    assert!(out.ok);
    assert!(!has_image(&out), "tree non-empty and include_image=false");
    let text = text_of(&out);
    assert!(text.contains("windows (2):"));
    assert!(text.contains("hwnd=200"));
    assert!(text.contains("- [1] Button \"Save\" rect=(940,160,80,30) center=(980,175)"));
    assert!(text.contains("- [2] Button \"Save\""));
    assert_eq!(
        out.structured.as_ref().unwrap()["elements"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(out.structured.as_ref().unwrap()["timed_out"], false);

    // Batch click by element id resolves the cached center point.
    let batch = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({ "steps": [{ "type": "click", "element": 2 }], "observe_after": false }),
            &mut stop,
        )
        .await
        .expect("batch output");
    assert!(batch.ok);
    assert!(ops
        .calls
        .lock()
        .contains(&"click:Single:980,175".to_string()));
    assert!(text_of(&batch).contains("\"auto_observed\":false"));
}

#[tokio::test]
async fn observe_include_image_and_empty_tree_fallback_attach_png() {
    let ops = FakeFastOps::new(vec![calc_window()]);
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    // Explicit include_image=true.
    let with_image = engine
        .call_tool(
            "s1",
            FAST_TOOL_OBSERVE,
            json!({ "include_image": true, "title_contains": "calc" }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(with_image.ok);
    assert!(has_image(&with_image));
    let fallback = engine
        .call_tool("s1", FAST_TOOL_OBSERVE, json!({}), &mut stop)
        .await
        .unwrap();
    // Empty UIA tree auto-enables the SoM screenshot fallback.
    assert!(fallback.ok);
    assert!(has_image(&fallback));
    assert_eq!(ops.capture_requests.load(Ordering::SeqCst), 2);
    assert!(text_of(&fallback).contains("screenshot fallback included"));
}

#[tokio::test]
async fn batch_wait_window_polls_and_returns_early_when_window_appears() {
    let ops = FakeFastOps::new(vec![trellis_window()]);
    // The modal window appears only on the 2nd EnumWindows poll (100ms poll interval).
    *ops.pending_window.lock() = Some((
        2,
        FastWindowInfo {
            hwnd: 42,
            pid: 7777,
            title: "Untitled - Notepad".to_string(),
            rect: [50, 60, 900, 600],
            is_foreground: true,
        },
    ));
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    let started = Instant::now();
    let out = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({
                "steps": [
                    { "type": "wait_window", "title_contains": "notepad", "timeout_ms": 5000 }
                ]
            }),
            &mut stop,
        )
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert!(out.ok, "batch failed: {}", text_of(&out));
    // Poll interval 100ms: early hit on the second poll (~100ms), never 5s.
    assert!(elapsed < Duration::from_secs(2), "elapsed={elapsed:?}");
    let steps = out.structured.as_ref().unwrap()["steps"]
        .as_array()
        .unwrap();
    assert_eq!(steps[0]["ok"], true);
    assert_eq!(steps[0]["matched_hwnd"], 42);
    assert_eq!(steps[0]["matched_title"], "Untitled - Notepad");
    // Default observe_after=true attached the lightweight text receipt.
    let text = text_of(&out);
    assert!(text.contains(FAST_AUTO_OBSERVE_HINT));
    assert!(text.contains("Untitled - Notepad"));
}

#[tokio::test]
async fn batch_wait_window_times_out_and_honours_short_fake_timeout_fail() {
    let ops = FakeFastOps::new(vec![trellis_window()]);
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();
    let started = Instant::now();
    let out = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({
                "steps": [
                    { "type": "wait_window", "title_contains": "never-appears", "timeout_ms": 50 }
                ]
            }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(!out.ok);
    assert!(started.elapsed() < Duration::from_secs(2));
    let steps = out.structured.as_ref().unwrap()["steps"]
        .as_array()
        .unwrap();
    assert_eq!(steps[0]["ok"], false);
    assert!(steps[0]["error"]
        .as_str()
        .unwrap()
        .contains("wait_window timed out"));
    // Failed batch gets no auto-observe receipt.
    assert!(!text_of(&out).contains(FAST_AUTO_OBSERVE_HINT));
}

#[tokio::test]
async fn batch_move_window_uses_native_setwindowpos_path_and_resolves_hwnd() {
    let ops = FakeFastOps::new(vec![
        trellis_window(),
        FastWindowInfo {
            hwnd: 42,
            pid: 7777,
            title: "Untitled - Notepad".to_string(),
            rect: [50, 60, 900, 600],
            is_foreground: true,
        },
    ]);
    ops.elements.lock().push(sample_element(1));
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    let out = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({
                "steps": [
                    { "type": "move_window", "title_contains": "notepad", "x": 120, "y": 140, "width": 1024, "height": 720 }
                ]
            }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(out.ok, "batch failed: {}", text_of(&out));
    assert_eq!(
        ops.moves.lock().as_slice(),
        &[(42, 120, 140, Some(1024), Some(720))]
    );
    let steps = out.structured.as_ref().unwrap()["steps"]
        .as_array()
        .unwrap();
    assert_eq!(steps[0]["hwnd"], 42);
    assert_eq!(steps[0]["ok"], true);
    // move_window followed by the default lightweight observe receipt.
    let text = text_of(&out);
    assert!(text.contains(FAST_AUTO_OBSERVE_HINT));
    assert!(text.contains("- [1] Button \"Save\""));
}

#[tokio::test]
async fn batch_auto_observe_hard_timeout_800ms_skips_receipt_silently() {
    let ops = FakeFastOps::new(vec![calc_window()]);
    ops.block_observe();
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    let started = Instant::now();
    let out = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({ "steps": [{ "type": "type", "text": "hello" }] }),
            &mut stop,
        )
        .await
        .unwrap();
    let elapsed = started.elapsed();
    ops.release_observe();
    assert!(out.ok, "action result must stay ok when observe times out");
    assert!(
        elapsed >= Duration::from_millis(800) && elapsed < Duration::from_millis(1800),
        "800ms cap expected, elapsed={elapsed:?}"
    );
    assert_eq!(out.structured.as_ref().unwrap()["auto_observed"], false);
    assert!(!text_of(&out).contains(FAST_AUTO_OBSERVE_HINT));
    assert!(ops.calls.lock().contains(&"type:hello".to_string()));
}

#[tokio::test]
async fn batch_self_guard_blocks_typing_into_trellis_foreground_and_window_actions() {
    let ops = FakeFastOps::new(vec![trellis_window(), calc_window()]);
    *ops.foreground.lock() = Some(trellis_window());
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    // Typing while Trellis is foreground is blocked.
    let out = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({ "steps": [{ "type": "type", "text": "rm -rf" }], "observe_after": false }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(!out.ok);
    let step = &out.structured.as_ref().unwrap()["steps"][0];
    assert!(step["error"]
        .as_str()
        .unwrap()
        .contains("self_target_blocked"));
    assert!(!ops.calls.lock().iter().any(|c| c.starts_with("type:")));

    // Clicking a coordinate inside Trellis's window is blocked at runtime too.
    let click_out = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({ "steps": [{ "type": "click", "x": 200, "y": 200 }], "observe_after": false }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(!click_out.ok);
    assert!(click_out
        .structured
        .as_ref()
        .unwrap()
        .to_string()
        .contains("self_target_blocked"));

    // Window actions on Trellis's own hwnd/pid are blocked.
    let close = engine
        .call_tool(
            "s1",
            FAST_TOOL_WINDOW,
            json!({ "action": "close", "hwnd": 100 }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(!close.ok);
    assert_eq!(
        close.structured.as_ref().unwrap().pointer("/refusal/code"),
        Some(&json!("self_target_blocked"))
    );
    let focus = engine
        .call_tool(
            "s1",
            FAST_TOOL_WINDOW,
            json!({ "action": "focus", "title_contains": "Trellis" }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(!focus.ok);
    // Nothing reached the window_action primitive.
    assert!(ops.window_actions.lock().is_empty());
}

#[tokio::test]
async fn fast_window_launch_focus_move_close_and_stop_cancel() {
    let ops = FakeFastOps::new(vec![
        trellis_window(),
        FastWindowInfo {
            hwnd: 42,
            pid: 7777,
            title: "Untitled - Notepad".to_string(),
            rect: [50, 60, 900, 600],
            is_foreground: true,
        },
    ]);
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();

    let launch = engine
        .call_tool(
            "s1",
            FAST_TOOL_WINDOW,
            json!({ "action": "launch", "path": "notepad.exe" }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(launch.ok, "{}", text_of(&launch));
    {
        let actions = ops.window_actions.lock();
        assert_eq!(actions[0].action, "launch");
        assert_eq!(actions[0].launch_path.as_deref(), Some("notepad.exe"));
    }

    let move_out = engine
        .call_tool(
            "s1",
            FAST_TOOL_WINDOW,
            json!({ "action": "move", "title_contains": "notepad", "x": 5, "y": 6, "width": 700 }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(move_out.ok, "{}", text_of(&move_out));
    assert_eq!(ops.moves.lock().as_slice(), &[(42, 5, 6, Some(700), None)]);
    // Auto observe receipt attached after the window action.
    assert!(text_of(&move_out).contains(FAST_AUTO_OBSERVE_HINT));

    // Launching Trellis itself fails closed without touching the native op.
    let self_launch = engine
        .call_tool(
            "s1",
            FAST_TOOL_WINDOW,
            json!({ "action": "launch", "path": "C:\\Program Files\\Trellis\\trellis.exe" }),
            &mut stop,
        )
        .await
        .unwrap();
    assert!(!self_launch.ok);
    assert!(ops
        .window_actions
        .lock()
        .iter()
        .all(|req| req.action != "launch"
            || req.launch_path.as_deref() != Some("C:\\Program Files\\Trellis\\trellis.exe")));

    // Stop cancels a batch wait immediately and produces no result.
    registry.stop("s1");
    let cancelled = engine
        .call_tool(
            "s1",
            FAST_TOOL_BATCH,
            json!({ "steps": [{ "type": "wait_ms", "ms": 5000 }] }),
            &mut stop,
        )
        .await;
    assert!(cancelled.is_none());
}

#[tokio::test]
async fn observe_hard_timeout_1500ms_returns_partial_and_never_hangs() {
    let ops = FakeFastOps::new(vec![calc_window()]);
    ops.block_observe();
    let engine = FastEngine::with_ops(ops.clone(), OWN_PID);
    let registry = ComuStopRegistry::new(vec![]);
    let mut stop = registry.admit("s1").unwrap();
    let started = Instant::now();
    let out = engine
        .call_tool("s1", FAST_TOOL_OBSERVE, json!({}), &mut stop)
        .await
        .unwrap();
    let elapsed = started.elapsed();
    ops.release_observe();
    assert!(out.ok);
    assert!(
        elapsed >= Duration::from_millis(1_500) && elapsed < Duration::from_millis(2_500),
        "1.5s hard timeout expected, elapsed={elapsed:?}"
    );
    assert_eq!(out.structured.as_ref().unwrap()["timed_out"], true);
    assert_eq!(out.structured.as_ref().unwrap()["status"], "partial");
}
