use super::*;

fn chats(id: &str) -> Target {
    Target::Chats(id.to_owned())
}

#[test]
fn a_panel_opens_after_the_hover_intent_and_not_before() {
    let mut p = Peek::default();
    p.hover(chats("a"), true, 1.0);
    assert!(!p.tick(1.3, false));
    assert_eq!(p.shown(), None);
    assert_eq!(p.next(), Some(1.0 + OPEN_DELAY));
    assert!(p.tick(1.4, false));
    assert_eq!(p.shown(), Some(&chats("a")));
}

#[test]
fn leaving_before_the_delay_never_opens_it() {
    let mut p = Peek::default();
    p.hover(chats("a"), true, 1.0);
    p.hover(chats("a"), false, 1.2);
    assert!(!p.tick(2.0, false));
    assert_eq!(p.shown(), None);
    assert_eq!(p.next(), None);
}

#[test]
fn crossing_from_the_trigger_into_the_panel_keeps_it_open() {
    let mut p = Peek::default();
    p.hover(chats("a"), true, 0.0);
    p.tick(0.4, false);
    p.hover(chats("a"), false, 1.0);
    p.panel_hover(true, 1.05);
    assert!(!p.tick(1.5, false));
    assert_eq!(p.shown(), Some(&chats("a")));
    p.panel_hover(false, 2.0);
    assert!(!p.tick(2.05, false));
    assert!(p.tick(2.0 + CLOSE_DELAY, false));
    assert_eq!(p.shown(), None);
}

#[test]
fn an_open_row_menu_holds_the_peek_until_it_closes() {
    let mut p = Peek::default();
    p.hover(chats("a"), true, 0.0);
    p.tick(0.4, false);
    p.panel_hover(false, 1.0);
    assert!(!p.tick(2.0, true));
    assert_eq!(p.shown(), Some(&chats("a")));
    assert!(p.tick(2.1, false));
}

#[test]
fn another_trigger_swaps_the_panel_after_its_own_delay() {
    let mut p = Peek::default();
    p.hover(chats("a"), true, 0.0);
    p.tick(0.4, false);
    p.hover(chats("a"), false, 1.0);
    p.hover(Target::Card("b".into()), true, 1.0);
    p.tick(1.1, false);
    assert_eq!(p.shown(), None);
    p.tick(1.4, false);
    assert_eq!(p.shown(), Some(&Target::Card("b".into())));
    p.close();
    assert_eq!(p.shown(), None);
    assert_eq!(p.next(), None);
}

#[test]
fn a_held_close_that_is_already_due_asks_for_no_wake() {
    let mut p = Peek::default();
    p.hover(chats("a"), true, 0.0);
    p.tick(0.4, false);
    p.panel_hover(false, 1.0);
    assert!(!p.tick(2.0, true));
    assert_eq!(p.next_wake(2.0, true), None);
    assert_eq!(p.next_wake(2.0, false), Some(1.0 + CLOSE_DELAY));
    p.hover(chats("b"), true, 2.0);
    assert_eq!(p.next_wake(2.0, true), Some(2.0 + OPEN_DELAY));
}

#[test]
fn retain_drops_a_rejected_shown_or_pending_target() {
    let mut p = Peek::default();
    p.hover(Target::Card("a".into()), true, 0.0);
    p.tick(OPEN_DELAY, false);
    p.hover(Target::Card("b".into()), true, 1.0);
    assert!(!p.retain(|_| true));
    assert!(p.retain(|t| *t != Target::Card("a".into())));
    assert_eq!(p.shown(), None);
    assert_eq!(p.next(), Some(1.0 + OPEN_DELAY));
    assert!(p.retain(|_| false));
    assert_eq!(p.next(), None);
}
