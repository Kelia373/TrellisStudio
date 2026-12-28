//! The file targets: what a client may name, and what the containment rule
//! does with a path that tries to leave.

use std::fs;
use std::path::Path;

use super::files::{contained, create_if_missing, memory_topics, read, write};
use super::{BotError, FileTarget, MAX_FILE_BYTES};

#[test]
fn the_four_files_parse_and_round_trip() {
    for (raw, is_global) in [
        ("SOUL.md", false),
        ("MEMORY.md", false),
        ("memory/decisions.md", false),
        ("USER.md", true),
    ] {
        let target = FileTarget::parse(raw).unwrap();
        assert_eq!(target.wire(), raw);
        assert_eq!(target.is_global(), is_global);
    }
}

#[test]
fn a_topic_may_use_lowercase_digits_underscores_and_dashes() {
    for raw in ["memory/a.md", "memory/2026-12-12.md", "memory/notes_1.md"] {
        assert!(FileTarget::parse(raw).is_ok(), "{raw}");
    }
}

#[test]
fn anything_else_a_client_could_send_is_not_a_bot_file() {
    for raw in [
        "secrets.md",
        "../SOUL.md",
        "memory/../../SOUL.md",
        "memory//x.md",
        "memory/a/b.md",
        "memory/A.md",
        "memory/a file.md",
        "memory/.md",
        "SOUL.MD",
        "soul.md",
        "USER.md/",
        "bot.json",
        "AGENTS.md",
    ] {
        assert!(
            matches!(FileTarget::parse(raw), Err(BotError::FileNotAllowed(_))),
            "{raw:?} must be refused"
        );
    }
}

#[test]
fn a_path_with_a_parent_component_never_reaches_the_filesystem() {
    let root = Path::new("C:/data/bots/dev");
    assert!(contained(root, Path::new("../other/SOUL.md")).is_err());
    assert!(contained(root, Path::new("memory/../../x.md")).is_err());
    assert!(contained(root, Path::new("SOUL.md")).is_ok());
}

#[test]
fn a_write_creates_the_topic_folder_and_reads_back() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();

    let written = write(root, &FileTarget::MemoryTopic("decisions".into()), "one").unwrap();
    assert_eq!(written.bytes, 3);
    assert!(root.join("memory").join("decisions.md").is_file());

    let read_back = read(root, &FileTarget::MemoryTopic("decisions".into())).unwrap();
    assert_eq!(read_back.content, "one");
    assert!(read_back.exists);
}

#[test]
fn a_missing_file_reads_as_empty_and_does_not_create_anything() {
    let dir = tempfile::tempdir().unwrap();
    let read_back = read(dir.path(), &FileTarget::Soul).unwrap();
    assert!(!read_back.exists);
    assert_eq!(read_back.content, "");
    assert_eq!(read_back.bytes, 0);
    assert!(!dir.path().join("SOUL.md").exists());
}

#[test]
fn a_file_over_the_limit_is_refused_both_ways() {
    let dir = tempfile::tempdir().unwrap();
    let big = "x".repeat(MAX_FILE_BYTES + 1);
    assert_eq!(
        write(dir.path(), &FileTarget::Soul, &big).unwrap_err(),
        BotError::TooLarge
    );
    fs::write(dir.path().join("SOUL.md"), &big).unwrap();
    assert_eq!(
        read(dir.path(), &FileTarget::Soul).unwrap_err(),
        BotError::TooLarge
    );
}

#[test]
fn daily_memory_files_lead_in_descending_date_order_then_named_topics() {
    let dir = tempfile::tempdir().unwrap();
    let memory = dir.path().join("memory");
    fs::create_dir_all(memory.join("journal")).unwrap();
    for name in [
        "2026-12-20.md",
        "2026-12-22.md",
        "2026-12-21.md",
        "decisions.md",
        "alpha.md",
        "notes.txt",
    ] {
        fs::write(memory.join(name), "x").unwrap();
    }
    fs::write(memory.join("journal/2026-12.md"), "monthly").unwrap();

    let topics = memory_topics(dir.path()).unwrap();
    let names: Vec<&str> = topics.iter().map(|topic| topic.name.as_str()).collect();
    assert_eq!(
        names,
        vec![
            "2026-12-22",
            "2026-12-21",
            "2026-12-20",
            "alpha",
            "decisions"
        ]
    );
}

#[test]
fn creating_if_missing_never_replaces_what_the_user_wrote() {
    let dir = tempfile::tempdir().unwrap();
    assert!(create_if_missing(dir.path(), &FileTarget::Soul, "template").unwrap());
    fs::write(dir.path().join("SOUL.md"), "mine").unwrap();
    assert!(!create_if_missing(dir.path(), &FileTarget::Soul, "template").unwrap());
    assert_eq!(
        fs::read_to_string(dir.path().join("SOUL.md")).unwrap(),
        "mine"
    );
}
