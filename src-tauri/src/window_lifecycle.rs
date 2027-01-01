//! Main-window lifecycle and WebView2 low-memory target scheduling (Item #266).
//!
//! The renderer's `use-visibility-state.ts` is the single source of the
//! four-state window lifecycle (`focused` / `blurred` / `minimized` / `hidden`)
//! and reports every settled transition here through
//! `window_set_lifecycle_state`. This module owns the 30-second rule:
//!
//! - entering a real `hidden` or `minimized` state starts one timer;
//! - staying there for a full 30 s switches WebView2's
//!   `MemoryUsageTargetLevel` to `Low`;
//! - returning to a visible state (`focused` / `blurred`) before 30 s cancels
//!   the timer without touching the target;
//! - returning after degradation immediately switches the target back to
//!   `Normal`;
//! - repeated events are idempotent, and a runtime without
//!   `ICoreWebView2_19::SetMemoryUsageTargetLevel` degrades safely (one info
//!   log, no retries, no blocking).
//!
//! The decision state machine ([`LifecycleCore`]) and manager
//! ([`WindowLifecycleManager`] in headless/clock-injected mode) are pure and
//! cross-platform so the whole contract is unit-tested without a GUI. Only
//! [`WebView2MemorySink`] names COM types, behind `cfg(windows)`.

use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// How long the main webview must remain hidden/minimized before Low.
pub(crate) const LOW_MEMORY_TARGET_DELAY_MS: u64 = 30_000;

/// Canonical four-state window lifecycle reported by the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum WindowLifecycleState {
    Focused,
    Blurred,
    Minimized,
    Hidden,
}

