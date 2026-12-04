//! Connects the Rune browser pane (`ui::browser` + `model::browser`) to the server's
//! browser host (`browser_tab_*` `/ws` requests and the `browser_screencast` watch).

mod chrome;
mod controls;
mod debug_console;
mod start_page;
mod state;
mod view;

use client::ws::Command;
use model::browser::{
    BrowserLoadError, BrowserTabView, ControlEvent, SessionEvent, ViewportPreset,
    normalize_browser_input_url, resolve_viewport_dimensions, step_control, step_session,
};
use model::workspace::Event as WorkspaceEvent;
use rune::TextEdit;
use serde_json::{Value, json};
use troupe_protocol::ws::{WsError, WsWatchName};
use ui::browser::{decode_base64_jpeg_capped, frame_cap};

use crate::State;
use crate::editor_host::epoch_ms;
use crate::sync::Pending;

use state::PaneRuntime;
pub(crate) use state::{BrowserConsoleEntry, BrowserUi, BrowserWsPending};

pub(super) fn now_u64() -> u64 {
    epoch_ms().max(0.0) as u64
}

impl State {
    /// Opens a new browser tab in `pane` (or the active pane), optionally navigating to `url`.
    pub fn open_browser_tab(&mut self, pane: Option<String>, url: Option<String>) {
        let Some(project_id) = self.active_project().map(|p| p.id.clone()) else {
            self.toast_error("Browser unavailable", "Select a project first.");
            return;
        };
        let tab_id = format!("browser-{}", self.workspace.ids().next_id());
        let initial_url = url
            .as_deref()
            .and_then(normalize_browser_input_url)
            .unwrap_or_default();
        step_session(
            &mut self.browser.session,
            SessionEvent::CreateTab(tab_id.clone(), initial_url.clone()),
            now_u64(),
        );
        self.browser
            .panes
            .insert(tab_id.clone(), PaneRuntime::new(project_id, &initial_url));
        self.browser.focused = Some(tab_id.clone());
        self.workspace
            .step(WorkspaceEvent::AddBrowserTab(tab_id.clone(), pane));
        log::info!("[browser] opened pane tab");
        if !initial_url.is_empty() {
            self.request_browser_open(&tab_id, &initial_url);
        } else {
            self.browser_refresh_local_servers();
        }
    }

    /// A browser pane `tab_id` that another view draws (see [`PaneRuntime::embedded`]),
    /// for the active project; false without one.
    pub(crate) fn open_embedded_browser(&mut self, tab_id: &str) -> bool {
        let Some(project_id) = self.active_project().map(|p| p.id.clone()) else {
            return false;
        };
        step_session(&mut self.browser.session, SessionEvent::CreateTab(tab_id.to_owned(), String::new()), now_u64());
        let mut rt = PaneRuntime::new(project_id, "");
        rt.embedded = true;
        self.browser.panes.insert(tab_id.to_owned(), rt);
        true
    }

    /// Drops the pane `id`: stops its screencast and closes its host tab.
    pub(crate) fn close_browser_runtime(&mut self, id: &str) {
        self.sync_browser_watch(id, false);
        if let Some(rt) = self.browser.panes.remove(id) {
            match rt.host_tab_id {
                Some(host_tab_id) => self.close_host_tab(host_tab_id, rt.project_id, rt.session_id),
                // The open reply closes the tab it names (`BrowserWsPending::Open`).
                None if rt.opening => {
                    self.browser.closed_opening.insert(id.to_owned(), (rt.project_id, rt.session_id));
                }
                None => {}
            }
        }
        step_session(&mut self.browser.session, SessionEvent::RemoveTab(id.to_owned()), now_u64());
        self.browser.reported_visible.remove(id);
        if self.browser.focused.as_deref() == Some(id) {
            self.browser.focused = None;
        }
    }

