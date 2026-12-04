use model::projects::Project;
use model::rail_peek::Target;

use crate::State;

fn project(id: &str) -> Project {
    serde_json::from_value(serde_json::json!({ "id": id, "name": id, "color": "blue" })).expect("a project")
}

/// A collapsed rail with project `p` open.
fn with_project() -> State {
    let mut s = State::default();
    s.rail.collapsed_drawn.set(true);
    s.projects.store.projects.push(project("p"));
    s
}

#[test]
fn a_rail_drawn_expanded_drops_a_pending_panel() {
    let mut s = State::default();
    s.rail.collapsed_drawn.set(true);
    s.now = 1.0;
    s.peek_hover(Target::Card("p".into()), true);
    assert!(s.rail.peek.next().is_some());
    s.rail.collapsed_drawn.set(false);
    let (changed, next) = s.rail_peek_tick(1.1);
    assert!(changed);
    assert_eq!(next, None);
    assert_eq!(s.rail.peek.shown(), None);
}

#[test]
fn an_open_row_menu_holds_the_peek() {
    let mut s = with_project();
    s.peek_hover(Target::Card("p".into()), true);
    s.rail_peek_tick(1.0);
    assert!(s.rail.peek.shown().is_some());
    s.peek_panel_hover(false);
    s.overlays.open(crate::rail::PROJECT_MENU);
    s.rail_peek_tick(2.0);
    assert!(s.rail.peek.shown().is_some());
    s.overlays.close(crate::rail::PROJECT_MENU);
    s.rail_peek_tick(2.1);
    assert_eq!(s.rail.peek.shown(), None);
}

#[test]
fn a_removed_project_drops_its_shown_panel() {
    let mut s = with_project();
    s.peek_hover(Target::Card("p".into()), true);
    s.rail_peek_tick(1.0);
    assert_eq!(s.rail.peek.shown(), Some(&Target::Card("p".into())));
    s.projects.store.projects.clear();
    let (changed, next) = s.rail_peek_tick(1.1);
    assert!(changed);
    assert_eq!(next, None);
    assert_eq!(s.rail.peek.shown(), None);
}

#[test]
fn a_removed_project_drops_its_pending_panel() {
    let mut s = with_project();
    s.now = 1.0;
    s.peek_hover(Target::Card("p".into()), true);
    assert!(s.rail.peek.next().is_some());
    s.projects.store.projects.clear();
    let (changed, next) = s.rail_peek_tick(1.1);
    assert!(changed);
    assert_eq!(next, None);
    assert_eq!(s.rail.peek.next(), None);
    assert_eq!(s.rail_peek_tick(2.0).0, false);
    assert_eq!(s.rail.peek.shown(), None);
}

#[test]
fn a_chat_peek_with_no_chats_left_is_dropped() {
    let mut s = with_project();
    s.peek_hover(Target::Chats("p".into()), true);
    let (changed, _) = s.rail_peek_tick(1.0);
    assert!(changed);
    assert_eq!(s.rail.peek.shown(), None);
    assert_eq!(s.rail.peek.next(), None);
}
