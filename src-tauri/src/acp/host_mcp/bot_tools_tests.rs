//! The memory tools as the parent serves them: the two schemas, and what a
//! call does to the bot's files.

use std::fs;

use serde_json::json;

use super::bot_tools::{definitions, memory_reply};
use crate::bots::{MemoryMode, SessionPackage};

fn package(dir: &std::path::Path, mode: MemoryMode) -> SessionPackage {
    fs::write(dir.join("MEMORY.md"), "<!-- one fact per line -->\n").unwrap();
    SessionPackage {
        slug: "dev".into(),
        name: "Dev".into(),
        instructions: String::new(),
        memory_mode: mode,
        bot_dir: dir.to_path_buf(),
            engine_binding: Default::default(),
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        extra_args: Vec::new(),
        default_working_dir: None,
    }
}

#[test]
fn the_schemas_name_both_tools_and_their_required_field() {
    let definitions = definitions();

    assert_eq!(definitions.len(), 2);
    assert_eq!(definitions[0]["name"], json!("bot_memory_save"));
    assert_eq!(definitions[0]["inputSchema"]["required"][0], json!("fact"));
    assert_eq!(definitions[1]["name"], json!("bot_memory_forget"));
    assert_eq!(definitions[1]["inputSchema"]["required"][0], json!("needle"));
}

#[test]
fn a_save_writes_one_dated_line() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);

    let reply = memory_reply(
        &bot,
        "bot_memory_save",
        json!({ "fact": "prefers small diffs" }),
        "2026-12-13",
    )
    .unwrap();

    assert_eq!(reply["line"], json!("2026-12-13 prefers small diffs"));
    assert_eq!(reply["appended"], json!(true));
    assert!(fs::read_to_string(dir.path().join("MEMORY.md"))
        .unwrap()
        .contains("2026-12-13 prefers small diffs"));
}

#[test]
fn a_save_with_a_topic_reports_where_the_detail_went() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);

    let reply = memory_reply(
        &bot,
        "bot_memory_save",
        json!({ "fact": "chose A", "topic": "decisions", "detail": "A nests better." }),
        "2026-12-13",
    )
    .unwrap();

    assert_eq!(reply["topic"], json!("memory/decisions.md"));
    assert!(dir.path().join("memory/decisions.md").is_file());
}

#[test]
fn a_forget_reports_how_many_lines_went() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);
    memory_reply(&bot, "bot_memory_save", json!({ "fact": "ships on Fridays" }), "2026-12-01")
        .unwrap();

    let reply = memory_reply(&bot, "bot_memory_forget", json!({ "needle": "fridays" }), "2026-12-13")
        .unwrap();

    assert_eq!(reply["removed"], json!(1));
}

#[test]
fn a_bot_that_keeps_memory_elsewhere_is_refused_by_the_tool_itself() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Native);

    let error = memory_reply(&bot, "bot_memory_save", json!({ "fact": "x" }), "2026-12-13")
        .unwrap_err();

    assert!(error.contains("does not keep its memory"), "{error}");
}

#[test]
fn a_malformed_call_names_what_is_missing() {
    let dir = tempfile::tempdir().unwrap();
    let bot = package(dir.path(), MemoryMode::Trellis);

    let error = memory_reply(&bot, "bot_memory_save", json!({}), "2026-12-13").unwrap_err();
    assert!(error.contains("needs a `fact`"), "{error}");
    let error = memory_reply(&bot, "bot_memory_forget", json!({}), "2026-12-13").unwrap_err();
    assert!(error.contains("needs a `needle`"), "{error}");
    let error = memory_reply(&bot, "bot_memory_wipe", json!({}), "2026-12-13").unwrap_err();
    assert!(error.contains("unknown bot memory tool"), "{error}");
}

#[test]
fn the_definitions_survive_the_childs_strict_parser() {
    let parsed = crate::acp::host_mcp::comu_tools::parse_tool_definitions(definitions());

    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].name.as_ref(), "bot_memory_save");
}