    fn close_host_tab(&mut self, host_tab_id: String, project_id: String, session_id: Option<String>) {
        let mut payload = json!({ "tabId": host_tab_id });
        if !project_id.is_empty() {
            payload["projectId"] = json!(project_id);
        }
        if let Some(sid) = session_id {
            payload["sessionId"] = json!(sid);
        }
        self.raw_call("browser_tab_close", payload, Pending::Browser(BrowserWsPending::Close { host_tab_id }));
    }

    /// Shows an HTML preview session's page in the embedded pane `tab_id`. The server
    /// builds the page's URL on its own loopback listener from the token, the one own-port
    /// URL its browser host loads (`browser_tab_navigate {preview}`).
    pub(crate) fn browser_show_preview(&mut self, tab_id: &str, token: &str, reload: u64) {
        let host_epoch = self
            .browser
            .session
            .tabs
            .get(tab_id)
            .and_then(|tab| tab.epoch);
        if let Some(rt) = self.browser.panes.get_mut(tab_id) {
            rt.console.clear();
            rt.console_generation += 1;
            rt.console_reload_epoch = host_epoch.into_iter().chain(rt.console_epoch).max();
        }
        let nav = json!({ "preview": { "token": token, "reload": reload } });
        self.browser_navigate_with(tab_id, nav, "about:blank");
    }

    /// Polls the console of a pane's host tab (`browser_tab_console`).
    pub(crate) fn request_browser_console(&mut self, tab_id: &str) {
        let Some(rt) = self.browser.panes.get(tab_id) else { return };
        let Some(host_tab_id) = rt.host_tab_id.clone() else { return };
        let cursor = rt.console_cursor;
        let generation = rt.console_generation;
        let payload = self.browser_tab_payload(tab_id, &host_tab_id, json!({ "cursor": cursor, "limit": 200 }));
        self.raw_call(
            "browser_tab_console",
            payload,
            Pending::Browser(BrowserWsPending::Console { tab_id: tab_id.to_owned(), generation }),
        );
    }

    /// Sends `nav` (`browser_tab_navigate`'s `url` or `preview`) to the pane's host tab;
    /// before the tab exists it opens one at `open_url` and keeps `nav` for its reply, so
    /// a navigation asked for while the open is on its way is not dropped.
    fn browser_navigate_with(&mut self, tab_id: &str, nav: Value, open_url: &str) {
        let Some(rt) = self.browser.panes.get_mut(tab_id) else { return };
        match rt.host_tab_id.clone() {
            Some(host_tab_id) => {
                let payload = self.browser_tab_payload(tab_id, &host_tab_id, nav);
                self.raw_call(
                    "browser_tab_navigate",
                    payload,
                    Pending::Browser(BrowserWsPending::Navigate {
                        tab_id: tab_id.to_owned(),
                    }),
                );
            }
            None if rt.opening => rt.queued_nav = Some(nav),
            None => {
                if nav.get("url").is_none() {
                    rt.queued_nav = Some(nav);
                }
                self.request_browser_open(tab_id, open_url);
            }
        }
    }

    /// Ensures a restored workspace `Tab::Browser` has a runtime entry in `self.browser`.
    pub(super) fn ensure_browser_tab(&mut self, tab_id: &str) {
        let project_id = self
            .active_project()
            .map(|p| p.id.clone())
            .unwrap_or_default();
        if !self.browser.session.tabs.contains_key(tab_id) {
            step_session(
                &mut self.browser.session,
                SessionEvent::CreateTab(tab_id.to_owned(), String::new()),
                now_u64(),
            );
        }
        self.browser
            .panes
            .entry(tab_id.to_owned())
            .or_insert_with(|| PaneRuntime::new(project_id, ""));
    }

    /// Navigates `tab_id` to `raw_url` (normalizing shorthand inputs like `:3000`).
    pub fn browser_navigate(&mut self, tab_id: &str, raw_url: &str) {
        if self.browser_read_only(tab_id) {
            return;
        }
        let Some(url) = normalize_browser_input_url(raw_url) else {
            return;
        };
        self.ensure_browser_tab(tab_id);
        step_session(
            &mut self.browser.session,
            SessionEvent::UpdateUrl(tab_id.to_owned(), url.clone()),
            now_u64(),
        );
        if let Some(rt) = self.browser.panes.get_mut(tab_id) {
            rt.url_edit = TextEdit::new(&url);
            rt.url_dirty = false;
            rt.status_note = None;
        }
        self.browser_navigate_with(tab_id, json!({ "url": url }), &url);
    }

