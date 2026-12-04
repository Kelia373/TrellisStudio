use model::rail_peek::Target;

use crate::State;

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
    let mut s = State::default();
    s.rail.collapsed_drawn.set(true);
    s.peek_hover(Target::Chats("p".into()), true);
    s.rail_peek_tick(1.0);
    assert!(s.rail.peek.shown().is_some());
    s.peek_panel_hover(false);
    s.overlays.open(crate::rail::CHAT_MENU);
    s.rail_peek_tick(2.0);
    assert!(s.rail.peek.shown().is_some());
    s.overlays.close(crate::rail::CHAT_MENU);
    s.rail_peek_tick(2.1);
    assert_eq!(s.rail.peek.shown(), None);
}
