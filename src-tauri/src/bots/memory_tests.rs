//! The memory tools: a dated line per fact, a topic file for detail, and a
//! forget that removes only what it matched.

use std::fs;

use super::memory::{MAX_FACT_CHARS, MIN_FORGET_CHARS};
use crate::bots::memory;

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("MEMORY.md"),
        "<!-- One fact per line, starting with the date. -->\n",
    )
    .unwrap();
    dir
}

fn memory_text(dir: &tempfile::TempDir) -> String {
    fs::read_to_string(dir.path().join("MEMORY.md")).unwrap()
}

#[test]
fn a_saved_fact_is_a_dated_line_under_the_comment() {
    let dir = fixture();

    let saved = memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();

    assert!(saved.appended);
    assert_eq!(saved.line, "2026-12-13 prefers small diffs");
    let text = memory_text(&dir);
    assert!(text.contains("<!-- One fact per line"), "the comment survives");
    assert!(text.contains("2026-12-13 prefers small diffs\n"));
    let daily = fs::read_to_string(dir.path().join("memory/2026-12-13.md")).unwrap();
    assert!(daily.contains("- 2026-12-13 | prefers small diffs"), "{daily}");
}

#[test]
fn daily_memory_log_tracks_facts_idempotently_and_blocks_secrets() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();
    let saved = memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();
    assert!(!saved.appended);
    let daily = fs::read_to_string(dir.path().join("memory/2026-12-13.md")).unwrap();
    assert_eq!(daily.matches("- 2026-12-13 | prefers small diffs").count(), 1);

    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-14").unwrap();
    let next_day = fs::read_to_string(dir.path().join("memory/2026-12-14.md")).unwrap();
    assert!(next_day.contains("- 2026-12-14 | prefers small diffs"), "{next_day}");

    let secret = "token sk-abcdefghijklmnopqrstuvwx must stay out";
    assert!(memory::save(dir.path(), secret, None, None, "2026-12-15").is_err());
    assert!(!dir.path().join("memory/2026-12-15.md").exists());
}

#[test]
fn saving_the_same_fact_again_moves_its_date_instead_of_adding_a_line() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-01").unwrap();

    let saved =
        memory::save(dir.path(), "  Prefers small diffs  ", None, None, "2026-12-13").unwrap();

    assert!(!saved.appended);
    let text = memory_text(&dir);
    assert_eq!(
        text.to_lowercase().matches("prefers small diffs").count(),
        1,
        "{text}"
    );
    assert!(text.contains("2026-12-13 Prefers small diffs"), "{text}");
    assert!(!text.contains("2026-12-01"), "{text}");
}

#[test]
fn an_empty_fact_a_bad_date_or_a_credential_is_refused() {
    let dir = fixture();

    assert_eq!(
        memory::save(dir.path(), "   ", None, None, "2026-12-13").unwrap_err().code(),
        "BOT_INVALID_INPUT"
    );
    assert_eq!(
        memory::save(dir.path(), "a fact", None, None, "13/12/2026").unwrap_err().code(),
        "BOT_INVALID_INPUT"
    );
    let long = "x".repeat(MAX_FACT_CHARS + 1);
    assert_eq!(
        memory::save(dir.path(), &long, None, None, "2026-12-13").unwrap_err().code(),
        "BOT_INVALID_INPUT"
    );
    let secret = "the key is sk-abcdefghijklmnopqrstuvwx and it works";
    let error = memory::save(dir.path(), secret, None, None, "2026-12-13").unwrap_err();
    assert_eq!(error.code(), "BOT_INVALID_INPUT");
    assert!(error.detail().contains("vault"), "{}", error.detail());
    assert!(!memory_text(&dir).contains("sk-"), "nothing was written");
}

#[test]
fn a_topic_saves_the_detail_in_its_own_file() {
    let dir = fixture();

    let saved = memory::save(
        dir.path(),
        "chose A over B for the parser",
        Some("decisions"),
        Some("A handles the nested case; B needed a rewrite."),
        "2026-12-13",
    )
    .unwrap();

    assert_eq!(saved.topic.as_deref(), Some("memory/decisions.md"));
    let detail = fs::read_to_string(dir.path().join("memory/decisions.md")).unwrap();
    assert!(detail.starts_with("## 2026-12-13"));
    assert!(detail.contains("A handles the nested case"));
    assert!(memory_text(&dir).contains("chose A over B"));
}

#[test]
fn a_topic_name_that_is_not_one_is_refused_before_anything_is_written() {
    let dir = fixture();

    let error = memory::save(dir.path(), "a fact", Some("../../etc"), None, "2026-12-13").unwrap_err();

    assert_eq!(error.code(), "BOT_FILE_NOT_ALLOWED");
}