    pub(super) fn request_browser_open(&mut self, tab_id: &str, url: &str) {
        let Some(rt) = self.browser.panes.get_mut(tab_id) else {
            return;
        };
        if rt.opening {
            return;
        }
        rt.opening = true;
        rt.status_note = None;
        let project_id = rt.project_id.clone();
        let session_id = rt.session_id.clone();
        let (w, h) = rt.measured;
        let mut payload = json!({
            "projectId": project_id,
            "url": url,
        });
        if let Some(sid) = session_id {
            payload["sessionId"] = json!(sid);
        }
        if w >= 64.0 && h >= 64.0 {
            payload["width"] = json!(w.round() as u32);
            payload["height"] = json!(h.round() as u32);
        }
        self.raw_call(
            "browser_tab_open",
            payload,
            Pending::Browser(BrowserWsPending::Open {
                tab_id: tab_id.to_owned(),
            }),
        );
    }

    /// Whether `tab_id` is read-only to the user: an agent controls it and the
    /// user has not stopped that agent. Mirrors React's `BrowserControls`
    /// (`agentControlled && !agentStopped`) and the server's drive gate.
    #[must_use]
    pub fn browser_read_only(&self, tab_id: &str) -> bool {
        let agent_controlled = self
            .browser
            .session
            .tabs
            .get(tab_id)
            .and_then(|t| t.agent_controlled)
            .unwrap_or(false);
        if !agent_controlled {
            return false;
        }
        let host_tab = self.browser.panes.get(tab_id).and_then(|rt| rt.host_tab_id.as_deref());
        let session = self
            .browser
            .control
            .agent_tab_session(tab_id)
            .or_else(|| host_tab.and_then(|h| self.browser.control.agent_tab_session(h)))
            .or_else(|| self.browser.panes.get(tab_id).and_then(|rt| rt.session_id.as_deref()));
        !session.is_some_and(|sid| self.browser.control.is_session_stopped(sid))
    }

    /// Sends a history navigation or reload command (`back` | `forward` | `reload` | `hardReload`).
    pub fn browser_history(&mut self, tab_id: &str, action: &str) {
        if self.browser_read_only(tab_id) {
            return;
        }
        let Some(host_tab_id) = self
            .browser
            .panes
            .get(tab_id)
            .and_then(|rt| rt.host_tab_id.clone())
        else {
            if action == "reload" || action == "hardReload" {
                if let Some(url) = self
                    .browser
                    .session
                    .tabs
                    .get(tab_id)
                    .map(|t| t.url.clone())
                    .filter(|u| !u.is_empty())
                {
                    self.request_browser_open(tab_id, &url);
                }
            }
            return;
        };
        let payload = self.browser_tab_payload(tab_id, &host_tab_id, json!({ "action": action }));
        self.raw_call(
            "browser_tab_history",
            payload,
            Pending::Browser(BrowserWsPending::History {
                tab_id: tab_id.to_owned(),
            }),
        );
    }

    /// Runs a page clipboard operation (`copy` | `cut` | `paste` | `select_all`).
    pub fn browser_clipboard(&mut self, tab_id: &str, action: &str, text: Option<String>) {
        if matches!(action, "cut" | "paste") && self.browser_read_only(tab_id) {
            return;
        }
        let Some(host_tab_id) = self
            .browser
            .panes
            .get(tab_id)
            .and_then(|rt| rt.host_tab_id.clone())
        else {
            return;
        };
        let mut extra = json!({ "action": action });
        if let Some(t) = text {
            extra["text"] = json!(t);
        }
        let payload = self.browser_tab_payload(tab_id, &host_tab_id, extra);
        self.raw_call(
            "browser_tab_clipboard",
            payload,
            Pending::Browser(BrowserWsPending::Clipboard {
                tab_id: tab_id.to_owned(),
                action: action.to_owned(),
            }),
        );
    }

