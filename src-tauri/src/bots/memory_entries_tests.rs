use std::fs;

use super::*;
use crate::bots::memory;
use crate::bots::memory_changelog::{self, MemoryActor, MemoryOp};

fn fixture(body: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("MEMORY.md"), body).unwrap();
    dir
}

#[test]
fn parses_dated_facts_with_optional_dash_time_and_ignores_comment_and_headings() {
    let dir = fixture(
        "<!-- One fact per line. -->\n\
         # Notes\n\
         - 2026-12-13 10:30 prefers small diffs\n\
         2026-12-14 ships on Fridays\n\
         <!-- a multi-line\n\
         comment -->\n\
         - 2026-12-15 09:05 third fact\n",
    );

    let entries = list(dir.path()).unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(
        entries.iter().map(|entry| entry.line_index).collect::<Vec<_>>(),
        vec![2, 3, 6]
    );
    assert_eq!(entries[0].date, "2026-12-13");
    assert_eq!(entries[0].time.as_deref(), Some("10:30"));
    assert_eq!(entries[0].content, "prefers small diffs");
    assert_eq!(entries[1].date, "2026-12-14");
    assert_eq!(entries[1].time, None);
    assert_eq!(entries[1].content, "ships on Fridays");
    assert_eq!(entries[2].content, "third fact");
    // Stable ids across repeated reads.
    let again = list(dir.path()).unwrap();
    assert_eq!(
        entries.iter().map(|entry| entry.id.clone()).collect::<Vec<_>>(),
        again.iter().map(|entry| entry.id.clone()).collect::<Vec<_>>()
    );
}

#[test]
fn owner_add_edit_delete_rewrites_memory_and_records_changelog() {
    let dir = fixture(
        "<!-- comment -->\n\
         - 2026-12-13 10:30 prefers small diffs\n\
         2026-12-14 ships on Fridays\n",
    );

    let added = add(dir.path(), "writes tests first", MemoryActor::Owner, "2026-12-16", 1_000)
        .unwrap();
    assert_eq!(added.date, "2026-12-16");
    assert_eq!(added.content, "writes tests first");
    let body = fs::read_to_string(dir.path().join("MEMORY.md")).unwrap();
    assert!(body.contains("2026-12-16 writes tests first\n"), "{body}");

    let entries = list(dir.path()).unwrap();
    let first = &entries[0];
    let edited = update(
        dir.path(),
        &first.id,
        "prefers tiny diffs",
        MemoryActor::Owner,
        "2026-12-17",
        2_000,
    )
    .unwrap();
    assert_eq!(edited.content, "prefers tiny diffs");
    assert_eq!(edited.date, "2026-12-13");
    assert_eq!(edited.time.as_deref(), Some("10:30"));
    let body = fs::read_to_string(dir.path().join("MEMORY.md")).unwrap();
    assert!(body.contains("- 2026-12-13 10:30 prefers tiny diffs"), "{body}");
    assert!(!body.contains("prefers small diffs"), "{body}");

    let deleted = delete(dir.path(), &edited.id, MemoryActor::Owner, "2026-12-18", 3_000).unwrap();
    assert!(deleted);
    assert!(!delete(dir.path(), &edited.id, MemoryActor::Owner, "2026-12-18", 3_100).unwrap());
    let body = fs::read_to_string(dir.path().join("MEMORY.md")).unwrap();
    assert!(!body.contains("prefers tiny diffs"), "{body}");
    assert!(body.contains("ships on Fridays"), "{body}");

    let log = memory_changelog::list(dir.path()).unwrap();
    assert_eq!(log.len(), 3);
    assert_eq!(log[0].op, MemoryOp::Forget);
    assert_eq!(log[0].actor, MemoryActor::Owner);
    assert_eq!(log[0].content, "prefers tiny diffs");
    assert_eq!(log[1].op, MemoryOp::Edit);
    assert_eq!(log[1].content, "prefers tiny diffs");
    assert_eq!(log[1].previous_content.as_deref(), Some("prefers small diffs"));
    assert_eq!(log[2].op, MemoryOp::Add);
    assert_eq!(log[2].content, "writes tests first");
    assert_eq!(log[2].date, "2026-12-16");
    // Newest first by createdAt.
    assert!(log[0].created_at >= log[1].created_at);
    assert!(log[1].created_at >= log[2].created_at);
}

#[test]
fn bot_memory_tools_also_append_actor_bot_changelog_entries() {
    let dir = fixture("<!-- comment -->\n");
    memory::save(dir.path(), "bot prefers small commits", None, None, "2026-12-13").unwrap();
    let log = memory_changelog::list(dir.path()).unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].op, MemoryOp::Add);
    assert_eq!(log[0].actor, MemoryActor::Bot);
    assert_eq!(log[0].content, "bot prefers small commits");

    memory::forget(dir.path(), "small commits").unwrap();
    let log = memory_changelog::list(dir.path()).unwrap();
    assert_eq!(log.len(), 2);
    assert_eq!(log[0].op, MemoryOp::Forget);
    assert_eq!(log[0].actor, MemoryActor::Bot);
    assert_eq!(log[0].content, "bot prefers small commits");
    assert_eq!(log[1].op, MemoryOp::Add);
}

#[test]
fn editing_a_missing_entry_or_invalid_content_is_refused() {
    let dir = fixture("2026-12-13 a fact\n");
    assert_eq!(
        update(dir.path(), "missing", "new", MemoryActor::Owner, "2026-12-14", 1)
            .unwrap_err()
            .code(),
        "BOT_NOT_FOUND"
    );
    let entry = &list(dir.path()).unwrap()[0];
    assert_eq!(
        update(
            dir.path(),
            &entry.id,
            "sk-abcdefghijklmnopqrstuvwx secret",
            MemoryActor::Owner,
            "2026-12-14",
            1
        )
        .unwrap_err()
        .code(),
        "BOT_INVALID_INPUT"
    );
}
