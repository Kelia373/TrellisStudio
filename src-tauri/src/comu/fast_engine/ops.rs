//! Native operation port + shared value types for the Turbo v3 fast engine.

use std::time::Instant;

/// Hard timeout for a direct `comu_fast_observe` UIA traversal.
pub const FAST_OBSERVE_TIMEOUT_MS: u64 = 1_500;
/// Settle delay before the automatic post-action lightweight observe.
pub const FAST_AUTO_OBSERVE_WAIT_MS: u64 = 150;
/// Hard timeout for the automatic post-action lightweight observe receipt.
pub const FAST_AUTO_OBSERVE_TIMEOUT_MS: u64 = 800;
/// Maximum UIA traversal depth for the shallow fast observe.
pub const FAST_MAX_DEPTH: usize = 6;
/// Maximum number of interactive/text elements cached in a session map.
pub const FAST_MAX_ELEMENTS: usize = 80;
/// Upper bound for wait steps and wait windows.
pub const FAST_WAIT_MAX_MS: u64 = 5_000;
/// Poll interval for `wait_window` (Win32 EnumWindows).
pub const FAST_WAIT_POLL_INTERVAL_MS: u64 = 100;

/// Public fast tool names in the Turbo v3 family.
pub const FAST_TOOL_OBSERVE: &str = "comu_fast_observe";
pub const FAST_TOOL_BATCH: &str = "comu_fast_batch";
pub const FAST_TOOL_WINDOW: &str = "comu_fast_window";

/// A visible top-level desktop window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FastWindowInfo {
    pub hwnd: u64,
    pub pid: u32,
    pub title: String,
    /// `[x, y, width, height]` in screen pixels.
    pub rect: [i32; 4],
    pub is_foreground: bool,
}

impl FastWindowInfo {
    #[must_use]
    pub fn contains_point(&self, x: i32, y: i32) -> bool {
        let [left, top, width, height] = self.rect;
        x >= left && y >= top && x < left.saturating_add(width) && y < top.saturating_add(height)
    }
}

/// One cached interactive/text UIA element with a stable short numeric id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FastElement {
    /// 1-based short id printed as `[1]`, `[2]`, ...
    pub id: usize,
    pub hwnd: u64,
    pub pid: u32,
    pub window_title: String,
    pub control_type: String,
    pub name: String,
    /// `[x, y, width, height]` absolute screen coordinates.
    pub rect: [i32; 4],
    pub cx: i32,
    pub cy: i32,
    pub enabled: bool,
    pub focused: bool,
}

impl FastElement {
    #[must_use]
    pub fn contains_point(&self, x: i32, y: i32) -> bool {
        let [left, top, width, height] = self.rect;
        x >= left
            && y >= top
            && x < left.saturating_add(width.max(1))
            && y < top.saturating_add(height.max(1))
    }
}

/// Result of the shallow UIA traversal.
#[derive(Debug, Clone, Default)]
pub struct FastElementObservation {
    pub elements: Vec<FastElement>,
    pub timed_out: bool,
    pub target_hwnd: Option<u64>,
    pub target_title: String,
}

/// Pointer click variants supported by `comu_fast_batch`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastClickKind {
    Single,
    Double,
    Right,
}

/// Request passed to the native window primitive.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FastWindowRequest {
    pub action: String,
    pub hwnd: Option<u64>,
    pub title_contains: Option<String>,
    /// Executable path, command name, or shell target.
    pub launch_path: Option<String>,
    /// Optional AppUserModelID (launched via `shell:AppsFolder\...`).
    pub launch_aumid: Option<String>,
    pub launch_args: Option<String>,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

/// Result of a native window primitive.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FastWindowResult {
    pub hwnd: Option<u64>,
    pub title: Option<String>,
    pub rect: Option<[i32; 4]>,
}

/// Native desktop operations. Windows implements these with Win32 + UIA;
/// unit tests inject a deterministic fake.
pub trait FastNativeOps: Send + Sync {
    /// All visible top-level windows (`EnumWindows` on Windows).
    fn list_windows(&self) -> Vec<FastWindowInfo>;

    /// Metadata for one HWND, even if it is not in the visible-window list.
    fn window_info(&self, hwnd: u64) -> Option<FastWindowInfo>;

    /// Currently active foreground window, for the self-target typing guard.
    fn foreground_window(&self) -> Option<FastWindowInfo>;

    /// Shallow UIA traversal rooted at `target_hwnd` (or the foreground window),
    /// with cooperative deadline checks between nodes. Must never traverse
    /// Trellis's own process (`own_pid`).
    fn observe_elements(
        &self,
        target_hwnd: Option<u64>,
        max_depth: usize,
        deadline: Instant,
    ) -> FastElementObservation;

    /// Capture the target window (or desktop) and return a base64 PNG scaled to
    /// `max_width`, with numbered SoM boxes for `elements`. Empty string on
    /// failure so callers can silently skip the image.
    fn capture_som(
        &self,
        target_hwnd: Option<u64>,
        elements: &[FastElement],
        max_width: u32,
    ) -> Result<String, String>;

    fn click(&self, x: i32, y: i32, kind: FastClickKind) -> Result<(), String>;
    fn type_text(&self, text: &str) -> Result<(), String>;
    fn hotkey(&self, combo: &str) -> Result<(), String>;
    fn key(&self, key: &str) -> Result<(), String>;
    fn move_window(
        &self,
        hwnd: u64,
        x: i32,
        y: i32,
        width: Option<i32>,
        height: Option<i32>,
    ) -> Result<(), String>;
    fn window_action(&self, request: &FastWindowRequest) -> Result<FastWindowResult, String>;
}

/// True when `tool_name` belongs to the Turbo v3 fast family.
#[must_use]
pub fn is_fast_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        FAST_TOOL_OBSERVE | FAST_TOOL_BATCH | FAST_TOOL_WINDOW
    )
}