    /// Sends one `PaneInput` JSON payload to `browser_tab_input`.
    pub fn browser_send_input(&mut self, tab_id: &str, event: Value) {
        if self.browser_read_only(tab_id) {
            return;
        }
        let Some(host_tab_id) = self
            .browser
            .panes
            .get(tab_id)
            .and_then(|rt| rt.host_tab_id.clone())
        else {
            return;
        };
        let payload = self.browser_tab_payload(tab_id, &host_tab_id, json!({ "event": event }));
        self.raw_call(
            "browser_tab_input",
            payload,
            Pending::Browser(BrowserWsPending::Input),
        );
    }

    /// Builds a pane request payload carrying `tabId`, optional `projectId`, and optional `sessionId`.
    pub(crate) fn browser_tab_payload(
        &self,
        tab_id: &str,
        host_tab_id: &str,
        mut extra: Value,
    ) -> Value {
        if let Some(obj) = extra.as_object_mut() {
            obj.insert("tabId".into(), json!(host_tab_id));
            if let Some(rt) = self.browser.panes.get(tab_id) {
                if !rt.project_id.is_empty() {
                    obj.insert("projectId".into(), json!(rt.project_id));
                }
                if let Some(sid) = &rt.session_id {
                    obj.insert("sessionId".into(), json!(sid));
                }
            }
        }
        extra
    }

    /// Applies the host's view of `tab_id` (a `tab_updated` push, or the
    /// `browser_tab_attach` reply): title, loading, agent control and the
    /// page dialog that blocks the page.
    fn browser_apply_host_view(&mut self, tab_id: &str, tab_val: &Value) {
        let Ok(mut view) = serde_json::from_value::<BrowserTabView>(tab_val.clone()) else {
            return;
        };
        view.tab_id = tab_id.to_owned();
        let updated_url = view.url.clone();
        let view_epoch = view.epoch;
        let was_loading = self.browser.session.tabs.get(tab_id).is_some_and(|t| t.loading);
        let loaded = was_loading && !view.loading;
        step_session(&mut self.browser.session, SessionEvent::ApplyView(view), now_u64());
        self.browser_dialog_changed(tab_id);
        if loaded {
            self.browser_reapply_zoom(tab_id);
        }
        if let Some(rt) = self.browser.panes.get_mut(tab_id) {
            if let Some(epoch) = view_epoch {
                let newest = rt.console_epoch.map_or(epoch, |seen| seen.max(epoch));
                rt.console_epoch = Some(newest);
                rt.console.retain(|entry| entry.epoch.is_some_and(|entry_epoch| entry_epoch >= newest));
            }
            if !rt.url_dirty && !updated_url.is_empty() {
                rt.url_edit = TextEdit::new(&updated_url);
            }
        }
    }

    /// Handles a `WatchState` / `WatchDelta` frame on `WsWatchName::BrowserScreencast`.
    pub(crate) fn browser_screencast_frame(&mut self, scope: &str, payload: &Value) {
        let Some(tab_id) = self.browser.tab_for_host(scope) else {
            return;
        };
        if let Some(event) = payload.get("event").and_then(Value::as_str) {
            match event {
                "tab_updated" => {
                    if let Some(tab_val) = payload.get("tab") {
                        self.browser_apply_host_view(&tab_id, tab_val);
                    }
                }
                "tab_closed" => {
                    log::warn!("[browser] host tab closed or renderer exited");
                    if let Some(rt) = self.browser.panes.get_mut(&tab_id) {
                        rt.host_tab_id = None;
                        rt.watching = false;
                        rt.has_frame = false;
                        rt.last_size = None;
                    }
                    step_session(
                        &mut self.browser.session,
                        SessionEvent::SetCrashed(tab_id, true),
                        now_u64(),
                    );
                }
                _ => {}
            }
            return;
        }
        let Some(encoded) = payload.get("data").and_then(Value::as_str) else {
            return;
        };
        // Bound the frame by the pane it paints into (the larger of its laid-out
        // size and the viewport last requested), before decoding allocates.
        let pane = self.browser.panes.get(&tab_id).map_or((0.0, 0.0), |rt| {
            let (lw, lh) = rt
                .last_size
                .map_or((0.0, 0.0), |(w, h, _)| (w as f32, h as f32));
            (rt.measured.0.max(lw), rt.measured.1.max(lh))
        });
        let Some(frame) = decode_base64_jpeg_capped(encoded, frame_cap(pane)) else {
            log::warn!("[browser] refused or failed to decode screencast frame");
            return;
        };
        if let Some(rt) = self.browser.panes.get_mut(&tab_id) {
            rt.pixels.set(frame.width, frame.height, frame.rgba);
            rt.has_frame = true;
            rt.status_note = None;
        }
    }

