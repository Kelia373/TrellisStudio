use std::fs;
use std::path::Path;

use super::*;
use crate::bots::{EngineBinding, MemoryMode, SessionPackage};

fn package(instructions: &str) -> SessionPackage {
    SessionPackage {
        slug: "dev".into(),
        name: "Dev".into(),
        instructions: instructions.into(),
        memory_mode: MemoryMode::Trellis,
        bot_dir: std::path::PathBuf::from("/bots/dev"),
        engine_binding: EngineBinding::default(),
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        extra_args: Vec::new(),
        permission_bias: Default::default(),
        default_working_dir: None,
        fingerprint: String::new(),
        skills: Vec::new(),
    }
}

fn user_home(root: &Path, relative_dir: &str, user_prompt: &str) -> std::path::PathBuf {
    let home = root.join("user-home");
    let dir = home.join(relative_dir);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("settings.json"), "{\"keep\":true}").unwrap();
    fs::write(dir.join(user_prompt), "the user's own notes").unwrap();
    home
}

#[test]
fn command_code_uses_isolated_home_with_commandcode_agents_md() {
    let temp = tempfile::tempdir().unwrap();
    let home = user_home(temp.path(), ".commandcode", "AGENTS.md");
    let bot = package("## Role\n\nKeep the docs true.");

    let overlay = InstructionOverlay::create_with_home(
        temp.path(),
        InstructionEngine::CommandCode,
        &bot,
        Some(&home),
    )
    .unwrap();

    let env = overlay.env();
    assert_eq!(env.0, COMMAND_CODE_HOME_ENV);
    let isolated_home = Path::new(&env.1);
    assert!(isolated_home.starts_with(overlay.root()));
    assert_eq!(
        fs::read_to_string(isolated_home.join(".commandcode").join("AGENTS.md")).unwrap(),
        "## Role\n\nKeep the docs true."
    );
    // The user's own settings still apply inside the isolated home.
    assert_eq!(
        fs::read_to_string(isolated_home.join(".commandcode").join("settings.json")).unwrap(),
        "{\"keep\":true}"
    );
    // Their real global AGENTS.md is never overwritten.
    assert_eq!(
        fs::read_to_string(home.join(".commandcode").join("AGENTS.md")).unwrap(),
        "the user's own notes"
    );

    let root = overlay.root().to_path_buf();
    drop(overlay);
    assert!(!root.exists(), "Drop removes the temporary home");
}

#[test]
fn pi_uses_isolated_agent_dir_with_append_system_md() {
    let temp = tempfile::tempdir().unwrap();
    let home = user_home(temp.path(), ".pi/agent", "APPEND_SYSTEM.md");
    let bot = package("## Role\n\nKeep the docs true.");

    let overlay =
        InstructionOverlay::create_with_home(temp.path(), InstructionEngine::Pi, &bot, Some(&home))
            .unwrap();

    let env = overlay.env();
    assert_eq!(env.0, PI_AGENT_DIR_ENV);
    let agent_dir = Path::new(&env.1);
    assert!(agent_dir.starts_with(overlay.root()));
    assert_eq!(
        fs::read_to_string(agent_dir.join("APPEND_SYSTEM.md")).unwrap(),
        "## Role\n\nKeep the docs true."
    );
    assert_eq!(
        fs::read_to_string(agent_dir.join("settings.json")).unwrap(),
        "{\"keep\":true}"
    );
    assert_eq!(
        fs::read_to_string(home.join(".pi/agent/APPEND_SYSTEM.md")).unwrap(),
        "the user's own notes"
    );

    let root = overlay.root().to_path_buf();
    drop(overlay);
    assert!(!root.exists());
}

