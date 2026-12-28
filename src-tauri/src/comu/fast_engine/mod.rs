//! Turbo v3 fast desktop driving engine (Windows-native, 3 tools).
//!
//! Only routed when the app policy's experimental `turbo_mode == true`. When the
//! switch is off the host never touches this module and the classic
//! `troupe-comu-engine` path stays byte-for-byte unchanged.
//!
//! Three self-contained tools replace the long classic tool list + guide turn:
//!   * `comu_fast_observe` — 1.5s-capped shallow UIA tree with cached `[N]` ids,
//!     visible-window table, and optional SoM screenshot fallback.
//!   * `comu_fast_batch` — instant Win32 click/type/hotkey/key + wait/move
//!     steps, followed by one 800ms-capped lightweight observe receipt.
//!   * `comu_fast_window` — 1ms Win32 launch/focus/move/close + auto observe.

pub mod ops;
#[cfg(any(windows, test))]
mod som;
#[cfg(windows)]
mod windows;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use tokio::sync::Mutex as AsyncMutex;
use troupe_comu_engine::{ComuCallOutput, ComuContentBlock};

pub use ops::{
    is_fast_tool, FastClickKind, FastElement, FastElementObservation, FastNativeOps,
    FastWindowInfo, FastWindowRequest, FastWindowResult, FAST_AUTO_OBSERVE_TIMEOUT_MS,
    FAST_AUTO_OBSERVE_WAIT_MS, FAST_MAX_DEPTH, FAST_MAX_ELEMENTS, FAST_OBSERVE_TIMEOUT_MS,
    FAST_TOOL_BATCH, FAST_TOOL_OBSERVE, FAST_TOOL_WINDOW, FAST_WAIT_MAX_MS,
    FAST_WAIT_POLL_INTERVAL_MS,
};

use super::self_guard::{is_self_identifier_in, is_self_name};
use super::stop::ComuStopToken;

/// Marker + guidance prepended to the single lightweight post-action observe.
pub const FAST_AUTO_OBSERVE_HINT: &str = "[Fast Auto-Observe — controls above are numbered; act directly on them or batch the next steps. Only call comu_fast_observe for a screenshot or a fresh target.]";

/// Small self-contained schema set advertised when Turbo v3 is on.
#[must_use]
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": FAST_TOOL_OBSERVE,
            "description": "Fast shallow UI Automation observe (hard 1.5s cap, depth<=6). Returns all visible top-level windows (hwnd/pid/title/rect/foreground) and interactive/text elements numbered [1][2]... with center coordinates. Cached per session for comu_fast_batch element clicks. Set include_image=true (or when the UIA tree is empty, automatically) to get a <=1024px PNG with numbered boxes. Self-contained: do not call comu_guide first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "window_hwnd": { "type": "integer", "description": "Optional target window HWND (decimal)." },
                    "title_contains": { "type": "string", "description": "Optional window title substring; first visible match is targeted." },
                    "include_image": { "type": "boolean", "description": "Capture a screenshot with numbered SoM boxes (auto-enabled when UIA returns no elements)." }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": FAST_TOOL_BATCH,
            "description": "Execute desktop steps at full native speed (no cursor animation). Steps: click/double_click/right_click {element?: number, x?: number, y?: number}; type {text}; hotkey {hotkey: \"ctrl+a\"|\"alt+f4\"}; key {key: \"enter\"|\"escape\"|\"tab\"|\"end\"}; wait_ms {ms<=5000}; wait_window {title_contains, timeout_ms<=5000} (100ms poll, returns as soon as the window appears); move_window {hwnd?|title_contains?, x, y, width?, height?} (1ms SetWindowPos). Default observe_after=true automatically appends one lightweight text observe (800ms hard timeout, silently skipped on timeout). Prefer one batch for the whole multi-step task.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "observe_after": { "type": "boolean", "description": "Append one lightweight text observe after the batch. Default true." },
                    "stop_on_error": { "type": "boolean", "description": "Stop at the first failed step. Default true." },
                    "window_hwnd": { "type": "integer", "description": "Optional default target window HWND for window-targeted steps." },
                    "title_contains": { "type": "string", "description": "Optional default window title filter for window-targeted steps." },
                    "steps": {
                        "type": "array",
                        "description": "Steps executed in order.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "type": {
                                    "type": "string",
                                    "enum": ["click", "double_click", "right_click", "type", "hotkey", "key", "wait_ms", "wait_window", "move_window"]
                                },
                                "element": { "type": "integer", "description": "1-based element id from the last comu_fast_observe." },
                                "x": { "type": "number" },
                                "y": { "type": "number" },
                                "text": { "type": "string" },
                                "hotkey": { "type": "string" },
                                "keys": { "type": "array", "items": { "type": "string" } },
                                "key": { "type": "string" },
                                "ms": { "type": "integer", "description": "wait_ms duration, capped at 5000." },
                                "title_contains": { "type": "string" },
                                "timeout_ms": { "type": "integer", "description": "wait_window timeout, capped at 5000. Default 5000." },
                                "hwnd": { "type": "integer" },
                                "window_hwnd": { "type": "integer" },
                                "width": { "type": "integer" },
                                "height": { "type": "integer" }
                            },
                            "required": ["type"]
                        }
                    }
                },
                "required": ["steps"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": FAST_TOOL_WINDOW,
            "description": "Instant Win32 window primitive (1ms, no dragging). Actions: launch {path?|exe?|command?|aumid?|name?, args?}; focus {hwnd?|title_contains?}; move {hwnd?|title_contains?, x, y, width?, height?}; close {hwnd?|title_contains?} (WM_CLOSE). Automatically appends one lightweight text observe (800ms hard timeout, silently skipped on timeout).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["launch", "focus", "move", "close"] },
                    "hwnd": { "type": "integer" },
                    "window_hwnd": { "type": "integer" },
                    "title_contains": { "type": "string" },
                    "path": { "type": "string", "description": "Executable path or command for launch." },
                    "exe": { "type": "string" },
                    "command": { "type": "string" },
                    "name": { "type": "string" },
                    "aumid": { "type": "string", "description": "AppUserModelID for launch (shell:AppsFolder)." },
                    "args": { "type": "string", "description": "Optional launch arguments string." },
                    "x": { "type": "integer" },
                    "y": { "type": "integer" },
                    "width": { "type": "integer" },
                    "height": { "type": "integer" }
                },
                "required": ["action"],
                "additionalProperties": false
            }
        }),
    ]
}

