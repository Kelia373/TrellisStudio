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

fn agent_config(
    config_id: Option<&str>,
    command: &str,
    args: &[&str],
) -> crate::acp::config::AgentConfig {
    crate::acp::config::AgentConfig {
        trusted_base_config_id: None,
        config_id: config_id.map(str::to_string),
        name: "Agent".to_string(),
        command: command.to_string(),
        args: args.iter().map(|arg| (*arg).to_string()).collect(),
        env: std::collections::HashMap::new(),
        allow_terminal: false,
    }
}

fn channel(config: &crate::acp::config::AgentConfig) -> SystemPromptChannel {
    AgentRuntimeProfile::resolve(config).system_prompt
}

#[test]
fn runtime_profile_matches_every_native_system_prompt_channel() {
    use SystemPromptChannel::*;

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:opencode"),
            "opencode",
            &["acp"]
        )),
        OpenCode
    );
    assert_eq!(
        channel(&agent_config(
            Some("bot:apip-1:dev:mcp-on"),
            r"C:\Users\me\opencode.exe",
            &["acp"]
        )),
        OpenCode
    );

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:antigravity-acp"),
            "agy_acp_server",
            &[]
        )),
        Antigravity
    );
    assert_eq!(
        channel(&agent_config(
            Some("custom:antigravity-derived"),
            r"C:\Users\me\AppData\Local\agy\bin\agy.exe",
            &["acp"]
        )),
        Antigravity
    );
    assert_eq!(
        channel(&agent_config(None, "agy", &["acp"])),
        Antigravity
    );

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:claude-acp"),
            "node",
            &["/cache/claude-agent-acp/dist/index.js"]
        )),
        Claude
    );
    assert_eq!(
        channel(&agent_config(
            Some("provider:apip-1:claude-acp"),
            "npx",
            &["-y", "@agentclientprotocol/claude-agent-acp@0.120.1"]
        )),
        Claude
    );
    assert_eq!(
        channel(&agent_config(None, r"C:\tools\claude-agent-acp.CMD", &[])),
        Claude
    );
    assert_eq!(
        channel(&agent_config(
            Some("custom:claude-code"),
            "npx",
            &["-y", "@zed-industries/claude-code-acp"]
        )),
        Claude
    );

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:codex-acp"),
            "npx",
            &["-y", "@agentclientprotocol/codex-acp@2.18.0"]
        )),
        Codex
    );
    assert_eq!(
        channel(&agent_config(
            Some("provider:apip-1:codex-acp"),
            r"C:\tools\codex-acp.exe",
            &[]
        )),
        Codex
    );
    assert_eq!(
        channel(&agent_config(None, "codex-acp", &[])),
        Codex
    );

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:command-code-acp"),
            "cmdc.cmd",
            &["acp"]
        )),
        CommandCode
    );
    assert_eq!(
        channel(&agent_config(
            Some("custom:command-code"),
            "npx",
            &["-y", "command-code@1.100.3", "acp"]
        )),
        CommandCode
    );
    assert_eq!(
        channel(&agent_config(None, "command-code", &["acp"])),
        CommandCode
    );

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:pi-acp"),
            "npx",
            &["-y", "pi-acp@0.0.36"]
        )),
        Pi
    );
    assert_eq!(
        channel(&agent_config(
            Some("provider:apip-2:pi-acp"),
            r"C:\tools\pi-acp.cmd",
            &[]
        )),
        Pi
    );
    assert_eq!(channel(&agent_config(None, "pi-acp", &[])), Pi);

    assert_eq!(
        channel(&agent_config(
            Some("acp-registry:gemini"),
            "npx",
            &["-y", "@google/gemini-cli@0.74.1", "--acp"]
        )),
        Gemini
    );
    assert_eq!(
        channel(&agent_config(None, r"C:\tools\gemini.cmd", &["--acp"])),
        Gemini
    );
    assert_eq!(
        channel(&agent_config(
            Some("custom:gemini-cli"),
            "npx",
            &["@google/gemini-cli", "--acp"]
        )),
        Gemini
    );

    assert_eq!(
        channel(&agent_config(Some("acp-registry:other"), "npx", &["-y", "other-acp"])),
        Fallback
    );
    assert_eq!(
        channel(&agent_config(None, "codex", &[])),
        Fallback,
        "plain Codex CLI is not codex-acp"
    );
    assert_eq!(
        channel(&agent_config(None, "claude", &[])),
        Fallback,
        "plain Claude CLI is not claude-agent-acp"
    );
}

