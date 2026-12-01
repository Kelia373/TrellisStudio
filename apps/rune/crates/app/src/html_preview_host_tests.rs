use model::editor::html_preview::Shown;
use model::editor::{Event, Read, sha256_hex};
use serde_json::{Value, json};

use super::HtmlFetch;
use crate::State;

const PATH: &str = "/w/site/index.html";

/// A state with the site project active and `index.html` open and loaded.
fn opened() -> State {
    let mut s = State::default();
    let project: model::projects::Project = serde_json::from_value(json!({ "id": "site", "name": "site", "color": "blue", "path": "/w/site" })).expect("project");
    s.projects.store.projects.push(project);
    s.projects.store.active_project_id = "site".into();
    s.editors.open(PATH, None);
    let read = Read { content: "<p>a</p>".into(), modified_at: 1.0, content_hash: Some(sha256_hex("<p>a</p>")) };
    s.editors.step(Event::Loaded { path: PATH.into(), result: Ok(read) });
    s.editors.effects.clear();
    s
}

fn shown(s: &State, paths: &[&str]) {
    let mut now = s.html_previews.shown_now.borrow_mut();
    now.clear();
    now.extend(paths.iter().map(|p| (*p).to_owned()));
}

#[test]
fn an_html_file_opens_as_split_and_its_drawn_preview_gets_a_session_and_a_browser_pane() {
    let mut s = opened();
    assert_eq!(s.editors.html_mode(PATH), Some(ui::editor::HtmlMode::Split));
    shown(&s, &[PATH]);
    s.pump_html_previews(0.0);
    let preview = s.html_previews.previews.get(PATH).expect("a session for the drawn preview");
    let tab = preview.tab.clone();
    // No server in a test: the open fails at once and the pane says so.
    assert_eq!(preview.session.shown(), Shown::Failed);
    assert!(s.browser.panes.get(&tab).is_some_and(|rt| rt.embedded));
    // The workspace's tab reconciling leaves the embedded pane alone.
    s.workspace.files.open.clear();
    let mut tx = rune::Tx::default();
    s.pump_browsers(&mut tx);
    assert!(s.browser.panes.contains_key(&tab));
    // Not drawn any more (closed, hidden, or switched to Source): the session and pane go.
    shown(&s, &[]);
    s.pump_html_previews(1.0);
    assert!(s.html_previews.previews.is_empty());
    assert!(!s.browser.panes.contains_key(&tab));
}

#[test]
fn a_preview_with_no_project_or_no_loaded_file_opens_nothing() {
    let mut s = opened();
    s.projects.store.active_project_id = String::new();
    shown(&s, &[PATH, "/w/site/other.html"]);
    s.pump_html_previews(0.0);
    assert!(s.html_previews.previews.is_empty());
    assert!(s.browser.panes.is_empty());
}

#[test]
fn a_late_open_reply_for_a_preview_that_went_away_is_dropped() {
    let mut s = opened();
    let tag = HtmlFetch::Open { path: PATH.into(), tab: "html-preview-0".into(), generation: 0 };
    s.html_preview_replied(tag, Ok(json!({ "token": "t", "entry": "index.html" })));
    assert!(s.html_previews.previews.is_empty());
    s.html_preview_replied(HtmlFetch::Close, Ok(Value::Null));
}

#[test]
fn an_open_reply_for_an_earlier_instance_of_the_preview_does_not_fail_the_new_one() {
    let mut s = opened();
    s.host = None;
    shown(&s, &[PATH]);
    s.pump_html_previews(0.0);
    let first = s.html_previews.previews.get(PATH).map(|p| p.tab.clone()).expect("preview");
    shown(&s, &[]);
    s.pump_html_previews(1.0);
    shown(&s, &[PATH]);
    s.pump_html_previews(2.0);
    let second = s.html_previews.previews.get(PATH).map(|p| p.tab.clone()).expect("preview");
    assert_ne!(first, second);
    // Without a server the replacement's own open failed at once; put it back in the
    // state a pending open leaves it in (generation 0, Opening).
    s.html_previews.previews.get_mut(PATH).expect("preview").session = model::editor::html_preview::Session::new().0;
    assert_eq!(s.html_previews.previews[PATH].session.shown(), Shown::Opening);
    // The old instance's late failure is not this preview's.
    s.html_preview_replied(
        HtmlFetch::Open { path: PATH.into(), tab: first, generation: 0 },
        Err(client::http::HttpError::Network("gone".into())),
    );
    assert_eq!(s.html_previews.previews[PATH].session.shown(), Shown::Opening);
    // The same failure for the current instance does fail it.
    s.html_preview_replied(
        HtmlFetch::Open { path: PATH.into(), tab: second, generation: 0 },
        Err(client::http::HttpError::Network("gone".into())),
    );
    assert_eq!(s.html_previews.previews[PATH].session.shown(), Shown::Failed);
}