impl WindowLifecycleState {
    /// `hidden` and `minimized` are the only states that start/keep the
    /// low-memory countdown; `focused` and `blurred` are visible.
    const fn is_hidden_from_user(self) -> bool {
        matches!(self, Self::Minimized | Self::Hidden)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MemoryTargetLevel {
    Normal,
    Low,
}

#[derive(Debug, Clone, PartialEq, Eq)]
// `Applied` and `Failed` are constructed by the Windows sink and test fakes;
// non-Windows builds only ever return `Unsupported`.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum TargetApplyOutcome {
    Applied,
    /// The WebView2 runtime predates the API or the platform has no WebView2.
    Unsupported,
    Failed(String),
}

/// Boundary that applies a target level to the real WebView2 (or a test fake).
pub(crate) trait MemoryTargetSink: Send + Sync {
    fn set_memory_target_level(&self, level: MemoryTargetLevel) -> TargetApplyOutcome;
}

/// Safe no-op sink for non-Windows platforms and missing main windows.
pub(crate) struct UnsupportedMemorySink;

impl MemoryTargetSink for UnsupportedMemorySink {
    fn set_memory_target_level(&self, _level: MemoryTargetLevel) -> TargetApplyOutcome {
        TargetApplyOutcome::Unsupported
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LifecycleAction {
    CancelLowTimer,
    ScheduleLowTimer { generation: u64, deadline_ms: u64 },
    SetMemoryTarget(MemoryTargetLevel),
}

/// Pure, clock-injected state machine. No timers or threads live here.
#[derive(Debug)]
pub(crate) struct LifecycleCore {
    state: WindowLifecycleState,
    target: MemoryTargetLevel,
    /// `Some((generation, deadline_ms))` while hidden/minimized and waiting
    /// for the 30-second deadline.
    pending_low: Option<(u64, u64)>,
    next_generation: u64,
    unsupported: bool,
}

impl LifecycleCore {
    pub(crate) fn new() -> Self {
        Self {
            state: WindowLifecycleState::Focused,
            target: MemoryTargetLevel::Normal,
            pending_low: None,
            next_generation: 0,
            unsupported: false,
        }
    }

    #[cfg(test)]
    pub(crate) fn state(&self) -> WindowLifecycleState {
        self.state
    }

    #[cfg(test)]
    pub(crate) fn target(&self) -> MemoryTargetLevel {
        self.target
    }

    #[cfg(test)]
    pub(crate) fn is_unsupported(&self) -> bool {
        self.unsupported
    }

    #[cfg(test)]
    pub(crate) fn has_pending_low_timer(&self) -> bool {
        self.pending_low.is_some()
    }

    /// Handle a reported lifecycle state at `now_ms`. Returns the actions the
    /// manager must perform (schedule/cancel timer, apply target level).
    pub(crate) fn handle_state(
        &mut self,
        next: WindowLifecycleState,
        now_ms: u64,
    ) -> Vec<LifecycleAction> {
        if next == self.state {
            return Vec::new();
        }
        let was_inactive = self.state.is_hidden_from_user();
        let is_inactive = next.is_hidden_from_user();
        self.state = next;

        // hidden <-> minimized keeps the original 30-second countdown.
        if is_inactive && (was_inactive || self.unsupported) {
            return Vec::new();
        }
        if is_inactive {
            self.next_generation = self.next_generation.saturating_add(1);
            let generation = self.next_generation;
            let deadline_ms = now_ms.saturating_add(LOW_MEMORY_TARGET_DELAY_MS);
            self.pending_low = Some((generation, deadline_ms));
            return vec![LifecycleAction::ScheduleLowTimer {
                generation,
                deadline_ms,
            }];
        }

        // Back to a visible state (focused or blurred): cancel any countdown
        // and restore Normal immediately when Low had been applied.
        let mut actions = Vec::new();
        if self.pending_low.take().is_some() {
            actions.push(LifecycleAction::CancelLowTimer);
        }
        if !self.unsupported && self.target != MemoryTargetLevel::Normal {
            self.target = MemoryTargetLevel::Normal;
            actions.push(LifecycleAction::SetMemoryTarget(MemoryTargetLevel::Normal));
        }
        actions
    }

    /// Handle the low-memory timer firing. A stale generation, an active
    /// window, an early clock tick, or an unsupported runtime is a no-op.
    pub(crate) fn handle_deadline(
        &mut self,
        generation: u64,
        now_ms: u64,
    ) -> Vec<LifecycleAction> {
        let Some((pending_generation, deadline_ms)) = self.pending_low else {
            return Vec::new();
        };
        if pending_generation != generation {
            return Vec::new();
        }
        if !self.state.is_hidden_from_user() {
            self.pending_low = None;
            return vec![LifecycleAction::CancelLowTimer];
        }
        if now_ms < deadline_ms {
            return Vec::new();
        }
        self.pending_low = None;
        if self.unsupported || self.target == MemoryTargetLevel::Low {
            return Vec::new();
        }
        self.target = MemoryTargetLevel::Low;
        vec![LifecycleAction::SetMemoryTarget(MemoryTargetLevel::Low)]
    }

    /// Fold the sink result back into the machine. Unsupported latches off
    /// all future attempts; a failed Low falls back to Normal without retry.
    pub(crate) fn handle_apply_outcome(
        &mut self,
        level: MemoryTargetLevel,
        outcome: TargetApplyOutcome,
    ) {
        match outcome {
            TargetApplyOutcome::Applied => {
                self.target = level;
            }
            TargetApplyOutcome::Unsupported => {
                self.unsupported = true;
                if level == MemoryTargetLevel::Low || self.target == MemoryTargetLevel::Low {
                    self.target = MemoryTargetLevel::Normal;
                }
            }
            TargetApplyOutcome::Failed(_) => {
                if level == MemoryTargetLevel::Low && self.target == MemoryTargetLevel::Low {
                    self.target = MemoryTargetLevel::Normal;
                }
            }
        }
    }
}

fn system_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| {
            duration
                .as_secs()
                .saturating_mul(1000)
                .saturating_add(u64::from(duration.subsec_millis()))
        })
        .unwrap_or(0)
}

type ClockFn = Arc<dyn Fn() -> u64 + Send + Sync>;

/// Owns the core plus the real (or disabled, in tests) timer task and sink.
pub(crate) struct WindowLifecycleManager {
    core: Arc<parking_lot::Mutex<LifecycleCore>>,
    sink: Arc<dyn MemoryTargetSink>,
    clock: ClockFn,
    timer_enabled: bool,
    timer: parking_lot::Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl WindowLifecycleManager {
    pub(crate) fn new(sink: Arc<dyn MemoryTargetSink>) -> Self {
        Self::with_clock(sink, Arc::new(system_now_ms), true)
    }

    /// Deterministic mode for tests: injected clock, no background timer task.
    /// Tests drive deadlines explicitly with [`Self::on_deadline_at`].
    #[cfg(test)]
    pub(crate) fn new_headless(sink: Arc<dyn MemoryTargetSink>, clock: ClockFn) -> Self {
        Self::with_clock(sink, clock, false)
    }

    fn with_clock(sink: Arc<dyn MemoryTargetSink>, clock: ClockFn, timer_enabled: bool) -> Self {
        Self {
            core: Arc::new(parking_lot::Mutex::new(LifecycleCore::new())),
            sink,
            clock,
            timer_enabled,
            timer: parking_lot::Mutex::new(None),
        }
    }

    pub(crate) fn report_state(&self, state: WindowLifecycleState) {
        let now_ms = (self.clock)();
        self.report_state_at(state, now_ms);
    }

    pub(crate) fn report_state_at(&self, state: WindowLifecycleState, now_ms: u64) {
        let actions = self.core.lock().handle_state(state, now_ms);
        self.apply_actions(actions);
    }

    #[cfg(test)]
    pub(crate) fn on_deadline_at(&self, generation: u64, now_ms: u64) {
        let actions = self.core.lock().handle_deadline(generation, now_ms);
        self.apply_actions(actions);
    }

    fn cancel_timer(&self) {
        if let Some(handle) = self.timer.lock().take() {
            handle.abort();
        }
    }

    fn apply_actions(&self, actions: Vec<LifecycleAction>) {
        for action in actions {
            match action {
                LifecycleAction::CancelLowTimer => self.cancel_timer(),
                LifecycleAction::ScheduleLowTimer {
                    generation,
                    deadline_ms,
                } => {
                    if !self.timer_enabled {
                        continue;
                    }
                    self.cancel_timer();
                    let now_ms = (self.clock)();
                    let delay_ms = deadline_ms.saturating_sub(now_ms);
                    let core = Arc::clone(&self.core);
                    let sink = Arc::clone(&self.sink);
                    let clock = Arc::clone(&self.clock);
                    let handle = tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                        let now_ms = clock();
                        let due_actions = core.lock().handle_deadline(generation, now_ms);
                        for due in due_actions {
                            if let LifecycleAction::SetMemoryTarget(level) = due {
                                let outcome = sink.set_memory_target_level(level);
                                if let TargetApplyOutcome::Failed(ref error) = outcome {
                                    log::debug!("[window-lifecycle] apply failed: {error}");
                                }
                                core.lock().handle_apply_outcome(level, outcome);
                            }
                        }
                    });
                    *self.timer.lock() = Some(handle);
                }
                LifecycleAction::SetMemoryTarget(level) => {
                    let outcome = self.sink.set_memory_target_level(level);
                    if let TargetApplyOutcome::Failed(ref error) = outcome {
                        log::debug!("[window-lifecycle] apply failed: {error}");
                    }
                    self.core.lock().handle_apply_outcome(level, outcome);
                }
            }
        }
    }
}

