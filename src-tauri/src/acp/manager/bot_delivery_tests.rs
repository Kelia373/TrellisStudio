//! How a bot's standing instructions reach an engine: appended to the session
//! meta where the engine accepts one, and sent once ahead of the first user
//! turn everywhere else.

use agent_client_protocol::schema::v1::{ContentBlock, TextContent};

use super::*;
use crate::bots::{MemoryMode, SessionPackage};

fn package(instructions: &str) -> SessionPackage {
    SessionPackage {
        slug: "dev".into(),
        name: "Dev".into(),
        instructions: instructions.into(),
        memory_mode: MemoryMode::Trellis,
        bot_dir: std::path::PathBuf::from("/bots/dev"),
            engine_binding: Default::default(),
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        permission_bias: Default::default(),
        extra_args: Vec::new(),
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

#[test]
fn an_antigravity_session_carries_the_instructions_in_its_meta() {
    let bot = package("## Role\n\nKeep the docs true.");

    let meta = with_bot_instructions(None, &bot).expect("meta is added");

    assert_eq!(
        meta.get("antigravity").and_then(|value| value.get("systemPrompt"))
            .and_then(|value| value.get("append"))
            .and_then(serde_json::Value::as_str),
        Some("## Role\n\nKeep the docs true.")
    );
}

#[test]
fn the_instruction_meta_keeps_what_was_already_there() {
    let bot = package("work");

    let meta = with_bot_instructions(Some(summarized_thinking_meta()), &bot).unwrap();

    assert!(meta.contains_key("claudeCode"), "the thinking option survives");
    assert!(meta.contains_key("antigravity"));
}

#[test]
fn a_claude_session_carries_the_instructions_as_system_prompt_append() {
    let bot = package("## Role\n\nKeep the docs true.");
    let meta = with_claude_instructions(Some(summarized_thinking_meta()), &bot).unwrap();
    assert_eq!(
        meta.get("systemPrompt")
            .and_then(|value| value.get("append"))
            .and_then(serde_json::Value::as_str),
        Some("## Role\n\nKeep the docs true.")
    );
    assert!(meta.contains_key("claudeCode"), "existing options survive");
}

#[test]
fn a_codex_session_carries_the_instructions_as_developer_instructions() {
    let bot = package("## Role\n\nKeep the docs true.");
    let meta = with_codex_instructions(None, &bot).expect("meta is added");
    assert_eq!(
        meta.get("jetbrains")
            .and_then(|value| value.get("air"))
            .and_then(|value| value.get("customInstructions"))
            .and_then(serde_json::Value::as_str),
        Some("## Role\n\nKeep the docs true.")
    );
}

#[test]
fn claude_and_codex_without_instructions_leave_meta_untouched() {
    let empty = package("   ");
    assert!(with_claude_instructions(None, &empty).is_none());
    assert!(with_codex_instructions(None, &empty).is_none());
}

#[test]
fn a_bot_without_instructions_leaves_the_meta_untouched() {
    let empty = package("   ");

    assert!(with_bot_instructions(None, &empty).is_none());
    let existing = with_headless_options(
        Meta::from_iter([("claudeCode".to_string(), serde_json::json!({}))]),
        &crate::acp::session::ToolAllowlist::new([agent_client_protocol::schema::v1::ToolKind::Read]),
    );
    let kept = with_bot_instructions(Some(existing), &empty).unwrap();
    assert!(kept.contains_key("claudeCode"));
    assert!(!kept.contains_key("antigravity"));
}

#[test]
fn the_fallback_preamble_names_the_bot_and_fences_the_instructions() {
    let preamble = bot_preamble(&package("## Role\n\nKeep the docs true."));

    assert!(preamble.contains("<standing-instructions bot=\"Dev\">"));
    assert!(preamble.contains("</standing-instructions>"));
    assert!(preamble.contains("Keep the docs true."));
    assert!(preamble.contains("only they can change them"));
}

#[test]
fn the_preamble_is_one_block_ahead_of_the_users_turn() {
    let content = vec![ContentBlock::Text(TextContent::new("hello"))];

    let blocks = prepend_preamble(content, "instructions");

    assert_eq!(blocks.len(), 2);
    match &blocks[0] {
        ContentBlock::Text(text) => assert_eq!(text.text, "instructions"),
        other => panic!("expected a text block, got {other:?}"),
    }
    match &blocks[1] {
        ContentBlock::Text(text) => assert_eq!(text.text, "hello"),
        other => panic!("expected the user block, got {other:?}"),
    }
}