    /// Handles `/ws` replies for browser pane requests.
    pub(crate) fn browser_ws_reply(
        &mut self,
        pending: BrowserWsPending,
        result: Result<Option<Value>, WsError>,
    ) {
        match pending {
            BrowserWsPending::Open { tab_id } => {
                let closed = self.browser.closed_opening.remove(&tab_id);
                if let Some(rt) = self.browser.panes.get_mut(&tab_id) {
                    rt.opening = false;
                }
                match result {
                    Ok(Some(v)) => {
                        let Some(host_tab_id) = v.get("tabId").and_then(Value::as_str).map(str::to_owned) else {
                            log::warn!("[browser] browser_tab_open reply missing tabId");
                            return;
                        };
                        let Some(rt) = self.browser.panes.get_mut(&tab_id) else {
                            // The pane closed while the tab opened: nobody claims it, so close it.
                            if let Some((project_id, session_id)) = closed {
                                log::info!("[browser] closing a host tab opened for a closed pane");
                                self.close_host_tab(host_tab_id, project_id, session_id);
                            }
                            return;
                        };
                        rt.host_tab_id = Some(host_tab_id.clone());
                        rt.last_size = None;
                        rt.status_note = None;
                        rt.console.clear();
                        rt.console_cursor = 0;
                        rt.console_generation += 1;
                        rt.console_epoch = None;
                        rt.console_reload_epoch = None;
                        if let Some(nav) = rt.queued_nav.take() {
                            let payload = self.browser_tab_payload(&tab_id, &host_tab_id, nav);
                            self.raw_call(
                                "browser_tab_navigate",
                                payload,
                                Pending::Browser(BrowserWsPending::Navigate { tab_id: tab_id.clone() }),
                            );
                        }
                        if let Some(tab_val) = v.get("tab")
                            && let Ok(mut view) = serde_json::from_value::<BrowserTabView>(tab_val.clone())
                        {
                            view.tab_id = tab_id.clone();
                            step_session(&mut self.browser.session, SessionEvent::ApplyView(view), now_u64());
                        }
                        log::info!("[browser] opened host tab");
                        self.sync_browser_watch(&tab_id, true);
                        self.maybe_resize_browser(&tab_id);
                    }
                    Ok(None) => {}
                    Err(e) => {
                        log::warn!("[browser] browser_tab_open failed: {}", e.code);
                        if let Some(rt) = self.browser.panes.get_mut(&tab_id) {
                            rt.status_note = Some(e.message.clone());
                            rt.queued_nav = None;
                        }
                        let host = self
                            .browser
                            .session
                            .tabs
                            .get(&tab_id)
                            .map(|t| model::browser::display_host(&t.url))
                            .unwrap_or_default();
                        step_session(
                            &mut self.browser.session,
                            SessionEvent::SetLoadError(
                                tab_id,
                                Some(BrowserLoadError {
                                    code: e.code,
                                    host,
                                    port: None,
                                    message: e.message,
                                }),
                            ),
                            now_u64(),
                        );
                    }
                }
            }
            BrowserWsPending::Attach {
                tab_id,
                host_tab_id,
            } => match result {
                Ok(reply) => {
                    log::info!("[browser] re-attached host tab");
                    if let Some(rt) = self.browser.panes.get_mut(&tab_id) {
                        rt.host_tab_id = Some(host_tab_id);
                        rt.watching = false;
                    }
                    // The tab as the host holds it now: a dialog the page
                    // opened while the pane was away shows at once.
                    if let Some(tab_val) = reply.as_ref().and_then(|r| r.get("tab")) {
                        self.browser_apply_host_view(&tab_id, tab_val);
                    }
                    if self.browser.reported_visible.contains(&tab_id) {
                        self.sync_browser_watch(&tab_id, true);
                    }
                }
                Err(e) => {
                    log::warn!("[browser] browser_tab_attach failed: {}", e.code);
                    if let Some(rt) = self.browser.panes.get_mut(&tab_id) {
                        rt.host_tab_id = None;
                        rt.watching = false;
                        rt.has_frame = false;
                    }
                    step_session(
                        &mut self.browser.session,
                        SessionEvent::SetCrashed(tab_id, true),
                        now_u64(),
                    );
                }
            },
            BrowserWsPending::Navigate { tab_id } => {
                if let Err(e) = result {
                    log::warn!("[browser] browser_tab_navigate failed: {}", e.code);
                    let host = self
                        .browser
                        .session
                        .tabs
                        .get(&tab_id)
                        .map(|t| model::browser::display_host(&t.url))
                        .unwrap_or_default();
                    step_session(
                        &mut self.browser.session,
                        SessionEvent::SetLoadError(
                            tab_id,
                            Some(BrowserLoadError {
                                code: e.code,
                                host,
                                port: None,
                                message: e.message,
                            }),
                        ),
                        now_u64(),
                    );
                }
            }
            BrowserWsPending::History { tab_id } => match result {
                Ok(Some(v)) => {
                    let back = v.get("canGoBack").and_then(Value::as_bool).unwrap_or(false);
                    let fwd = v.get("canGoForward").and_then(Value::as_bool).unwrap_or(false);
                    step_session(
                        &mut self.browser.session,
                        SessionEvent::SetNavCapabilities(tab_id, back, fwd),
                        now_u64(),
                    );
                }
                Ok(None) => {}
                Err(e) => log::warn!("[browser] browser_tab_history failed: {}", e.code),
            },
            BrowserWsPending::Clipboard { action, .. } => match result {
                Ok(Some(v)) => {
                    if let Some(text) = v.get("text").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        self.browser.pending_copy.push(text.to_owned());
                    }
                }
                Ok(None) => {}
                Err(e) => log::warn!(
                    "[browser] browser_tab_clipboard({action}) failed: {}",
                    e.code
                ),
            },
            BrowserWsPending::Console { tab_id, generation } => {
                if let Ok(Some(v)) = result {
                    let entries = v.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
                    if let Some(rt) = self.browser.panes.get_mut(&tab_id)
                        && rt.console_generation == generation
                    {
                        let before = rt.console_cursor;
                        if let Some(cursor) = v.get("cursor").and_then(Value::as_u64) {
                            rt.console_cursor = rt.console_cursor.max(cursor);
                        }
                        for entry in entries {
                            let seq = entry.get("seq").and_then(Value::as_u64).unwrap_or(0);
                            let epoch = entry.get("epoch").and_then(Value::as_u64);
                            let newest_before = rt.console_epoch;
                            if let Some(epoch) = epoch {
                                rt.console_epoch = Some(rt.console_epoch.map_or(epoch, |seen| seen.max(epoch)));
                            }
                            let older_than_known = epoch.is_some_and(|epoch| newest_before.is_some_and(|newest| epoch < newest));
                            let stale_document = older_than_known
                                || match (rt.console_reload_epoch, epoch) {
                                    (Some(reload), Some(epoch)) => epoch <= reload,
                                    // The host always tags entries; without the tag this reply
                                    // cannot prove it is not the document the reload replaced.
                                    (Some(_), None) => true,
                                    (None, _) => false,
                                };
                            if seq <= before || stale_document {
                                continue;
                            }
                            rt.console.push(BrowserConsoleEntry {
                                seq,
                                epoch,
                                level: entry.get("level").and_then(Value::as_str).unwrap_or("log").to_owned(),
                                text: entry.get("text").and_then(Value::as_str).unwrap_or_default().to_owned(),
                                source: entry.get("source").and_then(Value::as_str).map(str::to_owned),
                            });
                            rt.console_cursor = rt.console_cursor.max(seq);
                        }
                        if rt.console.len() > 500 {
                            let extra = rt.console.len() - 500;
                            rt.console.drain(..extra);
                        }
                    }
                }
            }
            BrowserWsPending::Zoom { tab_id } => self.browser_zoom_reply(&tab_id, result),
            BrowserWsPending::Find { tab_id, query } => {
                self.browser_find_reply(&tab_id, &query, result)
            }
            BrowserWsPending::Dialog { tab_id } => self.browser_dialog_reply(&tab_id, result),
            BrowserWsPending::FileChooser { tab_id } => {
                self.browser_file_chooser_reply(&tab_id, result)
            }
            BrowserWsPending::DebugEval { tab_id, expression } => {
                self.browser_debug_eval_reply(&tab_id, &expression, result);
            }
            BrowserWsPending::LocalServers => self.browser_local_servers_reply(result),
            BrowserWsPending::Close { .. }
            | BrowserWsPending::Resize { .. }
            | BrowserWsPending::Input => {
                if let Err(e) = result {
                    log::warn!("[browser] pane request failed: {}", e.code);
                }
            }
        }
    }

    /// Handles raw server events relevant to browser tabs (`browser_agent_tab`, `browser_stop_changed`).
    pub(crate) fn browser_raw_event(&mut self, _sid: Option<String>, kind: &str, payload: Value) {
        match kind {
            "browser_agent_tab" => {
                let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
                let tab_id = payload.get("tabId").and_then(Value::as_str).unwrap_or("");
                let session_id = payload.get("sessionId").and_then(Value::as_str).unwrap_or("");
                if tab_id.is_empty() {
                    return;
                }
                match action {
                    "opened" => {
                        if !session_id.is_empty() {
                            step_control(
                                &mut self.browser.control,
                                ControlEvent::TrackAgentTab(tab_id.to_owned(), session_id.to_owned()),
                            );
                        }
                        let project_id = payload
                            .get("projectId")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| self.active_project().map(|p| p.id.clone()))
                            .unwrap_or_default();
                        let url = payload
                            .get("url")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        step_session(
                            &mut self.browser.session,
                            SessionEvent::CreateTab(tab_id.to_owned(), url.clone()),
                            now_u64(),
                        );
                        step_session(
                            &mut self.browser.session,
                            SessionEvent::SetAgentControlled(tab_id.to_owned(), true),
                            now_u64(),
                        );
                        let mut rt = PaneRuntime::new(project_id.clone(), &url);
                        rt.session_id = (!session_id.is_empty()).then(|| session_id.to_owned());
                        rt.host_tab_id = Some(tab_id.to_owned());
                        self.browser.panes.insert(tab_id.to_owned(), rt);
                        let attach = self.browser_tab_payload(tab_id, tab_id, json!({}));
                        self.raw_call(
                            "browser_tab_attach",
                            attach,
                            Pending::Browser(BrowserWsPending::Attach {
                                tab_id: tab_id.to_owned(),
                                host_tab_id: tab_id.to_owned(),
                            }),
                        );
                        self.workspace.step(WorkspaceEvent::OpenAgentBrowserTab(
                            tab_id.to_owned(),
                            (!project_id.is_empty()).then_some(project_id),
                        ));
                    }
                    "closed" => {
                        step_control(
                            &mut self.browser.control,
                            ControlEvent::UntrackAgentTab(tab_id.to_owned()),
                        );
                        self.sync_browser_watch(tab_id, false);
                        self.browser.panes.remove(tab_id);
                        step_session(
                            &mut self.browser.session,
                            SessionEvent::RemoveTab(tab_id.to_owned()),
                            now_u64(),
                        );
                        self.workspace
                            .step(WorkspaceEvent::RemoveTab(format!("browser-{tab_id}")));
                    }
                    _ => {}
                }
            }
            "browser_stop_changed" => {
                if let Some(session_id) = payload.get("sessionId").and_then(Value::as_str) {
                    let stopped = payload
                        .get("stopped")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    step_control(
                        &mut self.browser.control,
                        ControlEvent::SetStopped(session_id.to_owned(), stopped),
                    );
                }
            }
            _ => {}
        }
    }

    /// Re-attaches every open browser pane after `/ws` reconnects.
    pub(crate) fn browser_reconnected(&mut self) {
        let tabs: Vec<(String, String)> = self
            .browser
            .panes
            .iter()
            .filter_map(|(id, rt)| rt.host_tab_id.clone().map(|h| (id.clone(), h)))
            .collect();
        for (tab_id, host_tab_id) in tabs {
            let payload = self.browser_tab_payload(&tab_id, &host_tab_id, json!({}));
            self.raw_call(
                "browser_tab_attach",
                payload,
                Pending::Browser(BrowserWsPending::Attach {
                    tab_id,
                    host_tab_id,
                }),
            );
        }
    }

    pub(super) fn sync_browser_watch(&mut self, tab_id: &str, want: bool) {
        let Some(rt) = self.browser.panes.get_mut(tab_id) else {
            return;
        };
        let Some(host_tab_id) = rt.host_tab_id.clone() else {
            return;
        };
        if rt.watching == want {
            return;
        }
        rt.watching = want;
        let cmd = if want {
            Command::Watch {
                watch: WsWatchName::BrowserScreencast,
                scope: host_tab_id,
            }
        } else {
            Command::Unwatch {
                watch: WsWatchName::BrowserScreencast,
                scope: host_tab_id,
            }
        };
        self.send(cmd);
    }

    pub(super) fn maybe_resize_browser(&mut self, tab_id: &str) {
        let phone = *self.browser.phone_now.borrow();
        let Some(rt) = self.browser.panes.get(tab_id) else {
            return;
        };
        let Some(host_tab_id) = rt.host_tab_id.clone() else {
            return;
        };
        let tab = self.browser.session.tabs.get(tab_id);
        let preset = tab.map_or(ViewportPreset::Desktop, |t| t.viewport_preset);
        let (target_w, target_h, mobile) = if let Some(tab) = tab
            && preset != ViewportPreset::Desktop
        {
            let dims = resolve_viewport_dimensions(
                tab.viewport_preset,
                tab.viewport_orientation,
                tab.custom_viewport_width,
            );
            (
                dims.target_width.unwrap_or(390),
                dims.target_height.unwrap_or(844),
                preset == ViewportPreset::Mobile || phone,
            )
        } else {
            let w = rt.measured.0.round() as u32;
            let h = rt.measured.1.round() as u32;
            if w < 64 || h < 64 {
                return;
            }
            (w.min(4096), h.min(4096), phone)
        };
        if rt.last_size == Some((target_w, target_h, mobile)) {
            return;
        }
        if let Some(rt_mut) = self.browser.panes.get_mut(tab_id) {
            rt_mut.last_size = Some((target_w, target_h, mobile));
        }
        let payload = self.browser_tab_payload(
            tab_id,
            &host_tab_id,
            json!({ "width": target_w, "height": target_h, "mobile": mobile }),
        );
        self.raw_call(
            "browser_tab_resize",
            payload,
            Pending::Browser(BrowserWsPending::Resize {
                tab_id: tab_id.to_owned(),
            }),
        );
    }
}

#[cfg(test)]
mod controls_tests;
#[cfg(test)]
mod tests;
