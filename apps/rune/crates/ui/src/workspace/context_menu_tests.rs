use model::Ids;
use model::persistence::{TerminalInfo, hydrate};
use rune::{Cx, El, Env, PointerButton, Runtime, text};
use serde_json::{Value, json};

use super::*;
use crate::overlay;

struct Counter(u32);

impl Ids for Counter {
    fn next_id(&mut self) -> String {
        self.0 += 1;
        format!("id-{}", self.0)
    }
}

struct S {
    ws: Workspace,
}

fn lens(s: &mut S) -> &mut Workspace {
    &mut s.ws
}

fn view(s: &S, cx: &mut Cx<S>) -> El {
    let t = theme::tokens("termul", true);
    let mut layer = Vec::new();
    let empty = || text("empty");
    let body = super::view(
        &s.ws,
        lens,
        t,
        cx,
        Slots {
            leading: Vec::new(),
            empty: &empty,
            launcher: &|| text("launcher"),
            new_tab: NewTab::default(),
            tab: &|_| None,
            title: &|_| None,
            badge: &|_| 0,
            glyph: &|_| None,
            editor_busy: &|_| false,
            terminal_closing: &|_| false,
            reload_blocked: &|_| None,
            dark: true,
            caption: 0.0,
        },
        &mut layer,
    );
    overlay::root(body, layer)
}

fn file(path: &str, dirty: bool) -> Value {
    json!({
        "filePath": path, "cursorPosition": { "line": 1, "col": 1 }, "scrollTop": 0.0,
        "viewMode": "code", "isDirty": dirty, "lastModified": 1000.0
    })
}

