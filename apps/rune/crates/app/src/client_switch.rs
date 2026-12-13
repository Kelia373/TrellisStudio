//! The way back from the Rune web client to the classic one. The server keeps the choice in a
//! per-device cookie: `/?ui=react` clears it and lands in the classic client, so nothing here
//! writes the synced app settings, and a broken Rune on one device never moves another.

use rune::El;
use serde_json::{Value, json};
use theme::Tokens;
use ui::settings::{Tone, card, described, empty_state, setting, switch_row, toned_notice};
use ui::{Button, ButtonSize, ButtonVariant};

use crate::State;

/// Where the switch goes: the server clears the cookie and serves the classic client.
pub(crate) const CLASSIC_URL: &str = "/?ui=react";
/// The palette row's id.
pub(crate) const PALETTE_ID: &str = "switch-to-classic-client";
pub(crate) const LABEL: &str = "Switch back to the classic client";

/// Only the web client has a classic page to go back to; the desktop app has its own handoff.
pub(crate) const OFFERED: bool = cfg!(any(target_arch = "wasm32", test));

impl State {
    /// Leaves Rune for the classic client on this device.
    pub(crate) fn switch_to_classic(&mut self) {
        log::info!("[client-switch] back to the classic client");
        page::go(CLASSIC_URL);
    }

    /// The server's build version from its OpenAPI description, asked once per page load.
    pub(crate) fn server_version(&self) -> Option<String> {
        page::server_version(self.first_run.config.as_ref(), self.waker.clone())
    }
}

/// The row that leaves for the classic client; `key` keeps each page's copy distinct.
fn switch_back_row(t: &'static Tokens, key: &str) -> El {
    setting(
        t,
        key,
        LABEL,
        "Open the classic client on this device. Other devices keep their own choice.",
        Some(
            Button::new("Switch back")
                .variant(ButtonVariant::Secondary)
                .size(ButtonSize::Xs)
                .build(t)
                .key(format!("{key}-button"))
                .label(LABEL)
                .on_press(|s: &mut State| s.switch_to_classic()),
        ),
    )
}

/// Settings → About's Experimental group: what this client is, and the way back.
pub(crate) fn about_group(s: &State, t: &'static Tokens) -> El {
    let line = match s.server_version() {
        Some(v) => format!("Experimental: the Rune client on Troupe {v}. You can switch back to the classic client at any time."),
        None => "Experimental: the Rune client. You can switch back to the classic client at any time.".to_owned(),
    };
    let notice = toned_notice(t, "experimental-notice", Tone::Info, &line);
    let back = switch_back_row(t, "switch-back");
    described(t, "experimental", "Experimental", "This client is still being built.", vec![], vec![notice, card(t, "experimental-card", vec![back])])
}

/// Settings → Experimental, the page React's Experimental mirrors: here the way back.
/// Settings → Experimental: the feature flags, then the way back to the classic
/// client (web only). A flag off hides its entry points; nothing else changes.
pub(crate) fn experimental_page(s: &State, t: &'static Tokens) -> Vec<El> {
    let features = described(
        t,
        "features",
        "Features",
        "Off by default. Turning one on adds its entry points; turning it off hides them and leaves the rest of the app as it was.",
        vec![],
        vec![card(t, "features-card", vec![
            feature(
                s,
                t,
                "experimental-api-via-opencode",
                "Model API providers through OpenCode",
                "Configure OpenAI-compatible or Anthropic providers as API keys and let OpenCode 2.x run the model channel. Needs OpenCode 2.0 or newer.",
                "experimentalApiViaOpenCode",
            ),
            feature(
                s,
                t,
                "experimental-bot",
                "Bot",
                "The bot surface, in preview. Nothing else in the app changes while it is off.",
                "experimentalBot",
            ),
        ])],
    );
    let clients = if OFFERED {
        let back = switch_back_row(t, "clients-switch-back");
        described(t, "clients", "Clients", "Applies to this device only. Other devices keep their own choice.", vec![], vec![card(t, "clients-card", vec![back])])
    } else {
        empty_state(t, "experimental-empty", "Zap", "Nothing to try yet", "Experiments show up here when this Troupe build offers them.", None)
    };
    vec![features, clients]
}

/// One feature flag: a switch bound to a boolean app setting (off by default).
fn feature(s: &State, t: &Tokens, key: &str, label: &str, description: &str, setting_key: &'static str) -> El {
    let on = s.settings.get(setting_key) != &Value::Bool(false);
    switch_row(t, key, label, description, on, move |e| {
        e.on_press(move |s: &mut State| s.set_setting(setting_key, json!(!on)))
    })
}

#[cfg(target_arch = "wasm32")]
mod page {
    use std::cell::RefCell;

    enum Ask {
        Idle,
        Asked,
        Got(String),
    }

    thread_local! {
        static VERSION: RefCell<Ask> = const { RefCell::new(Ask::Idle) };
    }

    pub fn go(url: &str) {
        if let Some(w) = web_sys::window() {
            let _ = w.location().assign(url);
        }
    }

    pub fn server_version(config: Option<&client::Config>, wake: Option<rune::Waker>) -> Option<String> {
        let ask = VERSION.with(|v| match &*v.borrow() {
            Ask::Got(version) => Some(Some(version.clone())),
            Ask::Asked => Some(None),
            Ask::Idle => None,
        });
        if let Some(known) = ask {
            return known;
        }
        let config = config?.clone();
        VERSION.with(|v| *v.borrow_mut() = Ask::Asked);
        wasm_bindgen_futures::spawn_local(async move {
            let version = client::web::http_get_bytes(&config, "/openapi.json")
                .await
                .ok()
                .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
                .and_then(|doc| doc["info"]["version"].as_str().map(str::to_owned));
            match version {
                Some(version) => {
                    VERSION.with(|v| *v.borrow_mut() = Ask::Got(version));
                    if let Some(wake) = wake {
                        wake();
                    }
                }
                None => log::warn!("[client-switch] the server version is unknown; About shows none"),
            }
        });
        None
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod page {
    use std::cell::RefCell;

    thread_local! {
        static WENT: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    pub fn go(url: &str) {
        WENT.with(|w| w.borrow_mut().push(url.to_owned()));
    }

    pub fn server_version(_: Option<&client::Config>, _: Option<rune::Waker>) -> Option<String> {
        None
    }

    /// The pages this thread asked to go to, oldest first.
    #[cfg(test)]
    pub fn went() -> Vec<String> {
        WENT.with(|w| w.borrow().clone())
    }
}

#[cfg(test)]
pub(crate) use page::went;
