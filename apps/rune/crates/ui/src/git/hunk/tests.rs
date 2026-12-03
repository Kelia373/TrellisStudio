use rune_kit::diff::parse;

use super::*;

const DIFF: &str = "diff --git a/foo.txt b/foo.txt\nindex 1111111..2222222 100644\n--- a/foo.txt\n+++ b/foo.txt\n@@ -1,3 +1,3 @@\n context line\n-old line\n+new line\n trailing context\n";

#[test]
fn one_action_carries_a_self_contained_patch_of_its_hunk() {
    let files = parse(DIFF);
    let actions = actions(DIFF, &files, "foo.txt");
    assert_eq!(actions.len(), 1);
    assert_eq!(actions[0].at, LineRef::new(Side::New, 1));
    assert_eq!(
        actions[0].patch,
        "--- a/foo.txt\n+++ b/foo.txt\n@@ -1,3 +1,3 @@\n context line\n-old line\n+new line\n trailing context\n"
    );
}

#[test]
fn every_hunk_gets_its_own_patch_in_order() {
    let diff = "--- a/foo.txt\n+++ b/foo.txt\n@@ -1,2 +1,2 @@\n ctx1\n-del1\n+add1\n@@ -10,2 +11,2 @@\n ctx2\n-del2\n+add2\n";
    let files = parse(diff);
    let actions = actions(diff, &files, "foo.txt");
    assert_eq!(actions.len(), 2);
    assert!(actions[0].patch.contains("@@ -1,2 +1,2 @@"));
    assert!(actions[1].patch.contains("@@ -10,2 +11,2 @@"));
    assert!(
        actions[1]
            .patch
            .starts_with("--- a/foo.txt\n+++ b/foo.txt\n")
    );
}

#[test]
fn a_deleted_line_that_looks_like_a_file_header_stays_in_the_body() {
    let diff = "--- a/foo.sql\n+++ b/foo.sql\n@@ -1,2 +1,2 @@\n context\n--- comment\n+-- new\n";
    let files = parse(diff);
    let actions = actions(diff, &files, "foo.sql");
    assert_eq!(actions.len(), 1);
    assert!(
        actions[0]
            .patch
            .contains(" context\n--- comment\n+-- new\n")
    );
}

#[test]
fn the_no_newline_marker_follows_the_line_it_marks() {
    let diff = "--- a/foo.txt\n+++ b/foo.txt\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
    let files = parse(diff);
    let actions = actions(diff, &files, "foo.txt");
    assert_eq!(actions.len(), 1);
    assert_eq!(
        actions[0]
            .patch
            .matches("\\ No newline at end of file")
            .count(),
        2
    );
}

#[test]
fn the_patch_preserves_the_raw_header_count_spelling_and_carriage_returns() {
    let diff = "--- a/foo.txt\n+++ b/foo.txt\n@@ -1 +1 @@ fn main\n-old\r\n+new\r\n";
    let files = parse(diff);
    let actions = actions(diff, &files, "foo.txt");
    assert_eq!(actions.len(), 1);
    assert!(actions[0].patch.contains("@@ -1 +1 @@ fn main\n"), "{}", actions[0].patch);
    assert!(actions[0].patch.contains("-old\r\n+new\r\n"), "{}", actions[0].patch);
}

#[test]
fn a_path_with_a_space_matches_its_tab_terminated_header() {
    let diff = "diff --git a/foo bar.txt b/foo bar.txt\nindex 1111111..2222222 100644\n--- a/foo bar.txt\t\n+++ b/foo bar.txt\t\n@@ -1 +1 @@\n-old\n+new\n";
    let files = parse(diff);
    let actions = actions(diff, &files, "foo bar.txt");
    assert_eq!(actions.len(), 1);
    assert!(actions[0].patch.contains("+++ b/foo bar.txt\n"));
}

#[test]
fn a_quoted_unicode_path_matches_its_decoded_file() {
    let diff = "diff --git \"a/\\303\\251 unicorn.txt\" \"b/\\303\\251 unicorn.txt\"\nindex 1111111..2222222 100644\n--- \"a/\\303\\251 unicorn.txt\"\t\n+++ \"b/\\303\\251 unicorn.txt\"\t\n@@ -1 +1 @@\n-old\n+new\n";
    let files = parse(diff);
    let actions = actions(diff, &files, "é unicorn.txt");
    assert_eq!(actions.len(), 1);
    assert!(actions[0].patch.contains("+++ b/é unicorn.txt\n"));
}

#[test]
fn binary_files_have_no_hunk_action() {
    let diff = "diff --git a/logo.png b/logo.png\nindex 1111111..2222222 100644\nBinary files a/logo.png and b/logo.png differ\n";
    let files = parse(diff);
    assert!(files[0].binary);
    assert!(actions(diff, &files, "logo.png").is_empty());
}

#[test]
fn partial_unstage_keeps_unselected_additions_as_context() {
    use rune_kit::diff::{DiffState, LineRange};
    let mut view = DiffState::new(parse(DIFF));
    view.set_selection(Some(LineRange::line(0, LineRef::new(Side::Old, 2))));
    let patch = selected_patch(&view, 0, 0, "foo.txt", true).unwrap();
    assert!(patch.contains("-old line\n new line\n"));
    assert!(!patch.contains("+new line"));
}

#[test]
fn context_selection_has_no_partial_patch() {
    use rune_kit::diff::{DiffState, LineRange};
    let mut view = DiffState::new(parse(DIFF));
    view.set_selection(Some(LineRange::line(0, LineRef::new(Side::New, 1))));
    assert!(selected_patch(&view, 0, 0, "foo.txt", false).is_none());
}

#[test]
fn partial_patch_refuses_nonfinal_context_without_newline() {
    use rune_kit::diff::{DiffState, LineRange};
    let mut view = DiffState::new(parse("--- a/foo.txt\n+++ b/foo.txt\n@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n"));
    view.set_selection(Some(LineRange::line(0, LineRef::new(Side::New, 1))));
    assert!(selected_patch(&view, 0, 0, "foo.txt", false).is_none());
}