#[derive(Debug, Clone, Default)]
struct FastElementMap {
    elements: Vec<FastElement>,
}

impl FastElementMap {
    fn get(&self, id: i64) -> Option<&FastElement> {
        if id <= 0 {
            return None;
        }
        self.elements.get((id as usize).saturating_sub(1))
    }
}

/// Turbo v3 engine with per-session `FastElementMap` + a per-session batch lock.
pub struct FastEngine {
    ops: Arc<dyn FastNativeOps>,
    own_pid: u32,
    element_maps: Mutex<HashMap<String, FastElementMap>>,
    session_locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
}

impl FastEngine {
    #[must_use]
    pub fn production(own_pid: u32) -> Arc<Self> {
        #[cfg(windows)]
        let ops: Arc<dyn FastNativeOps> = Arc::new(windows::WindowsFastOps::new(own_pid));
        #[cfg(not(windows))]
        let ops: Arc<dyn FastNativeOps> = Arc::new(fallback_ops::UnsupportedFastOps);
        Arc::new(Self {
            ops,
            own_pid,
            element_maps: Mutex::new(HashMap::new()),
            session_locks: Mutex::new(HashMap::new()),
        })
    }

    #[must_use]
    pub fn with_ops(ops: Arc<dyn FastNativeOps>, own_pid: u32) -> Arc<Self> {
        Arc::new(Self {
            ops,
            own_pid,
            element_maps: Mutex::new(HashMap::new()),
            session_locks: Mutex::new(HashMap::new()),
        })
    }

    pub(crate) fn forget_session(&self, session_id: &str) {
        self.element_maps.lock().remove(session_id);
        self.session_locks.lock().remove(session_id);
        log::debug!(
            "[comu::fast] forgot session {}",
            crate::logging::redact_session_id(session_id)
        );
    }