#[test]
fn provider_bound_profiles_resolve_their_engine_and_instruction_channel() {
    use crate::acp::instruction_overlay::InstructionEngine;

    let claude = AgentRuntimeProfile::resolve(&agent_config(
        Some("provider:apip-1:claude-acp"),
        "npx",
        &["-y", "@agentclientprotocol/claude-agent-acp@0.120.1"],
    ));
    assert_eq!(claude.system_prompt, SystemPromptChannel::Claude);
    assert!(claude.summarize_thinking);

    let codex = AgentRuntimeProfile::resolve(&agent_config(
        Some("provider:apip-1:codex-acp"),
        "npx",
        &["-y", "@agentclientprotocol/codex-acp@2.18.0"],
    ));
    assert_eq!(codex.system_prompt, SystemPromptChannel::Codex);

    let pi = AgentRuntimeProfile::resolve(&agent_config(
        Some("provider:apip-1:pi-acp"),
        "npx",
        &["-y", "pi-acp@0.0.36"],
    ));
    assert_eq!(pi.system_prompt, SystemPromptChannel::Pi);
    assert_eq!(pi.instruction_engine(), Some(InstructionEngine::Pi));

    let command_code = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:command-code-acp"),
        "cmdc.cmd",
        &["acp"],
    ));
    assert_eq!(
        command_code.instruction_engine(),
        Some(InstructionEngine::CommandCode)
    );

    let gemini = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:gemini"),
        "npx",
        &["-y", "@google/gemini-cli@0.74.1", "--acp"],
    ));
    assert_eq!(gemini.instruction_engine(), Some(InstructionEngine::Gemini));

    let opencode = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:opencode"),
        "opencode",
        &["acp"],
    ));
    assert_eq!(opencode.instruction_engine(), None);
    assert_eq!(opencode.system_prompt, SystemPromptChannel::OpenCode);
}

#[test]
fn session_meta_engines_receive_the_resolved_instruction_payload() {
    let bot = package("## Role\n\nKeep the docs true.");

    let antigravity = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:antigravity-acp"),
        "agy_acp_server",
        &[],
    ));
    let meta = antigravity
        .with_session_instructions(None, &bot)
        .expect("antigravity meta added");
    assert_eq!(
        meta.get("antigravity")
            .and_then(|value| value.get("systemPrompt"))
            .and_then(|value| value.get("append"))
            .and_then(serde_json::Value::as_str),
        Some("## Role\n\nKeep the docs true.")
    );
    assert!(antigravity.has_session_meta_channel());

    // API-bound Claude body, not only the managed catalog id.
    let claude = AgentRuntimeProfile::resolve(&agent_config(
        Some("provider:apip-1:claude-acp"),
        "npx",
        &["-y", "@agentclientprotocol/claude-agent-acp@0.120.1"],
    ));
    let meta = claude
        .with_session_instructions(Some(summarized_thinking_meta()), &bot)
        .expect("claude meta added");
    assert_eq!(
        meta.get("systemPrompt")
            .and_then(|value| value.get("append"))
            .and_then(serde_json::Value::as_str),
        Some("## Role\n\nKeep the docs true.")
    );
    assert!(meta.contains_key("claudeCode"));
    assert!(claude.has_session_meta_channel());

    // API-bound Codex body, not only the managed catalog id.
    let codex = AgentRuntimeProfile::resolve(&agent_config(
        Some("provider:apip-1:codex-acp"),
        r"C:\tools\codex-acp.exe",
        &[],
    ));
    let meta = codex
        .with_session_instructions(None, &bot)
        .expect("codex meta added");
    assert_eq!(
        meta.get("jetbrains")
            .and_then(|value| value.get("air"))
            .and_then(|value| value.get("customInstructions"))
            .and_then(serde_json::Value::as_str),
        Some("## Role\n\nKeep the docs true.")
    );
    assert!(codex.has_session_meta_channel());

    // Config-file engines do not inject session/new meta; they use the file.
    for config in [
        agent_config(Some("acp-registry:command-code-acp"), "cmdc.cmd", &["acp"]),
        agent_config(Some("acp-registry:pi-acp"), "npx", &["-y", "pi-acp@0.0.36"]),
        agent_config(
            Some("acp-registry:gemini"),
            "npx",
            &["-y", "@google/gemini-cli@0.74.1", "--acp"],
        ),
        agent_config(Some("acp-registry:opencode"), "opencode", &["acp"]),
        agent_config(Some("acp-registry:other"), "npx", &["-y", "other-acp"]),
    ] {
        let profile = AgentRuntimeProfile::resolve(&config);
        assert!(!profile.has_session_meta_channel(), "{:?}", profile.system_prompt);
        assert!(profile.with_session_instructions(None, &bot).is_none());
    }
}

