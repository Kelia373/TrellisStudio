//! Runtime state shared by the browser host's view, controls and socket replies.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use model::browser::{ControlState, LocalDevServer, SessionState};
use rune::{Pixels, PointerPress, TextEdit};
use serde_json::Value;

use super::console_gate::ReloadGate;
use super::controls::{FilePick, FindBar};

/// Pending `/ws` calls made by the browser pane host.
#[derive(Clone, Debug, PartialEq)]
pub enum BrowserWsPending {
    Open { tab_id: String },
    Attach { tab_id: String, host_tab_id: String },
    /// `generation` is the pane's console generation when the navigate was sent.
    Navigate { tab_id: String, generation: u64 },
    History { tab_id: String },
    Clipboard { tab_id: String, action: String },
    Close { host_tab_id: String },
    Resize { tab_id: String },
    Input,
    Console { tab_id: String, generation: u64 },
    Zoom { tab_id: String },
    Find { tab_id: String, query: String },
    Dialog { tab_id: String },
    FileChooser { tab_id: String },
    LocalServers,
    DebugEval { tab_id: String, expression: String },
}

/// One console message observed in a host browser tab.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserConsoleEntry {
    pub seq: u64,
    /// The host document epoch this message came from.
    pub epoch: Option<u64>,
    pub level: String,
    pub text: String,
    pub source: Option<String>,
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
    /// Console messages the host observed in the page, oldest first.
    pub console: Vec<BrowserConsoleEntry>,
    /// The host log cursor already read.
    pub console_cursor: u64,
    /// The next time (State::now, seconds) the owning view may poll the console.
    pub console_next_poll: f64,
    /// The page generation the console shows, bumped by every reload and host
    /// tab so a reply of an earlier page is dropped.
    pub console_generation: u64,
    /// The newest host document epoch a tab view or console entry has reported.
    /// Host `seq` survives navigation, so this is the local lower bound even
    /// when a commit projection and a console reply arrive out of order.
    pub console_epoch: Option<u64>,
    /// Which entries the latest preview reload keeps out (those of the document
    /// it replaced).
    pub console_reload: ReloadGate,
    /// Entries a pending reload keeps out until it settles, oldest first.
    pub console_held: Vec<BrowserConsoleEntry>,
    /// The `reload` value of the latest preview shown in this host tab.
    pub console_last_reload: Option<u64>,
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
            console: Vec::new(),
            console_cursor: 0,
            console_next_poll: 0.0,
            console_generation: 0,
            console_epoch: None,
            console_reload: ReloadGate::Open,
            console_held: Vec::new(),
            console_last_reload: None,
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