fn fixture(tabs: Vec<Value>, files: Vec<Value>, active: &str) -> Runtime<S> {
    let record = json!({
        "_version": 1,
        "data": {
            "openFiles": files,
            "activeFilePath": Value::Null,
            "expandedDirs": [],
            "activeTabId": active,
            "paneLayout": { "type": "leaf", "id": "left", "tabs": tabs, "activeTabId": active },
            "activePaneId": "left"
        }
    });
    let live: Vec<TerminalInfo> = tabs
        .iter()
        .filter(|tab| tab.get("type").and_then(Value::as_str) == Some("terminal"))
        .filter_map(|tab| tab.get("terminalId").and_then(Value::as_str))
        .map(|id| TerminalInfo { id: id.to_owned(), name: String::new(), shell: String::new(), cwd: None })
        .collect();
    let mut ws = Workspace::new(Box::new(Counter(0)));
    let hydrated = hydrate(Some(record), Some("/p"), &live, None, ws.ids(), &mut Vec::new());
    ws.activate("p", Some(hydrated));
    let mut rt = Runtime::new(S { ws }, view, (1000.0, 700.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

fn mixed(dirty: bool) -> Runtime<S> {
    fixture(
        vec![
            json!({ "type": "editor", "filePath": "/p/a.md" }),
            json!({ "type": "terminal", "terminalId": "t1" }),
            json!({ "type": "terminal", "terminalId": "t2" }),
        ],
        vec![file("/p/a.md", dirty)],
        "edit-/p/a.md",
    )
}

fn settle(rt: &mut Runtime<S>) {
    for _ in 0..3 {
        rt.frame(0.016);
    }
}

fn element(rt: &Runtime<S>, key: &str) -> Option<rune::ElementInfo> {
    rt.elements().into_iter().find(|e| e.key.as_deref() == Some(key) && !e.exiting)
}

fn rect(rt: &Runtime<S>, key: &str) -> [f32; 4] {
    element(rt, key).unwrap_or_else(|| panic!("no element keyed {key}")).rect
}

fn press(rt: &mut Runtime<S>, key: &str) {
    let [x, y, w, h] = rect(rt, key);
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    rt.button_down(x, y, PointerButton::Primary);
    rt.button_up(x, y, PointerButton::Primary);
    settle(rt);
}

fn secondary(rt: &mut Runtime<S>, key: &str) {
    let [x, y, w, h] = rect(rt, key);
    let (x, y) = (x + w / 2.0, y + h / 2.0);
    rt.secondary_down(x, y);
    rt.secondary_up(x, y);
    settle(rt);
}

fn tab(id: &str) -> String {
    format!("tab-{id}")
}

fn ids(rt: &Runtime<S>) -> Vec<String> {
    model::workspace::leaves(rt.state.ws.root()).iter().flat_map(|leaf| leaf.tabs.iter().map(|tab| tab.id().to_owned())).collect()
}

#[test]
fn a_secondary_press_opens_the_terminal_tab_menu_at_the_press() {
    let mut rt = mixed(false);
    secondary(&mut rt, &tab("term-t1"));
    assert!(element(&rt, "tab-menu-term-t1-menu").is_some());
    assert!(element(&rt, "tab-menu-term-t1-item0").is_some(), "Rename");
    assert!(element(&rt, "tab-menu-term-t1-item1").is_some(), "Close");
    assert!(element(&rt, "tab-menu-term-t1-item8").is_some(), "Kill Process");
}

#[test]
fn rename_shows_the_inline_terminal_name_input() {
    let mut rt = mixed(false);
    secondary(&mut rt, &tab("term-t1"));
    press(&mut rt, "tab-menu-term-t1-item0");
    assert!(element(&rt, "tab-rename-term-t1").is_some());
    assert!(rt.state.ws.rename.is_some());
}

#[test]
fn close_all_terminals_asks_once_then_closes_only_terminals() {
    let mut rt = mixed(false);
    secondary(&mut rt, &tab("term-t1"));
    press(&mut rt, "tab-menu-term-t1-item3");
    assert!(element(&rt, "bulk-close-tabs-dialog").is_some());
    press(&mut rt, "confirm");
    assert_eq!(ids(&rt), vec!["edit-/p/a.md".to_owned()]);
}

#[test]
fn a_dirty_editor_in_a_bulk_close_waits_for_save_and_close() {
    let mut rt = mixed(true);
    secondary(&mut rt, &tab("edit-/p/a.md"));
    press(&mut rt, "tab-menu-edit-/p/a.md-item5");
    assert!(element(&rt, "bulk-close-tabs-dialog").is_some());
    press(&mut rt, "confirm");
    assert!(matches!(
        rt.state.ws.requests.as_slice(),
        [Request::SaveAndCloseBulk { .. }]
    ));
    assert_eq!(ids(&rt).len(), 3, "nothing closes before the saves land");
}

#[test]
fn close_other_tabs_closes_clean_tabs_immediately() {
    let mut rt = fixture(
        vec![
            json!({ "type": "editor", "filePath": "/p/a.md" }),
            json!({ "type": "editor", "filePath": "/p/b.md" }),
            json!({ "type": "editor", "filePath": "/p/c.md" }),
        ],
        vec![file("/p/a.md", false), file("/p/b.md", false), file("/p/c.md", false)],
        "edit-/p/a.md",
    );
    secondary(&mut rt, &tab("edit-/p/a.md"));
    press(&mut rt, "tab-menu-edit-/p/a.md-item4");
    assert_eq!(ids(&rt), vec!["edit-/p/a.md".to_owned()]);
}

#[test]
fn reload_this_chat_requests_a_session_reload() {
    let mut rt = fixture(
        vec![json!({ "type": "agent-chat", "id": "chat-s1", "sessionId": "s1" })],
        Vec::new(),
        "chat-s1",
    );
    secondary(&mut rt, &tab("chat-s1"));
    press(&mut rt, "tab-menu-chat-s1-item0");
    assert!(matches!(
        rt.state.ws.requests.as_slice(),
        [Request::ReloadChat { session_id }] if session_id == "s1"
    ));
}