#[test]
fn config_overlay_engines_write_the_bot_instructions_natively() {
    use crate::acp::instruction_overlay::{
        InstructionOverlay, COMMAND_CODE_HOME_ENV, GEMINI_CLI_HOME_ENV, PI_AGENT_DIR_ENV,
    };
    use crate::acp::opencode_overlay::{OpenCodeOverlay, CONFIG_DIR_ENV};

    let bot = package("## Role\n\nKeep the docs true.");
    let temp = tempfile::tempdir().unwrap();
    let user_home = temp.path().join("user-home");
    std::fs::create_dir_all(user_home.join(".commandcode")).unwrap();
    std::fs::create_dir_all(user_home.join(".pi/agent")).unwrap();
    std::fs::create_dir_all(user_home.join(".gemini")).unwrap();

    let command_code = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:command-code-acp"),
        "cmdc.cmd",
        &["acp"],
    ));
    let overlay = InstructionOverlay::create_with_home(
        temp.path(),
        command_code.instruction_engine().unwrap(),
        &bot,
        Some(&user_home),
    )
    .unwrap();
    let (name, value) = overlay.env();
    assert_eq!(name, COMMAND_CODE_HOME_ENV);
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&value).join(".commandcode/AGENTS.md")).unwrap(),
        "## Role\n\nKeep the docs true."
    );

    // Direct Pi and provider-bound Pi resolve to the same overlay payload.
    for pi_config in [
        agent_config(Some("acp-registry:pi-acp"), "npx", &["-y", "pi-acp@0.0.36"]),
        agent_config(
            Some("provider:apip-1:pi-acp"),
            r"C:\tools\pi-acp.exe",
            &[],
        ),
    ] {
        let pi = AgentRuntimeProfile::resolve(&pi_config);
        let overlay = InstructionOverlay::create_with_home(
            temp.path(),
            pi.instruction_engine().unwrap(),
            &bot,
            Some(&user_home),
        )
        .unwrap();
        let (name, value) = overlay.env();
        assert_eq!(name, PI_AGENT_DIR_ENV);
        assert_eq!(
            std::fs::read_to_string(std::path::Path::new(&value).join("APPEND_SYSTEM.md")).unwrap(),
            "## Role\n\nKeep the docs true."
        );
    }

    let gemini = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:gemini"),
        "npx",
        &["-y", "@google/gemini-cli@0.74.1", "--acp"],
    ));
    let overlay = InstructionOverlay::create_with_home(
        temp.path(),
        gemini.instruction_engine().unwrap(),
        &bot,
        Some(&user_home),
    )
    .unwrap();
    let (name, value) = overlay.env();
    assert_eq!(name, GEMINI_CLI_HOME_ENV);
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&value).join(".gemini/GEMINI.md")).unwrap(),
        "## Role\n\nKeep the docs true."
    );

    let opencode_profile = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:opencode"),
        "opencode",
        &["acp"],
    ));
    assert_eq!(opencode_profile.system_prompt, SystemPromptChannel::OpenCode);
    let opencode = OpenCodeOverlay::create_for_bot_acp(
        temp.path(),
        None,
        Default::default(),
        &bot,
        None,
    )
    .unwrap();
    let (name, value) = opencode.env();
    assert_eq!(name, CONFIG_DIR_ENV);
    assert_eq!(
        std::fs::read_to_string(std::path::Path::new(&value).join("AGENTS.md")).unwrap(),
        "## Role\n\nKeep the docs true."
    );
}

#[test]
fn unknown_engines_keep_only_the_first_turn_preamble_fallback() {
    let profile = AgentRuntimeProfile::resolve(&agent_config(
        Some("acp-registry:other"),
        "npx",
        &["-y", "other-acp"],
    ));
    assert_eq!(profile.system_prompt, SystemPromptChannel::Fallback);
    assert!(!profile.has_session_meta_channel());
    assert_eq!(profile.instruction_engine(), None);
    assert!(profile
        .with_session_instructions(Some(summarized_thinking_meta()), &package("work"))
        .is_some_and(|meta| meta.contains_key("claudeCode") && !meta.contains_key("antigravity")));
}
