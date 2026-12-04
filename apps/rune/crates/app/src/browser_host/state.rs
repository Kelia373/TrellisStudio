//! Runtime state shared by the browser host's view, controls and socket replies.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use model::browser::{ControlState, LocalDevServer, SessionState};
use rune::{Pixels, PointerPress, TextEdit};
use serde_json::Value;

/// One CSS-pixel rectangle selected in the page overlay, with the viewport data needed to scale it into screenshot pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CaptureRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub viewport_width: Option<f64>,
    pub dpr: Option<f64>,
}

/// Why a viewport screenshot was requested.
#[derive(Clone, Debug, PartialEq)]
pub enum ScreenshotPurpose {
    Visible,
    Area { rect: CaptureRect, token: u64 },
}

use super::controls::{FilePick, FindBar};

/// Pending `/ws` calls made by the browser pane host.
#[derive(Clone, Debug, PartialEq)]
pub enum BrowserWsPending {
    Open {
        tab_id: String,
    },
    Attach {
        tab_id: String,
        host_tab_id: String,
    },
    Navigate {
        tab_id: String,
    },
    History {
        tab_id: String,
    },
    Clipboard {
        tab_id: String,
        action: String,
    },
    Close {
        host_tab_id: String,
    },
    Resize {
        tab_id: String,
    },
    Input,
    Zoom {
        tab_id: String,
    },
    Find {
        tab_id: String,
        query: String,
    },
    Dialog {
        tab_id: String,
    },
    FileChooser {
        tab_id: String,
    },
    LocalServers,
    DebugEval {
        tab_id: String,
        expression: String,
    },
    AnnotationInject {
        tab_id: String,
        tool: String,
        epoch: Option<u64>,
    },
    AnnotationCmd {
        tab_id: String,
    },
    AnnotationOutbox {
        tab_id: String,
    },
    Screenshot {
        tab_id: String,
        purpose: ScreenshotPurpose,
        restore_overlay: bool,
    },
}

/// Live runtime state of one browser pane tab.
pub struct PaneRuntime {
    pub pixels: Pixels,
    pub has_frame: bool,
    pub project_id: String,
    pub session_id: Option<String>,
    pub host_tab_id: Option<String>,
    pub watching: bool,
    pub opening: bool,
    pub last_size: Option<(u32, u32, bool)>,
    pub measured: (f32, f32),
    pub status_note: Option<String>,
    pub url_edit: TextEdit,
    pub url_dirty: bool,
    /// The in-page find bar, while open.
    pub find: Option<FindBar>,
    /// The prompt dialog's answer field.
    pub prompt_edit: TextEdit,
    /// Whether `prompt_edit` was primed for the dialog now shown.
    pub dialog_seen: bool,
    /// The file chooser the context menu opened, while open.
    pub file_pick: Option<FilePick>,
    /// The zoom factor last sent to the page, re-sent after a load since
    /// the host applies it to the document.
    pub applied_zoom: f64,
    /// A pane another view draws (an HTML file's preview), not a workspace tab: the
    /// workspace's tab reconciling leaves it alone and its owner closes it.
    pub embedded: bool,
    /// The latest navigation asked for while `browser_tab_open` was on its way (the
    /// `browser_tab_navigate` fields, `url` or `preview`); sent once the host tab exists.
    pub queued_nav: Option<Value>,
    /// The empty-tab start page URL field.
    pub start_edit: TextEdit,
    /// Whether the page debug console drawer is open.
    pub debug_open: bool,
    /// The debug console expression field.
    pub debug_edit: TextEdit,
    /// `(input, ok, text)` rows shown in the debug console.
    pub debug_entries: Vec<(bool, bool, String)>,
    /// Whether the annotation bundle was injected for the current document.
    pub annotation_injected: bool,
    /// A `browser_tab_annotation_outbox` request is in flight.
    pub annotation_outbox_inflight: bool,
    /// The document epoch the in-flight outbox poll was sent on, if any.
    pub annotation_outbox_epoch: Option<u64>,
    /// Next `now_u64()` millisecond at which the overlay outbox may be polled.
    pub annotation_next_poll_ms: u64,
    /// Latest applied ruler-guide stream snapshot `(stream, revision)`.
    pub guide_revision: Option<(String, f64)>,
}

