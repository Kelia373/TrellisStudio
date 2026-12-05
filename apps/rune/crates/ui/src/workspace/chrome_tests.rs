use model::Ids;
use model::persistence::{Hydrated, hydrate};
use rune::{Cx, El, Env, Runtime, text};
use serde_json::{Value, json};

use super::*;

struct Counter(u32);

impl Ids for Counter {
    fn next_id(&mut self) -> String {
        self.0 += 1;
        format!("id-{}", self.0)
    }
}

struct S {
    ws: Workspace,
    chat: ChatTab,
}

fn lens(s: &mut S) -> &mut Workspace {
    &mut s.ws
}

fn view(s: &S, cx: &mut Cx<S>) -> El {
    let t = theme::tokens("termul", true);
    let mut layer = Vec::new();
    let empty = || text("empty");
    let chat = s.chat;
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
            title: &|tab| matches!(tab, Tab::AgentChat { .. }).then(|| "My Chat".to_owned()),
            badge: &|_| 0,
            glyph: &|_| None,
            chat_tab: &move |_| chat,
            editor_busy: &|_| false,
            terminal_closing: &|_| false,
            reload_blocked: &|_| None,
            dark: true,
            caption: 0.0,
        },
        &mut layer,
    );
    crate::overlay::root(body, layer)
}

fn hydrated_project(ws: &mut Workspace) -> Hydrated {
    let record = json!({
        "_version": 1,
        "data": {
            "openFiles": [],
            "activeFilePath": Value::Null,
            "expandedDirs": [],
            "activeTabId": "chat-s1",
            "paneLayout": {
                "type": "leaf",
                "id": "left",
                "tabs": [{ "type": "agent-chat", "id": "chat-s1", "sessionId": "s1" }],
                "activeTabId": "chat-s1"
            },
            "activePaneId": "left"
        }
    });
    hydrate(
        Some(record),
        Some("/p"),
        &[],
        None,
        ws.ids(),
        &mut Vec::new(),
    )
}

fn fixture(chat: ChatTab) -> Runtime<S> {
    let mut ws = Workspace::new(Box::new(Counter(0)));
    let hydrated = hydrated_project(&mut ws);
    ws.activate("p", Some(hydrated));
    let mut rt = Runtime::new(S { ws, chat }, view, (1000.0, 700.0), Env::new(true, 1.0));
    for _ in 0..3 {
        rt.frame(0.016);
    }
    rt
}

fn element(rt: &Runtime<S>, key: &str) -> Option<rune::ElementInfo> {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
}

#[test]
fn a_working_chat_tab_spins_draws_the_live_edge_and_speaks_its_status() {
    let rt = fixture(ChatTab {
        status: ChatTabStatus::Working,
        busy: true,
        closed: false,
    });
    let status = element(&rt, "tab-status-chat-s1").expect("the status slot");
    assert_eq!(status.label.as_deref(), Some("Working"));
    assert!(element(&rt, "tab-spinner-chat-s1").is_some(), "the Working slot draws the spinner");
    assert!(element(&rt, "tab-live-chat-s1").is_some(), "the live edge");
    let tab = element(&rt, "tab-chat-s1").expect("the tab");
    assert_eq!(tab.label.as_deref(), Some("My Chat, Working"));
}

#[test]
fn needs_you_and_new_activity_use_their_own_dots_and_spoken_names() {
    let mut rt = fixture(ChatTab {
        status: ChatTabStatus::NeedsYou,
        busy: false,
        closed: false,
    });
    assert_eq!(
        element(&rt, "tab-status-chat-s1")
            .and_then(|e| e.label)
            .as_deref(),
        Some("Needs you")
    );
    assert_eq!(
        element(&rt, "tab-chat-s1").and_then(|e| e.label).as_deref(),
        Some("My Chat, Needs you")
    );
    assert!(element(&rt, "tab-live-chat-s1").is_none());
    assert!(element(&rt, "tab-spinner-chat-s1").is_none(), "Needs you replaces the spinner");
    let live_region = element(&rt, "tab-status-live-chat-s1").expect("the persistent live region");
    assert_eq!(live_region.role, "status");
    assert_eq!(live_region.label.as_deref(), Some("Needs you"));

    rt.update_if(|s, _| {
        s.chat.status = ChatTabStatus::NewActivity;
        true
    });
    rt.frame(0.016);
    assert_eq!(
        element(&rt, "tab-status-chat-s1")
            .and_then(|e| e.label)
            .as_deref(),
        Some("New activity")
    );
    assert_eq!(
        element(&rt, "tab-chat-s1").and_then(|e| e.label).as_deref(),
        Some("My Chat, New activity")
    );
    assert_eq!(
        element(&rt, "tab-status-live-chat-s1").and_then(|e| e.label).as_deref(),
        Some("New activity")
    );
}

#[test]
fn a_closed_chat_tab_dims_only_its_label() {
    let rt = fixture(ChatTab {
        status: ChatTabStatus::Idle,
        busy: false,
        closed: true,
    });
    let label = rt
        .elements()
        .into_iter()
        .find(|e| !e.exiting && e.text.as_deref() == Some("My Chat"))
        .expect("the tab label text");
    assert!(
        label.opacity < 0.61,
        "the label is muted, not struck through: {}",
        label.opacity
    );
    let tab = element(&rt, "tab-chat-s1").expect("the tab");
    assert_eq!(tab.label.as_deref(), Some("My Chat"));
}

#[test]
fn a_busy_chat_that_needs_you_keeps_the_live_edge_under_the_needs_you_dot() {
    // `alive={showWorking}` follows `turnBusy`, not the slot's priority.
    let rt = fixture(ChatTab {
        status: ChatTabStatus::NeedsYou,
        busy: true,
        closed: false,
    });
    assert!(element(&rt, "tab-live-chat-s1").is_some(), "the live edge is drawn while the turn runs");
    assert_eq!(
        element(&rt, "tab-status-chat-s1").and_then(|e| e.label).as_deref(),
        Some("Needs you")
    );
    assert!(element(&rt, "tab-spinner-chat-s1").is_none(), "the slot shows Needs you, not the spinner");
    assert_eq!(
        element(&rt, "tab-chat-s1").and_then(|e| e.label).as_deref(),
        Some("My Chat, Needs you")
    );
}