#[test]
fn forget_removes_only_the_matching_lines_and_counts_them() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-01").unwrap();
    memory::save(dir.path(), "ships on Fridays", None, None, "2026-12-02").unwrap();
    memory::save(dir.path(), "prefers small diffs and short commits", None, None, "2026-12-03")
        .unwrap();

    let removed = memory::forget(dir.path(), "small diffs").unwrap();

    assert_eq!(removed, 2);
    let text = memory_text(&dir);
    assert!(!text.contains("small diffs"));
    assert!(text.contains("ships on Fridays"), "{text}");
    assert!(text.contains("<!-- One fact per line"), "the comment survives");
}

#[test]
fn forget_is_case_insensitive_and_a_miss_changes_nothing() {
    let dir = fixture();
    memory::save(dir.path(), "Ships on Fridays", None, None, "2026-12-02").unwrap();
    let before = memory_text(&dir);

    assert_eq!(memory::forget(dir.path(), "fridays").unwrap(), 1);
    assert_eq!(memory::forget(dir.path(), "nothing here").unwrap(), 0);
    assert!(!memory_text(&dir).contains("Fridays"));
    assert_ne!(before, memory_text(&dir));
}

#[test]
fn a_needle_shorter_than_the_minimum_is_refused() {
    let dir = fixture();
    assert_eq!(
        memory::forget(dir.path(), &"a".repeat(MIN_FORGET_CHARS - 1)).unwrap_err().code(),
        "BOT_INVALID_INPUT"
    );
    assert_eq!(memory::forget(dir.path(), "  ").unwrap_err().code(), "BOT_INVALID_INPUT");
}

#[test]
fn forgetting_from_a_bot_with_no_memory_file_settles_at_zero() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(memory::forget(dir.path(), "anything").unwrap(), 0);
}

#[test]
fn a_saved_line_wiped_by_a_plain_file_write_is_restored_before_reading() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();
    assert!(dir.path().join(".trellis/memory-snapshot.json").is_file());

    // Simulate an agent rewriting MEMORY.md with an ordinary file tool.
    fs::write(
        dir.path().join("MEMORY.md"),
        "<!-- One fact per line, starting with the date. -->\n",
    )
    .unwrap();
    memory::guard(dir.path());

    let text = memory_text(&dir);
    assert!(text.contains("2026-12-13 prefers small diffs"), "{text}");
    assert!(text.contains("<!-- One fact per line"), "the comment survives");
}

#[test]
fn a_save_restores_wiped_history_before_appending_the_new_fact() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();
    fs::write(dir.path().join("MEMORY.md"), "").unwrap();

    memory::save(dir.path(), "ships on Fridays", None, None, "2026-12-14").unwrap();

    let text = memory_text(&dir);
    assert!(text.contains("2026-12-13 prefers small diffs"), "{text}");
    assert!(text.contains("2026-12-14 ships on Fridays"), "{text}");
}

#[test]
fn forget_is_authorized_and_never_restored_while_other_missing_lines_still_are() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-01").unwrap();
    memory::save(dir.path(), "ships on Fridays", None, None, "2026-12-02").unwrap();

    assert_eq!(memory::forget(dir.path(), "small diffs").unwrap(), 1);
    memory::guard(dir.path());
    let text = memory_text(&dir);
    assert!(!text.contains("small diffs"), "{text}");
    assert!(text.contains("ships on Fridays"), "{text}");

    // Accidentally wipe the surviving line, then forget something else: the
    // unrelated wipe is restored, not silently blessed.
    fs::write(dir.path().join("MEMORY.md"), "").unwrap();
    assert_eq!(memory::forget(dir.path(), "nothing here").unwrap(), 0);
    assert!(memory_text(&dir).contains("ships on Fridays"));
}

#[test]
fn an_explicit_snapshot_sync_makes_the_user_deletion_the_new_truth() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();

    let body = "<!-- One fact per line. -->\n2026-12-14 replaced by the user\n";
    fs::write(dir.path().join("MEMORY.md"), body).unwrap();
    memory::sync_snapshot(dir.path(), body).unwrap();
    memory::guard(dir.path());

    let text = memory_text(&dir);
    assert!(!text.contains("small diffs"), "{text}");
    assert!(text.contains("replaced by the user"), "{text}");
}

#[test]
fn a_missing_memory_file_is_restored_from_the_snapshot() {
    let dir = fixture();
    memory::save(dir.path(), "prefers small diffs", None, None, "2026-12-13").unwrap();
    fs::remove_file(dir.path().join("MEMORY.md")).unwrap();

    memory::guard(dir.path());

    assert!(memory_text(&dir).contains("2026-12-13 prefers small diffs"));
}
