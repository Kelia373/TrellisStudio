use super::approvals::{APPROVAL_GUARD_MS, Picks};

#[test]
fn the_guard_holds_for_400_ms_from_when_the_request_showed() {
    let mut picks = Picks::default();
    assert!(!picks.too_early("perm-1", 1_000.0), "a request never stamped is not held");
    picks.stamp_shown(&["perm-1".to_owned()], 1_000.0);
    assert!(picks.too_early("perm-1", 1_000.0 + APPROVAL_GUARD_MS - 1.0));
    assert!(!picks.too_early("perm-1", 1_000.0 + APPROVAL_GUARD_MS));
    assert!(!picks.too_early("perm-1", 900.0), "a clock that stepped back opens the guard");
    picks.stamp_shown(&["perm-1".to_owned()], 5_000.0);
    assert!(!picks.too_early("perm-1", 5_000.0), "staying on screen keeps the first stamp");
    picks.stamp_shown(&[], 6_000.0);
    picks.stamp_shown(&["perm-1".to_owned()], 7_000.0);
    assert!(picks.too_early("perm-1", 7_100.0), "showing again restarts it");
}

#[test]
fn forgetting_a_question_restores_it() {
    let mut picks = Picks::default();
    picks.set_minimized("q-1", true);
    assert!(picks.is_minimized("q-1"));
    picks.forget("q-1");
    assert!(!picks.is_minimized("q-1"));
}