impl PaneRuntime {
    pub(super) fn new(project_id: String, url: &str) -> Self {
        Self {
            pixels: Pixels::new(),
            has_frame: false,
            project_id,
            session_id: None,
            host_tab_id: None,
            watching: false,
            opening: false,
            last_size: None,
            measured: (0.0, 0.0),
            status_note: None,
            url_edit: TextEdit::new(url),
            url_dirty: false,
            find: None,
            prompt_edit: TextEdit::new(""),
            dialog_seen: false,
            file_pick: None,
            applied_zoom: 1.0,
            embedded: false,
            queued_nav: None,
            start_edit: TextEdit::new(""),
            debug_open: false,
            debug_edit: TextEdit::new(""),
            debug_entries: Vec::new(),
            annotation_injected: false,
            annotation_outbox_inflight: false,
            annotation_outbox_epoch: None,
            annotation_next_poll_ms: 0,
            guide_revision: None,
        }
    }
}

#[derive(Default)]
pub struct BrowserUi {
    pub session: SessionState,
    pub control: ControlState,
    pub panes: BTreeMap<String, PaneRuntime>,
    /// Currently focused browser tab id (for IME, keyboard shortcuts, and clipboard).
    pub focused: Option<String>,
    /// Loopback development servers the host detected for browser start pages.
    pub local_servers: Vec<LocalDevServer>,
    /// Open right-click context menu `(tab_id, pointer_press)`.
    pub menu: Option<(String, PointerPress)>,
    /// Where in the viewport (its own points) the latest context menu opened.
    pub menu_point: Option<(f32, f32)>,
    /// Visible browser tab ids captured during the latest `view` pass.
    pub(crate) visible_now: RefCell<BTreeSet<String>>,
    /// Visible browser tab ids as of the last `pump_browsers` sync.
    pub(crate) reported_visible: BTreeSet<String>,
    /// Whether the app was rendered in phone layout on the latest `view` pass.
    pub(crate) phone_now: RefCell<bool>,
    /// Strings queued to write to the system clipboard on the next `pump_browsers(tx)`.
    pub(crate) pending_copy: Vec<String>,
    /// Rich clipboard writes (screenshot PNGs) queued for the next `pump_browsers(tx)`.
    pub(crate) pending_copy_rich: Vec<rune::ClipboardContent>,
    /// External URLs queued to open in the system browser on the next `pump_browsers(tx)`.
    pub(crate) pending_open_url: Vec<String>,
    /// When (State::now, ms) each consent ticket first showed in a pane strip;
    /// its answers arm [`controls::CONSENT_ARM_DELAY_MS`] later.
    pub(crate) consent_shown: BTreeMap<String, f64>,
    /// Embedded panes drawn in the latest `view` pass; `sync_browser_panes` adds them to
    /// the visible set.
    pub(crate) embedded_now: RefCell<BTreeSet<String>>,
    /// Panes closed while their `browser_tab_open` was on its way, with the owner
    /// `(projectId, sessionId)` the host needs to close the tab its reply names.
    pub(crate) closed_opening: BTreeMap<String, (String, Option<String>)>,
}

impl BrowserUi {
    /// Finds the local tab id backing a server `host_tab_id`.
    #[must_use]
    pub fn tab_for_host(&self, host_tab_id: &str) -> Option<String> {
        if self.panes.contains_key(host_tab_id) {
            return Some(host_tab_id.to_owned());
        }
        self.panes
            .iter()
            .find(|(_, rt)| rt.host_tab_id.as_deref() == Some(host_tab_id))
            .map(|(id, _)| id.clone())
    }
}