/// Tauri command entry point: renderer reports each settled lifecycle state.
#[tauri::command]
pub(crate) fn window_set_lifecycle_state(
    state: WindowLifecycleState,
    lifecycle: tauri::State<'_, Arc<WindowLifecycleManager>>,
) -> Result<crate::commands::IpcResult<()>, String> {
    lifecycle.report_state(state);
    Ok(crate::commands::IpcResult::success(()))
}

#[cfg(windows)]
pub(crate) struct WebView2MemorySink {
    window: tauri::WebviewWindow,
    unsupported: Arc<AtomicBool>,
}

#[cfg(windows)]
impl WebView2MemorySink {
    pub(crate) fn new(window: tauri::WebviewWindow) -> Self {
        Self {
            window,
            unsupported: Arc::new(AtomicBool::new(false)),
        }
    }
}

#[cfg(windows)]
impl MemoryTargetSink for WebView2MemorySink {
    fn set_memory_target_level(&self, level: MemoryTargetLevel) -> TargetApplyOutcome {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;

        if self.unsupported.load(Ordering::Relaxed) {
            return TargetApplyOutcome::Unsupported;
        }
        let target = match level {
            MemoryTargetLevel::Low => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            MemoryTargetLevel::Normal => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        let unsupported = Arc::clone(&self.unsupported);
        let result = self.window.with_webview(move |platform| {
            // SAFETY: the closure runs on the UI thread that owns the
            // WebView2 controller; interfaces are only used inside it.
            let core = unsafe { platform.controller().CoreWebView2() };
            let Ok(core) = core else {
                if !unsupported.swap(true, Ordering::Relaxed) {
                    log::info!(
                        "[window-lifecycle] CoreWebView2 unavailable; low-memory target disabled"
                    );
                }
                return;
            };
            let Ok(core19) = core.cast::<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_19>()
            else {
                if !unsupported.swap(true, Ordering::Relaxed) {
                    log::info!(
                        "[window-lifecycle] MemoryUsageTargetLevel unsupported by this WebView2 runtime; low-memory target disabled"
                    );
                }
                return;
            };
            // SAFETY: on the WebView2 UI thread with a live ICoreWebView2_19.
            if let Err(error) = unsafe { core19.SetMemoryUsageTargetLevel(target) } {
                log::debug!("[window-lifecycle] SetMemoryUsageTargetLevel failed: {error}");
            }
        });
        match result {
            Ok(()) => TargetApplyOutcome::Applied,
            Err(error) => TargetApplyOutcome::Failed(error.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    struct RecordingSink {
        calls: Mutex<Vec<MemoryTargetLevel>>,
        outcomes: Mutex<Vec<TargetApplyOutcome>>,
    }

    impl RecordingSink {
        fn new(outcomes: Vec<TargetApplyOutcome>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                outcomes: Mutex::new(outcomes),
            })
        }

        fn calls(&self) -> Vec<MemoryTargetLevel> {
            self.calls.lock().clone()
        }
    }

    impl MemoryTargetSink for RecordingSink {
        fn set_memory_target_level(&self, level: MemoryTargetLevel) -> TargetApplyOutcome {
            self.calls.lock().push(level);
            let mut outcomes = self.outcomes.lock();
            if outcomes.is_empty() {
                TargetApplyOutcome::Applied
            } else {
                outcomes.remove(0)
            }
        }
    }

    fn headless(
        sink: &Arc<RecordingSink>,
    ) -> (WindowLifecycleManager, Arc<parking_lot::Mutex<u64>>) {
        let now = Arc::new(parking_lot::Mutex::new(0u64));
        let clock_now = Arc::clone(&now);
        let manager = WindowLifecycleManager::new_headless(
            sink.clone(),
            Arc::new(move || *clock_now.lock()),
        );
        (manager, now)
    }

    #[test]
    fn four_states_are_tracked_and_only_hidden_or_minimized_start_countdown() {
        let sink = RecordingSink::new(Vec::new());
        let (manager, _) = headless(&sink);

        manager.report_state_at(WindowLifecycleState::Blurred, 1_000);
        assert_eq!(manager.core.lock().state(), WindowLifecycleState::Blurred);
        assert!(!manager.core.lock().has_pending_low_timer());

        manager.report_state_at(WindowLifecycleState::Hidden, 2_000);
        assert_eq!(manager.core.lock().state(), WindowLifecycleState::Hidden);
        assert!(manager.core.lock().has_pending_low_timer());

        // hidden -> minimized keeps the same countdown.
        manager.report_state_at(WindowLifecycleState::Minimized, 10_000);
        assert_eq!(manager.core.lock().state(), WindowLifecycleState::Minimized);
        let generation = manager.core.lock().pending_low.unwrap().0;
        assert_eq!(manager.core.lock().pending_low.unwrap().1, 32_000);

        // Full 30 s measured from entering hidden, not from minimized.
        manager.on_deadline_at(generation, 31_999);
        assert!(sink.calls().is_empty());
        manager.on_deadline_at(generation, 32_000);
        assert_eq!(sink.calls(), vec![MemoryTargetLevel::Low]);

        // Minimized -> Focused restores Normal immediately.
        manager.report_state_at(WindowLifecycleState::Focused, 40_000);
        assert_eq!(manager.core.lock().state(), WindowLifecycleState::Focused);
        assert_eq!(
            sink.calls(),
            vec![MemoryTargetLevel::Low, MemoryTargetLevel::Normal]
        );
        assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Normal);
    }

    #[test]
    fn hidden_restored_before_30s_cancels_deadline_without_degrading() {
        let sink = RecordingSink::new(Vec::new());
        let (manager, _) = headless(&sink);

        manager.report_state_at(WindowLifecycleState::Hidden, 1_000);
        let generation = manager.core.lock().pending_low.unwrap().0;
        manager.report_state_at(WindowLifecycleState::Focused, 30_999);

        assert!(!manager.core.lock().has_pending_low_timer());
        assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Normal);
        assert!(sink.calls().is_empty());

        // A stale timer callback after cancellation must be a no-op.
        manager.on_deadline_at(generation, 31_000);
        assert!(sink.calls().is_empty());
        assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Normal);
    }

    #[test]
    fn minimized_restored_before_30s_cancels_deadline_without_degrading() {
        let sink = RecordingSink::new(Vec::new());
        let (manager, _) = headless(&sink);

        manager.report_state_at(WindowLifecycleState::Minimized, 5_000);
        let generation = manager.core.lock().pending_low.unwrap().0;
        manager.on_deadline_at(generation, 34_999);
        assert!(sink.calls().is_empty());
        manager.report_state_at(WindowLifecycleState::Blurred, 35_000);
        manager.on_deadline_at(generation, 35_000);
        assert!(sink.calls().is_empty());
        assert!(!manager.core.lock().has_pending_low_timer());
    }

    #[test]
    fn hidden_or_minimized_for_full_30s_sets_low_then_restore_sets_normal() {
        for state in [WindowLifecycleState::Hidden, WindowLifecycleState::Minimized] {
            let sink = RecordingSink::new(Vec::new());
            let (manager, _) = headless(&sink);
            let start = 1_700_000_000_000;
            manager.report_state_at(state, start);
            let generation = manager.core.lock().pending_low.unwrap().0;

            manager.on_deadline_at(generation, start + LOW_MEMORY_TARGET_DELAY_MS - 1);
            assert!(sink.calls().is_empty());
            manager.on_deadline_at(generation, start + LOW_MEMORY_TARGET_DELAY_MS);
            assert_eq!(sink.calls(), vec![MemoryTargetLevel::Low]);
            assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Low);

            manager.report_state_at(WindowLifecycleState::Focused, start + 40_000);
            assert_eq!(
                sink.calls(),
                vec![MemoryTargetLevel::Low, MemoryTargetLevel::Normal]
            );
            assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Normal);
        }
    }

    #[test]
    fn repeated_events_and_deadlines_are_idempotent() {
        let sink = RecordingSink::new(Vec::new());
        let (manager, _) = headless(&sink);

        manager.report_state_at(WindowLifecycleState::Hidden, 1_000);
        let generation = manager.core.lock().pending_low.unwrap().0;
        manager.report_state_at(WindowLifecycleState::Hidden, 2_000);
        manager.report_state_at(WindowLifecycleState::Hidden, 3_000);
        assert_eq!(manager.core.lock().pending_low.unwrap(), (generation, 31_000));

        manager.on_deadline_at(generation, 31_000);
        manager.on_deadline_at(generation, 31_000);
        manager.report_state_at(WindowLifecycleState::Minimized, 32_000);
        manager.report_state_at(WindowLifecycleState::Minimized, 33_000);
        assert_eq!(sink.calls(), vec![MemoryTargetLevel::Low]);

        manager.report_state_at(WindowLifecycleState::Focused, 40_000);
        manager.report_state_at(WindowLifecycleState::Focused, 41_000);
        manager.report_state_at(WindowLifecycleState::Blurred, 42_000);
        assert_eq!(
            sink.calls(),
            vec![MemoryTargetLevel::Low, MemoryTargetLevel::Normal]
        );
    }

    #[test]
    fn unsupported_runtime_degrades_safely_without_retries() {
        let sink = RecordingSink::new(vec![TargetApplyOutcome::Unsupported]);
        let (manager, _) = headless(&sink);

        manager.report_state_at(WindowLifecycleState::Hidden, 0);
        let generation = manager.core.lock().pending_low.unwrap().0;
        manager.on_deadline_at(generation, LOW_MEMORY_TARGET_DELAY_MS);

        assert_eq!(sink.calls(), vec![MemoryTargetLevel::Low]);
        assert!(manager.core.lock().is_unsupported());
        assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Normal);

        // Restore and hide again: latched unsupported means no more sink calls
        // and no new countdown timer.
        manager.report_state_at(WindowLifecycleState::Focused, 50_000);
        manager.report_state_at(WindowLifecycleState::Hidden, 60_000);
        assert!(!manager.core.lock().has_pending_low_timer());
        assert_eq!(sink.calls(), vec![MemoryTargetLevel::Low]);
    }

    #[test]
    fn failed_low_application_falls_back_to_normal_and_can_retry_next_hide() {
        let sink = RecordingSink::new(vec![TargetApplyOutcome::Failed("boom".to_string())]);
        let (manager, _) = headless(&sink);

        manager.report_state_at(WindowLifecycleState::Hidden, 0);
        let generation = manager.core.lock().pending_low.unwrap().0;
        manager.on_deadline_at(generation, LOW_MEMORY_TARGET_DELAY_MS);
        assert_eq!(sink.calls(), vec![MemoryTargetLevel::Low]);
        assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Normal);

        manager.report_state_at(WindowLifecycleState::Focused, 40_000);
        manager.report_state_at(WindowLifecycleState::Hidden, 50_000);
        assert!(manager.core.lock().has_pending_low_timer());
        let second = manager.core.lock().pending_low.unwrap().0;
        manager.on_deadline_at(second, 80_000);
        assert_eq!(
            sink.calls(),
            vec![MemoryTargetLevel::Low, MemoryTargetLevel::Low]
        );
        assert_eq!(manager.core.lock().target(), MemoryTargetLevel::Low);
    }

    #[test]
    fn clock_injected_report_state_uses_the_clock() {
        let sink = RecordingSink::new(Vec::new());
        let (manager, now) = headless(&sink);
        *now.lock() = 12_345;
        manager.report_state(WindowLifecycleState::Hidden);
        assert_eq!(manager.core.lock().pending_low.unwrap().1, 42_345);
    }

    /// Item #266 contract guard: terminal_set_visibility still sets all three
    /// subsystems (PTY hidden flag, CWD polling visibility, Git polling
    /// visibility) in the same direction.
    #[tokio::test]
    async fn terminal_set_visibility_contract_does_not_regress() {
        let events = crate::trackers::TerminalEventHub::standalone();
        let cwd = Arc::new(crate::trackers::CwdTracker::new(events.clone()));
        let git = Arc::new(crate::trackers::GitTracker::new(events.clone()));
        let exit = Arc::new(crate::trackers::ExitCodeTracker::new(events.clone()));
        let pty = Arc::new(crate::pty::PtyManager::new(
            events,
            Arc::clone(&cwd),
            Arc::clone(&git),
            exit,
        ));

        crate::commands::terminal::apply_terminal_visibility(false, &pty, &cwd, Arc::clone(&git))
            .await
            .expect("hide visibility applies");
        assert!(pty.is_hidden());
        assert!(!cwd.is_tracking_visible());
        assert!(!git.is_polling_visible());

        crate::commands::terminal::apply_terminal_visibility(true, &pty, &cwd, Arc::clone(&git))
            .await
            .expect("show visibility applies");
        assert!(!pty.is_hidden());
        assert!(cwd.is_tracking_visible());
        assert!(git.is_polling_visible());
    }
}