    fn session_lock(&self, session_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.session_locks.lock();
        Arc::clone(
            map.entry(session_id.to_string())
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    fn store_elements(&self, session_id: &str, elements: &[FastElement]) {
        let mut cleaned = elements
            .iter()
            .filter(|element| element.pid != self.own_pid && !is_self_name(&element.window_title))
            .take(FAST_MAX_ELEMENTS)
            .cloned()
            .collect::<Vec<_>>();
        for (idx, element) in cleaned.iter_mut().enumerate() {
            element.id = idx + 1;
        }
        self.element_maps
            .lock()
            .insert(session_id.to_string(), FastElementMap { elements: cleaned });
    }

    fn element_for_id(&self, session_id: &str, id: i64) -> Option<(usize, FastElement)> {
        let map = self.element_maps.lock();
        let map = map.get(session_id)?;
        map.get(id)
            .cloned()
            .map(|element| (map.elements.len(), element))
    }

    /// Dispatch one fast tool call. Returns `None` when Stop interrupted the
    /// call (host translates that into `stopped_by_user`).
    pub async fn call_tool(
        &self,
        session_id: &str,
        tool_name: &str,
        args: Value,
        stop_token: &mut ComuStopToken,
    ) -> Option<ComuCallOutput> {
        if stop_token.is_stopped() {
            log::debug!(
                "[comu::fast] tool skipped after stop session={} tool={}",
                crate::logging::redact_session_id(session_id),
                tool_name
            );
            return None;
        }
        let lock = self.session_lock(session_id);
        let _guard = lock.lock().await;
        match tool_name {
            FAST_TOOL_OBSERVE => {
                log::info!(
                    "[comu::fast] call session={} tool=observe",
                    crate::logging::redact_session_id(session_id)
                );
                Some(self.observe(session_id, &args, stop_token).await)
            }
            FAST_TOOL_BATCH => {
                log::info!(
                    "[comu::fast] call session={} tool=batch",
                    crate::logging::redact_session_id(session_id)
                );
                self.batch(session_id, &args, stop_token).await
            }
            FAST_TOOL_WINDOW => {
                log::info!(
                    "[comu::fast] call session={} tool=window",
                    crate::logging::redact_session_id(session_id)
                );
                self.window_action(session_id, &args, stop_token).await
            }
            other => {
                log::warn!(
                    "[comu::fast] rejected unknown tool session={} tool={}",
                    crate::logging::redact_session_id(session_id),
                    sanitize_text(other)
                );
                Some(ComuCallOutput::error_text(
                    "unknown_tool",
                    format!("unknown Trellis fast Comu tool `{other}`"),
                ))
            }
        }
    }

    async fn observe(
        &self,
        session_id: &str,
        args: &Value,
        stop_token: &mut ComuStopToken,
    ) -> ComuCallOutput {
        let target_hwnd = arg_u64(args.get("window_hwnd").or_else(|| args.get("hwnd")));
        let title_contains = args
            .get("title_contains")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let include_image = args
            .get("include_image")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let own_pid = self.own_pid;
        let ops = Arc::clone(&self.ops);
        let deadline = Instant::now() + Duration::from_millis(FAST_OBSERVE_TIMEOUT_MS);
        let join = tokio::task::spawn_blocking(move || {
            let windows = ops.list_windows();
            let target = resolve_observe_target(
                ops.as_ref(),
                &windows,
                target_hwnd,
                title_contains.as_deref(),
                own_pid,
            );
            let observation = if Instant::now() < deadline {
                ops.observe_elements(target, FAST_MAX_DEPTH, deadline)
            } else {
                FastElementObservation {
                    timed_out: true,
                    target_hwnd: target,
                    ..FastElementObservation::default()
                }
            };
            (windows, target, observation)
        });
        let joined = tokio::select! {
            biased;
            () = stop_token.wait_stopped() => return stopped_fast_output(),
            result = tokio::time::timeout(
                Duration::from_millis(FAST_OBSERVE_TIMEOUT_MS),
                join,
            ) => result,
        };
        let (windows, target_hwnd, observation) = match joined {
            Ok(Ok(value)) => value,
            _ => (
                Vec::new(),
                target_hwnd,
                FastElementObservation {
                    timed_out: true,
                    target_hwnd,
                    ..FastElementObservation::default()
                },
            ),
        };
        if stop_token.is_stopped() {
            return stopped_fast_output();
        }
        self.store_elements(session_id, &observation.elements);
        let cached_count = self
            .element_maps
            .lock()
            .get(session_id)
            .map_or(0, |map| map.elements.len());
        let elements_for_som = self
            .element_maps
            .lock()
            .get(session_id)
            .map(|map| map.elements.clone())
            .unwrap_or_default();

        let mut text = format_observe_text(
            &windows,
            target_hwnd,
            &observation.target_title,
            &elements_for_som,
            observation.timed_out,
        );
        if cached_count != observation.elements.len() {
            text.push_str(&format!(
                "\n[{} element(s) hidden from the cached map by self-guard]",
                observation.elements.len().saturating_sub(cached_count)
            ));
        }

        let mut blocks = vec![ComuContentBlock::Text { text: text.clone() }];
        let need_image = include_image || elements_for_som.is_empty();
        if need_image && !stop_token.is_stopped() {
            let ops = Arc::clone(&self.ops);
            let elements = elements_for_som.clone();
            let capture =
                tokio::task::spawn_blocking(move || ops.capture_som(target_hwnd, &elements, 1024));
            let captured = tokio::select! {
                biased;
                () = stop_token.wait_stopped() => None,
                result = tokio::time::timeout(Duration::from_millis(1_500), capture) => {
                    match result {
                        Ok(Ok(Ok(data))) if !data.is_empty() => Some(data),
                        _ => None,
                    }
                }
            };
            if let Some(data) = captured {
                blocks.push(ComuContentBlock::Image {
                    data,
                    mime_type: "image/png".to_string(),
                });
            } else if elements_for_som.is_empty() {
                blocks.push(ComuContentBlock::Text {
                    text: "(screenshot fallback unavailable)".to_string(),
                });
            }
        }

        let structured = json!({
            "status": if observation.timed_out { "partial" } else { "completed" },
            "tool": FAST_TOOL_OBSERVE,
            "timed_out": observation.timed_out,
            "target_hwnd": target_hwnd,
            "windows": windows.iter().map(window_json).collect::<Vec<_>>(),
            "elements": elements_for_som.iter().map(element_json).collect::<Vec<_>>(),
        });
        log::info!(
            "[comu::fast] observe done session={} target_hwnd={:?} windows={} elements={} timed_out={}",
            crate::logging::redact_session_id(session_id),
            target_hwnd,
            windows.len(),
            elements_for_som.len(),
            observation.timed_out
        );
        ComuCallOutput {
            ok: true,
            blocks,
            structured: Some(structured),
        }
    }

    async fn batch(
        &self,
        session_id: &str,
        args: &Value,
        stop_token: &mut ComuStopToken,
    ) -> Option<ComuCallOutput> {
        let Some(steps) = args.get("steps").and_then(Value::as_array) else {
            log::warn!(
                "[comu::fast] batch rejected session={} reason=missing_steps",
                crate::logging::redact_session_id(session_id)
            );
            return Some(ComuCallOutput::error_text(
                "invalid_arguments",
                "comu_fast_batch requires a `steps` array",
            ));
        };
        let observe_after = args
            .get("observe_after")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let stop_on_error = args
            .get("stop_on_error")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let inherited = BatchInherited::from_args(args);

        let mut results = Vec::with_capacity(steps.len());
        let mut all_ok = true;
        for (idx, step) in steps.iter().enumerate() {
            if stop_token.is_stopped() {
                return None;
            }
            let (ok, detail, error) = match self
                .execute_step(session_id, idx, step, &inherited, stop_token)
                .await
            {
                StepOutcome::Stopped => return None,
                StepOutcome::Done { ok, detail, error } => (ok, detail, error),
            };
            all_ok &= ok;
            let mut entry = Map::new();
            entry.insert("step".to_string(), json!(idx));
            entry.insert(
                "type".to_string(),
                json!(step.get("type").and_then(Value::as_str).unwrap_or_default()),
            );
            entry.insert("ok".to_string(), json!(ok));
            if let Some(Value::Object(detail)) = detail {
                for (key, value) in detail {
                    entry.insert(key, value);
                }
            }
            if let Some(error) = &error {
                entry.insert("error".to_string(), json!(error));
            }
            results.push(Value::Object(entry));
            if !ok && stop_on_error {
                break;
            }
        }

        let mut receipt: Option<String> = None;
        if all_ok && observe_after && !stop_token.is_stopped() {
            receipt = self.auto_observe_light(session_id, true, stop_token).await;
        }
        if stop_token.is_stopped() {
            return None;
        }

        let status = if all_ok { "completed" } else { "partial" };
        log::info!(
            "[comu::fast] batch done session={} steps={} executed={} status={} auto_observed={}",
            crate::logging::redact_session_id(session_id),
            steps.len(),
            results.len(),
            status,
            receipt.is_some()
        );
        let structured = json!({
            "status": status,
            "tool": FAST_TOOL_BATCH,
            "steps": results,
            "auto_observed": receipt.is_some(),
        });
        let mut text = structured.to_string();
        if let Some(observation) = receipt {
            text.push_str("\n\n");
            text.push_str(FAST_AUTO_OBSERVE_HINT);
            text.push('\n');
            text.push_str(&observation);
        }
        Some(ComuCallOutput {
            ok: all_ok,
            blocks: vec![ComuContentBlock::Text { text }],
            structured: Some(structured),
        })
    }

    async fn execute_step(
        &self,
        session_id: &str,
        idx: usize,
        step: &Value,
        inherited: &BatchInherited,
        stop_token: &mut ComuStopToken,
    ) -> StepOutcome {
        let step_type = step.get("type").and_then(Value::as_str).unwrap_or_default();
        if step_type.is_empty() {
            return StepOutcome::done_false(format!("step {idx} is missing `type`"));
        }
        match step_type {
            "click" | "double_click" | "right_click" => {
                let kind = match step_type {
                    "double_click" => FastClickKind::Double,
                    "right_click" => FastClickKind::Right,
                    _ => FastClickKind::Single,
                };
                let (x, y, extra) = match self.resolve_click_point(session_id, step) {
                    Ok(point) => point,
                    Err(error) => return StepOutcome::done_false(error),
                };
                let result = self.ops.click(x, y, kind);
                StepOutcome::from_result(result, json!({"x": x, "y": y, "target": extra}))
            }
            "type" => {
                let Some(text) = step.get("text").and_then(Value::as_str) else {
                    return StepOutcome::done_false(
                        "type step requires a string `text`".to_string(),
                    );
                };
                if let Err(reason) = self.check_foreground_self() {
                    return StepOutcome::done_false(reason);
                }
                let result = self.ops.type_text(text);
                StepOutcome::from_result(result, json!({ "chars": text.chars().count() }))
            }
            "hotkey" => {
                let combo = step_hotkey(step);
                if combo.is_empty() {
                    return StepOutcome::done_false(
                        "hotkey step requires `hotkey` or `keys`".to_string(),
                    );
                }
                if let Err(reason) = self.check_foreground_self() {
                    return StepOutcome::done_false(reason);
                }
                let result = self.ops.hotkey(&combo);
                StepOutcome::from_result(result, json!({ "hotkey": combo }))
            }
            "key" => {
                let Some(key) = step
                    .get("key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return StepOutcome::done_false(
                        "key step requires a non-empty `key`".to_string(),
                    );
                };
                if let Err(reason) = self.check_foreground_self() {
                    return StepOutcome::done_false(reason);
                }
                let result = self.ops.key(key);
                StepOutcome::from_result(result, json!({ "key": key }))
            }
            "wait_ms" => {
                let Some(raw_ms) = step
                    .get("ms")
                    .or_else(|| step.get("wait_ms"))
                    .and_then(Value::as_u64)
                else {
                    return StepOutcome::done_false(
                        "wait_ms step requires a non-negative integer `ms`".to_string(),
                    );
                };
                let ms = raw_ms.min(FAST_WAIT_MAX_MS);
                if !cancellable_sleep(ms, stop_token).await {
                    return StepOutcome::Stopped;
                }
                StepOutcome::Done {
                    ok: true,
                    detail: Some(json!({ "requested_ms": raw_ms, "waited_ms": ms })),
                    error: None,
                }
            }
            "wait_window" => {
                let Some(needle) = step
                    .get("title_contains")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return StepOutcome::done_false(
                        "wait_window step requires a non-empty `title_contains`".to_string(),
                    );
                };
                let timeout_ms = step
                    .get("timeout_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(FAST_WAIT_MAX_MS)
                    .min(FAST_WAIT_MAX_MS);
                let started = Instant::now();
                let needle_lower = needle.to_ascii_lowercase();
                loop {
                    if stop_token.is_stopped() {
                        return StepOutcome::Stopped;
                    }
                    let windows = self.ops.list_windows();
                    if let Some(found) = windows.iter().find(|w| {
                        w.pid != self.own_pid
                            && w.title.to_ascii_lowercase().contains(&needle_lower)
                    }) {
                        return StepOutcome::Done {
                            ok: true,
                            detail: Some(json!({
                                "matched_hwnd": found.hwnd,
                                "matched_title": found.title,
                                "waited_ms": started.elapsed().as_millis() as u64,
                            })),
                            error: None,
                        };
                    }
                    let elapsed = started.elapsed().as_millis() as u64;
                    if elapsed >= timeout_ms {
                        return StepOutcome::Done {
                            ok: false,
                            detail: Some(json!({
                                "waited_ms": elapsed,
                                "timeout_ms": timeout_ms,
                            })),
                            error: Some(format!(
                                "wait_window timed out after {timeout_ms}ms waiting for `{needle}`"
                            )),
                        };
                    }
                    let wait_for =
                        FAST_WAIT_POLL_INTERVAL_MS.min(timeout_ms.saturating_sub(elapsed).max(1));
                    if !cancellable_sleep(wait_for, stop_token).await {
                        return StepOutcome::Stopped;
                    }
                }
            }
            "move_window" => {
                let mut merged = step.clone();
                if let Some(obj) = merged.as_object_mut() {
                    inherit_target_hints(obj, inherited);
                }
                let Some((x, y)) = arg_pair(&merged) else {
                    return StepOutcome::done_false(
                        "move_window step requires numeric `x` and `y`".to_string(),
                    );
                };
                let width = arg_i32(step.get("width"));
                let height = arg_i32(step.get("height"));
                let target =
                    match resolve_window_target(&*self.ops, &merged, self.own_pid, "move_window") {
                        Ok(window) => window,
                        Err(error) => return StepOutcome::done_false(error),
                    };
                let result = self.ops.move_window(target.hwnd, x, y, width, height);
                StepOutcome::from_result(
                    result,
                    json!({ "hwnd": target.hwnd, "x": x, "y": y, "width": width, "height": height }),
                )
            }
            other => {
                StepOutcome::done_false(format!("step {idx} has unknown fast step type `{other}`"))
            }
        }
    }

    fn resolve_click_point(
        &self,
        session_id: &str,
        step: &Value,
    ) -> Result<(i32, i32, Value), String> {
        if let Some(element_id) = step.get("element").and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_u64().and_then(|n| i64::try_from(n).ok()))
        }) {
            let Some((count, element)) = self.element_for_id(session_id, element_id) else {
                return Err(format!(
                    "element [{element_id}] is not in the cached FastElementMap; call comu_fast_observe first"
                ));
            };
            if element.pid == self.own_pid || is_self_name(&element.window_title) {
                return Err(
                    "self_target_blocked: Trellis Comu cannot click Trellis's own window"
                        .to_string(),
                );
            }
            if element.id > count {
                return Err(format!(
                    "element [{element_id}] is out of range (cached 1..={count})"
                ));
            }
            return Ok((
                element.cx,
                element.cy,
                json!({
                    "element": element_id,
                    "control_type": element.control_type,
                    "name": element.name,
                    "hwnd": element.hwnd,
                }),
            ));
        }
        if let Some((x, y)) = arg_pair(step) {
            // Runtime point hit-test against self windows (defense in depth
            // after the host-level self_guard pass).
            let windows = self.ops.list_windows();
            if windows.iter().any(|w| {
                (w.pid == self.own_pid || is_self_name(&w.title)) && w.contains_point(x, y)
            }) {
                return Err(
                    "self_target_blocked: Trellis Comu cannot click onto Trellis's own window"
                        .to_string(),
                );
            }
            return Ok((x, y, json!({ "point": [x, y] })));
        }
        Err("click step requires either `element` or numeric `x` and `y`".to_string())
    }

    fn check_foreground_self(&self) -> Result<(), String> {
        if let Some(window) = self.ops.foreground_window() {
            if window.pid == self.own_pid || is_self_name(&window.title) {
                return Err(
                    "self_target_blocked: Trellis Comu cannot type or press keys into Trellis's own window"
                        .to_string(),
                );
            }
        }
        Ok(())
    }

    async fn window_action(
        &self,
        session_id: &str,
        args: &Value,
        stop_token: &mut ComuStopToken,
    ) -> Option<ComuCallOutput> {
        let action = args
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let title_contains = args
            .get("title_contains")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let mut detail = Map::new();
        detail.insert("action".to_string(), json!(action));
        let request = match action.as_str() {
            "launch" => {
                let launch_path = ["path", "exe", "command", "name"]
                    .iter()
                    .find_map(|key| {
                        args.get(*key)
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .map(str::to_string);
                let aumid = args
                    .get("aumid")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if launch_path.is_none() && aumid.is_none() {
                    return Some(ComuCallOutput::error_text(
                        "invalid_arguments",
                        "comu_fast_window launch requires `path`, `exe`, `command`, `name`, or `aumid`",
                    ));
                }
                if launch_path.as_deref().is_some_and(is_self_identifier_in)
                    || aumid.as_deref().is_some_and(is_self_identifier_in)
                {
                    return Some(ComuCallOutput::error_text(
                        "self_target_blocked",
                        "Trellis Comu cannot launch or target Trellis itself",
                    ));
                }
                let launch_args = args.get("args").and_then(Value::as_str).map(str::to_string);
                FastWindowRequest {
                    action: "launch".to_string(),
                    title_contains,
                    launch_path,
                    launch_aumid: aumid,
                    launch_args,
                    ..FastWindowRequest::default()
                }
            }
            "focus" | "move" | "close" => {
                let target = match resolve_window_target(&*self.ops, args, self.own_pid, &action) {
                    Ok(window) => window,
                    Err(error) => {
                        let code = if error.starts_with("self_target_blocked") {
                            "self_target_blocked"
                        } else {
                            "window_not_found"
                        };
                        return Some(ComuCallOutput::error_text(code, error));
                    }
                };
                detail.insert("hwnd".to_string(), json!(target.hwnd));
                detail.insert("title".to_string(), json!(target.title));
                let (x, y, width, height) = if action == "move" {
                    let Some((x, y)) = arg_pair(args) else {
                        return Some(ComuCallOutput::error_text(
                            "invalid_arguments",
                            "comu_fast_window move requires numeric `x` and `y`",
                        ));
                    };
                    detail.insert("x".to_string(), json!(x));
                    detail.insert("y".to_string(), json!(y));
                    (
                        Some(x),
                        Some(y),
                        arg_i32(args.get("width")),
                        arg_i32(args.get("height")),
                    )
                } else {
                    (None, None, None, None)
                };
                FastWindowRequest {
                    action: action.clone(),
                    hwnd: Some(target.hwnd),
                    title_contains,
                    x,
                    y,
                    width,
                    height,
                    ..FastWindowRequest::default()
                }
            }
            _ => {
                log::warn!(
                    "[comu::fast] window rejected session={} reason=invalid_action",
                    crate::logging::redact_session_id(session_id)
                );
                return Some(ComuCallOutput::error_text(
                    "invalid_arguments",
                    "comu_fast_window requires `action` = launch | focus | move | close",
                ));
            }
        };

        let ops = Arc::clone(&self.ops);
        let action_req = request.clone();
        let join = tokio::task::spawn_blocking(move || {
            if action_req.action == "move" {
                let hwnd = action_req
                    .hwnd
                    .ok_or_else(|| "move requires hwnd".to_string())?;
                let x = action_req.x.ok_or_else(|| "move requires x".to_string())?;
                let y = action_req.y.ok_or_else(|| "move requires y".to_string())?;
                ops.move_window(hwnd, x, y, action_req.width, action_req.height)
                    .map(|()| FastWindowResult {
                        hwnd: Some(hwnd),
                        title: action_req.title_contains.clone(),
                        rect: None,
                    })
            } else {
                ops.window_action(&action_req)
            }
        });
        let result = tokio::select! {
            biased;
            () = stop_token.wait_stopped() => return None,
            result = join => result,
        };
        let result = match result {
            Ok(inner) => inner,
            Err(error) => Err(format!("native window task failed: {error}")),
        };
        let (ok, error) = match result {
            Ok(out) => {
                if let Some(hwnd) = out.hwnd {
                    detail.insert("result_hwnd".to_string(), json!(hwnd));
                }
                if let Some(title) = out.title {
                    detail.insert("result_title".to_string(), json!(title));
                }
                if let Some(rect) = out.rect {
                    detail.insert("rect".to_string(), json!(rect));
                }
                (true, None)
            }
            Err(error) => (false, Some(error)),
        };
        if !ok {
            log::warn!(
                "[comu::fast] window failed session={} action={action}",
                crate::logging::redact_session_id(session_id)
            );
            let message = error.unwrap_or_else(|| "window action failed".to_string());
            let mut structured = detail.clone();
            structured.insert("status".to_string(), json!("failed"));
            structured.insert("tool".to_string(), json!(FAST_TOOL_WINDOW));
            structured.insert("error".to_string(), json!(message));
            return Some(ComuCallOutput {
                ok: false,
                blocks: vec![ComuContentBlock::Text {
                    text: format!("comu_fast_window {action} failed: {message}"),
                }],
                structured: Some(Value::Object(structured)),
            });
        }

        let receipt = if stop_token.is_stopped() {
            None
        } else {
            self.auto_observe_light(session_id, true, stop_token).await
        };
        if stop_token.is_stopped() {
            return None;
        }
        let auto_observed = receipt.is_some();
        detail.insert("status".to_string(), json!("completed"));
        detail.insert("tool".to_string(), json!(FAST_TOOL_WINDOW));
        detail.insert("auto_observed".to_string(), json!(auto_observed));
        let mut text = format!("comu_fast_window {action} completed");
        if let Some(observation) = receipt {
            text.push_str("\n\n");
            text.push_str(FAST_AUTO_OBSERVE_HINT);
            text.push('\n');
            text.push_str(&observation);
        }
        log::info!(
            "[comu::fast] window done session={} action={action} auto_observed={auto_observed}",
            crate::logging::redact_session_id(session_id),
        );
        Some(ComuCallOutput {
            ok: true,
            blocks: vec![ComuContentBlock::Text { text }],
            structured: Some(Value::Object(detail)),
        })
    }

    /// One lightweight text observe (window list + shallow UIA, no image) with a
    /// hard 800ms cap. Returns `None` silently if the deadline fires or Stop
    /// interrupts; errors never affect the preceding action result.
    async fn auto_observe_light(
        &self,
        session_id: &str,
        settle: bool,
        stop_token: &mut ComuStopToken,
    ) -> Option<String> {
        if settle && !cancellable_sleep(FAST_AUTO_OBSERVE_WAIT_MS, stop_token).await {
            return None;
        }
        let ops = Arc::clone(&self.ops);
        let own_pid = self.own_pid;
        let deadline = Instant::now() + Duration::from_millis(FAST_AUTO_OBSERVE_TIMEOUT_MS);
        let join = tokio::task::spawn_blocking(move || {
            let windows = ops.list_windows();
            let target = resolve_observe_target(ops.as_ref(), &windows, None, None, own_pid);
            let observation = if Instant::now() < deadline {
                ops.observe_elements(target, FAST_MAX_DEPTH, deadline)
            } else {
                FastElementObservation {
                    timed_out: true,
                    target_hwnd: target,
                    ..FastElementObservation::default()
                }
            };
            (windows, observation)
        });
        let joined = tokio::select! {
            biased;
            () = stop_token.wait_stopped() => return None,
            result = tokio::time::timeout(
                Duration::from_millis(FAST_AUTO_OBSERVE_TIMEOUT_MS),
                join,
            ) => result,
        };
        let Ok(Ok((windows, observation))) = joined else {
            log::debug!(
                "[comu::fast] auto observe skipped session={} reason=timeout_or_task_error",
                crate::logging::redact_session_id(session_id)
            );
            return None;
        };
        if observation.timed_out {
            log::debug!(
                "[comu::fast] auto observe skipped session={} reason=deadline",
                crate::logging::redact_session_id(session_id)
            );
            return None;
        }
        self.store_elements(session_id, &observation.elements);
        let elements = self
            .element_maps
            .lock()
            .get(session_id)
            .map(|map| map.elements.clone())
            .unwrap_or_default();
        Some(format_light_observe_text(&windows, &elements))
    }
}

#[derive(Default)]
struct BatchInherited {
    hwnd: Option<u64>,
    title_contains: Option<String>,
}

impl BatchInherited {
    fn from_args(args: &Value) -> Self {
        Self {
            hwnd: arg_u64(args.get("window_hwnd").or_else(|| args.get("hwnd"))),
            title_contains: args
                .get("title_contains")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        }
    }
}

enum StepOutcome {
    Stopped,
    Done {
        ok: bool,
        detail: Option<Value>,
        error: Option<String>,
    },
}

impl StepOutcome {
    fn done_false(error: String) -> Self {
        Self::Done {
            ok: false,
            detail: None,
            error: Some(error),
        }
    }

    fn from_result(result: Result<(), String>, detail: Value) -> Self {
        match result {
            Ok(()) => Self::Done {
                ok: true,
                detail: Some(detail),
                error: None,
            },
            Err(error) => Self::Done {
                ok: false,
                detail: Some(detail),
                error: Some(error),
            },
        }
    }
}

fn inherit_target_hints(obj: &mut Map<String, Value>, inherited: &BatchInherited) {
    if !obj.contains_key("hwnd")
        && !obj.contains_key("window_hwnd")
        && !obj.contains_key("window_id")
    {
        if let Some(hwnd) = inherited.hwnd {
            obj.insert("window_hwnd".to_string(), json!(hwnd));
        }
    }
    if !obj.contains_key("title_contains") {
        if let Some(title) = &inherited.title_contains {
            obj.insert("title_contains".to_string(), json!(title));
        }
    }
}

fn step_hotkey(step: &Value) -> String {
    match step.get("hotkey").or_else(|| step.get("keys")) {
        Some(Value::Array(keys)) => keys
            .iter()
            .filter_map(Value::as_str)
            .map(|key| key.trim().to_ascii_lowercase())
            .filter(|key| !key.is_empty())
            .collect::<Vec<_>>()
            .join("+"),
        Some(Value::String(combo)) => combo.trim().to_ascii_lowercase().replace(' ', ""),
        _ => step
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase(),
    }
}

fn resolve_observe_target(
    ops: &dyn FastNativeOps,
    windows: &[FastWindowInfo],
    explicit_hwnd: Option<u64>,
    title_contains: Option<&str>,
    own_pid: u32,
) -> Option<u64> {
    let is_self = |window: &FastWindowInfo| window.pid == own_pid || is_self_name(&window.title);
    if let Some(hwnd) = explicit_hwnd {
        if let Some(window) = windows.iter().find(|w| w.hwnd == hwnd) {
            return (!is_self(window)).then_some(hwnd);
        }
        if let Some(window) = ops.window_info(hwnd) {
            return (!is_self(&window)).then_some(hwnd);
        }
        return Some(hwnd);
    }
    if let Some(needle) = title_contains {
        let needle_lower = needle.to_ascii_lowercase();
        return windows
            .iter()
            .find(|w| !is_self(w) && w.title.to_ascii_lowercase().contains(&needle_lower))
            .map(|w| w.hwnd);
    }
    let fg = windows.iter().find(|w| w.is_foreground).map(|w| w.hwnd);
    let target = ops.foreground_window().map(|w| w.hwnd).or(fg);
    match target {
        Some(hwnd) => {
            let is_own = windows
                .iter()
                .find(|w| w.hwnd == hwnd)
                .is_some_and(is_self)
                || ops.window_info(hwnd).is_some_and(|window| is_self(&window));
            (!is_own).then_some(hwnd)
        }
        None => None,
    }
}

fn resolve_window_target(
    ops: &dyn FastNativeOps,
    args: &Value,
    own_pid: u32,
    action: &str,
) -> Result<FastWindowInfo, String> {
    let hwnd = arg_u64(
        args.get("hwnd")
            .or_else(|| args.get("window_hwnd"))
            .or_else(|| args.get("window_id")),
    );
    let title_contains = args
        .get("title_contains")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let windows = ops.list_windows();
    let window = if let Some(hwnd) = hwnd {
        windows
            .iter()
            .find(|w| w.hwnd == hwnd)
            .cloned()
            .or_else(|| ops.window_info(hwnd))
            .ok_or_else(|| format!("{action} target window hwnd={hwnd} not found"))?
    } else if let Some(needle) = title_contains {
        let needle_lower = needle.to_ascii_lowercase();
        windows
            .iter()
            .find(|w| w.title.to_ascii_lowercase().contains(&needle_lower))
            .cloned()
            .ok_or_else(|| format!("{action} target window matching `{needle}` not found"))?
    } else {
        return Err(format!(
            "{action} requires `hwnd`/`window_hwnd` or `title_contains`"
        ));
    };
    if window.pid == own_pid || is_self_name(&window.title) {
        return Err(
            "self_target_blocked: Trellis Comu cannot target Trellis's own window".to_string(),
        );
    }
    Ok(window)
}

fn arg_u64(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(n) => n
            .as_u64()
            .or_else(|| n.as_i64().and_then(|v| u64::try_from(v).ok())),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn arg_i32(value: Option<&Value>) -> Option<i32> {
    match value? {
        Value::Number(n) => n
            .as_i64()
            .and_then(|v| i32::try_from(v).ok())
            .or_else(|| n.as_f64().map(|v| v.round() as i32)),
        Value::String(s) => s.trim().parse::<f64>().ok().map(|v| v.round() as i32),
        _ => None,
    }
}

fn arg_pair(value: &Value) -> Option<(i32, i32)> {
    Some((arg_i32(value.get("x"))?, arg_i32(value.get("y"))?))
}

async fn cancellable_sleep(ms: u64, stop_token: &mut ComuStopToken) -> bool {
    if stop_token.is_stopped() {
        return false;
    }
    if ms == 0 {
        return true;
    }
    tokio::select! {
        biased;
        () = stop_token.wait_stopped() => false,
        () = tokio::time::sleep(Duration::from_millis(ms)) => !stop_token.is_stopped(),
    }
}

fn stopped_fast_output() -> ComuCallOutput {
    ComuCallOutput::error_text(
        "stopped_by_user",
        "Computer Use was stopped by the user for this turn. Wait for the user's next message before calling Computer Use tools again.",
    )
}

fn sanitize_text(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\n' | '\r' | '\t' => ' ',
            '"' => '\'',
            c if c.is_control() => ' ',
            c => c,
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn window_json(window: &FastWindowInfo) -> Value {
    json!({
        "hwnd": window.hwnd,
        "pid": window.pid,
        "title": window.title,
        "rect": window.rect,
        "is_foreground": window.is_foreground,
    })
}

fn element_json(element: &FastElement) -> Value {
    json!({
        "id": element.id,
        "hwnd": element.hwnd,
        "pid": element.pid,
        "control_type": element.control_type,
        "name": element.name,
        "rect": element.rect,
        "center": [element.cx, element.cy],
        "enabled": element.enabled,
        "focused": element.focused,
    })
}

fn format_windows_section(windows: &[FastWindowInfo]) -> String {
    let mut out = format!("windows ({}):", windows.len());
    for window in windows {
        let fg = if window.is_foreground { "[fg] " } else { "" };
        let [x, y, w, h] = window.rect;
        out.push_str(&format!(
            "\n- {fg}hwnd={} pid={} rect=({x},{y},{w},{h}) \"{}\"",
            window.hwnd,
            window.pid,
            sanitize_text(&window.title)
        ));
    }
    out
}

fn format_elements_section(elements: &[FastElement]) -> String {
    let mut out = format!("elements ({}):", elements.len());
    for element in elements {
        let [x, y, w, h] = element.rect;
        let state = if !element.enabled {
            " [disabled]"
        } else if element.focused {
            " [focused]"
        } else {
            ""
        };
        out.push_str(&format!(
            "\n- [{}] {} \"{}\" rect=({x},{y},{w},{h}) center=({},{}){state}",
            element.id,
            element.control_type,
            sanitize_text(&element.name),
            element.cx,
            element.cy
        ));
    }
    out
}

fn format_observe_text(
    windows: &[FastWindowInfo],
    target_hwnd: Option<u64>,
    target_title: &str,
    elements: &[FastElement],
    timed_out: bool,
) -> String {
    let mut out = String::new();
    if let Some(hwnd) = target_hwnd {
        out.push_str(&format!(
            "target: hwnd={hwnd} title=\"{}\"\n",
            sanitize_text(target_title)
        ));
    }
    out.push_str(&format_windows_section(windows));
    out.push('\n');
    out.push_str(&format_elements_section(elements));
    if timed_out {
        out.push_str("\n[UIA timed out at 1.5s — partial tree returned; use include_image or a narrower target.]");
    } else if elements.is_empty() {
        out.push_str("\n[No interactive/text elements found — screenshot fallback included.]");
    }
    out
}

fn format_light_observe_text(windows: &[FastWindowInfo], elements: &[FastElement]) -> String {
    format!(
        "{}\n{}",
        format_windows_section(windows),
        format_elements_section(elements)
    )
}

#[cfg(not(windows))]
mod fallback_ops {
    use super::*;
    use std::time::Instant;

    /// Non-Windows hosts keep the classic Comu engine; the fast family is not
    /// advertised and any direct call fails closed.
    pub(super) struct UnsupportedFastOps;

    impl FastNativeOps for UnsupportedFastOps {
        fn list_windows(&self) -> Vec<FastWindowInfo> {
            Vec::new()
        }
        fn window_info(&self, _hwnd: u64) -> Option<FastWindowInfo> {
            None
        }
        fn foreground_window(&self) -> Option<FastWindowInfo> {
            None
        }
        fn observe_elements(
            &self,
            _target_hwnd: Option<u64>,
            _max_depth: usize,
            _deadline: Instant,
        ) -> FastElementObservation {
            FastElementObservation {
                timed_out: true,
                ..FastElementObservation::default()
            }
        }
        fn capture_som(
            &self,
            _target_hwnd: Option<u64>,
            _elements: &[FastElement],
            _max_width: u32,
        ) -> Result<String, String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
        fn click(&self, _x: i32, _y: i32, _kind: FastClickKind) -> Result<(), String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
        fn type_text(&self, _text: &str) -> Result<(), String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
        fn hotkey(&self, _combo: &str) -> Result<(), String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
        fn key(&self, _key: &str) -> Result<(), String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
        fn move_window(
            &self,
            _hwnd: u64,
            _x: i32,
            _y: i32,
            _width: Option<i32>,
            _height: Option<i32>,
        ) -> Result<(), String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
        fn window_action(&self, _request: &FastWindowRequest) -> Result<FastWindowResult, String> {
            Err("fast Comu native engine is only available on Windows".to_string())
        }
    }
}
