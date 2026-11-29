//! Link-chip previews (`useResolvedLinkPreviews` and `link-preview-api.ts`):
//! scan user messages and settled agent prose for bare web URLs, ask the host's
//! `/link/preview` once per URL, and settle the renderer-session cache. The
//! renderer never fetches the page itself, and logs name only the host.

use std::collections::BTreeSet;

use client::http::{HttpError, HttpRequest, Method};
use model::acp::types::{ChatMessage, Role};
use model::link_previews::{self, LinkPreview, LinkSegment};
use serde_json::{Value, json};
use ui::chat::message_text;
use ui::markdown::bare_urls;

use crate::State;
use crate::host::Fetch;

fn request(url: &str) -> HttpRequest {
    HttpRequest {
        method: Method::Post,
        path: "/link/preview".to_owned(),
        body: Some(json!({ "url": url })),
        command_id: None,
    }
}

fn user_urls(text: &str, out: &mut BTreeSet<String>) {
    for part in ui::composer::parse_display(text).parts {
        let ui::composer::Part::Text(text) = part else {
            continue;
        };
        for segment in link_previews::split_links(&text) {
            if let LinkSegment::Link(url) = segment {
                out.insert(url);
            }
        }
    }
}

fn message_urls(message: &ChatMessage, out: &mut BTreeSet<String>) {
    let text = message_text(message);
    match message.role {
        Role::User => user_urls(&text, out),
        Role::Agent if !message.streaming => {
            out.extend(bare_urls(&ui::markdown::agent_prose(&text, false)));
        }
        _ => {}
    }
}

/// The URLs this session state would resolve, deduplicated.
pub fn scan_urls(state: &model::acp::State) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for messages in state.messages.values() {
        for message in messages {
            message_urls(message, &mut out);
        }
    }
    out
}

impl State {
    /// Starts the preview reads newly visible bare links need.
    pub(crate) fn link_previews_tick(&mut self) {
        if self.host.is_none() {
            return;
        }
        let urls = scan_urls(&self.chat.acp);
        let mut sends = Vec::new();
        {
            let mut cache = self.chat.previews.borrow_mut();
            for url in urls {
                if cache.begin(&url) {
                    sends.push(url);
                }
            }
        }
        let Some(host) = &mut self.host else {
            return;
        };
        for url in sends {
            host.request(request(&url), Fetch::LinkPreview(url));
        }
    }

    /// Settles one preview read; every failure is the cache's null miss.
    pub(crate) fn link_preview_fetched(&mut self, url: String, result: Result<Value, HttpError>) {
        let host = link_previews::link_host(&url).unwrap_or_else(|| "(invalid)".to_owned());
        let preview = match result {
            Ok(value) => match serde_json::from_value::<Option<LinkPreview>>(value) {
                Ok(preview) => preview,
                Err(_) => {
                    log::warn!("[chat] link preview for {host} had an unreadable body");
                    None
                }
            },
            Err(_) => {
                log::info!("[chat] link preview for {host} did not resolve");
                None
            }
        };
        self.chat.previews.borrow_mut().settle(&url, preview);
    }
}

#[cfg(test)]
#[path = "link_previews_tests.rs"]
mod tests;