#[test]
fn gemini_uses_isolated_cli_home_with_gemini_md() {
    let temp = tempfile::tempdir().unwrap();
    let home = user_home(temp.path(), ".gemini", "GEMINI.md");
    let bot = package("## Role\n\nKeep the docs true.");

    let overlay = InstructionOverlay::create_with_home(
        temp.path(),
        InstructionEngine::Gemini,
        &bot,
        Some(&home),
    )
    .unwrap();

    let env = overlay.env();
    assert_eq!(env.0, GEMINI_CLI_HOME_ENV);
    let cli_home = Path::new(&env.1);
    assert!(cli_home.starts_with(overlay.root()));
    assert_eq!(
        fs::read_to_string(cli_home.join(".gemini").join("GEMINI.md")).unwrap(),
        "## Role\n\nKeep the docs true."
    );
    assert_eq!(
        fs::read_to_string(cli_home.join(".gemini").join("settings.json")).unwrap(),
        "{\"keep\":true}"
    );
    assert_eq!(
        fs::read_to_string(home.join(".gemini/GEMINI.md")).unwrap(),
        "the user's own notes"
    );

    let root = overlay.root().to_path_buf();
    drop(overlay);
    assert!(!root.exists());
}

#[test]
fn empty_bot_instructions_leave_the_users_global_instructions_in_place() {
    let temp = tempfile::tempdir().unwrap();
    let home = user_home(temp.path(), ".gemini", "GEMINI.md");
    let bot = package("   ");

    let overlay = InstructionOverlay::create_with_home(
        temp.path(),
        InstructionEngine::Gemini,
        &bot,
        Some(&home),
    )
    .unwrap();

    assert_eq!(
        fs::read_to_string(overlay.prompt_path()).unwrap(),
        "the user's own notes"
    );
    assert_eq!(
        fs::read_to_string(home.join(".gemini/GEMINI.md")).unwrap(),
        "the user's own notes"
    );
}

#[test]
fn auth_material_is_never_linked_into_any_engine_overlay() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("user-home");
    let commandcode = home.join(".commandcode");
    let pi = home.join(".pi/agent");
    let gemini = home.join(".gemini");
    for dir in [&commandcode, &pi, &gemini] {
        fs::create_dir_all(dir.join("nested")).unwrap();
        fs::write(dir.join("auth.json"), "{\"apiKey\":\"fake-commandcode\"}").unwrap();
        fs::write(dir.join("settings.json"), "{\"keep\":true}").unwrap();
        fs::write(dir.join("nested").join("oauth_creds.json"), "fake-oauth").unwrap();
        fs::write(dir.join("nested").join("tokens.json"), "fake-token").unwrap();
    }
    let bot = package("## Role\n\nKeep the docs true.");

    let cases = [
        (InstructionEngine::CommandCode, ".commandcode"),
        (InstructionEngine::Pi, ""),
        (InstructionEngine::Gemini, ".gemini"),
    ];
    for (engine, base) in cases {
        let overlay = InstructionOverlay::create_with_home(
            temp.path(),
            engine,
            &bot,
            Some(&home),
        )
        .unwrap();
        let env = overlay.env();
        let dir = Path::new(&env.1).join(base);
        for forbidden in [
            dir.join("auth.json"),
            dir.join("nested").join("oauth_creds.json"),
            dir.join("nested").join("tokens.json"),
        ] {
            assert!(
                !forbidden.exists(),
                "{engine:?} overlay must not carry auth material: {}",
                forbidden.display()
            );
        }
        assert!(dir.join("settings.json").is_file(), "{engine:?} keeps settings");
    }
}

#[test]
fn provider_body_agent_ids_map_to_their_overlay_engine() {
    assert_eq!(
        InstructionEngine::from_agent_id("pi-acp"),
        Some(InstructionEngine::Pi)
    );
    assert_eq!(
        InstructionEngine::from_agent_id("provider:apip-1:pi-acp"),
        Some(InstructionEngine::Pi)
    );
    assert_eq!(
        InstructionEngine::from_agent_id("command-code-acp"),
        Some(InstructionEngine::CommandCode)
    );
    assert_eq!(
        InstructionEngine::from_agent_id("acp-registry:gemini"),
        Some(InstructionEngine::Gemini)
    );
    assert_eq!(InstructionEngine::from_agent_id("codex-acp"), None);
    assert_eq!(InstructionEngine::from_agent_id("claude-acp"), None);
}
