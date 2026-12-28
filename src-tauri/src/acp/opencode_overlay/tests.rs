//! The overlay: one generated config with the provider and its key, the user's
//! assets linked in read-only, and nothing left behind when it drops.

use std::fs;

use serde_json::json;

use super::super::api_providers::ApiProviderKind;
use super::*;

fn provider() -> ApiProviderConfig {
    ApiProviderConfig {
        id: "apip-1".into(),
        name: "Relay".into(),
        kind: ApiProviderKind::OpenAiCompatible,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into(), "gpt-5-mini".into()],
        default_model: Some("gpt-5".into()),
        enabled: true,
        agent_id: None,
    }
}

#[test]
fn the_generated_config_names_the_provider_its_endpoint_and_its_key() {
    let value = provider_config(&provider(), "sk-live", ChannelOptions::default(), None);

    assert_eq!(value["$schema"], json!("https://opencode.ai/config.json"));
    assert_eq!(value["provider"]["apip-1"]["npm"], json!("@ai-sdk/openai-compatible"));
    assert_eq!(value["provider"]["apip-1"]["name"], json!("Relay"));
    assert_eq!(
        value["provider"]["apip-1"]["options"],
        json!({ "baseURL": "https://api.example.com/v1", "apiKey": "sk-live" })
    );
    assert_eq!(value["provider"]["apip-1"]["models"]["gpt-5"]["name"], json!("gpt-5"));
    assert!(value.get("mcp").is_none(), "MCP is left at the user's default");
}

#[test]
fn every_overlay_asks_before_edits_and_shell_commands() {
    let value = provider_config(&provider(), "sk", ChannelOptions::default(), None);
    assert_eq!(
        value["permissions"],
        json!([
            { "action": "edit", "resource": "*", "effect": "ask" },
            { "action": "shell", "resource": "*", "effect": "ask" }
        ]),
        "OpenCode's default build agent allows everything; edit/shell must ask so the host can apply the Trellis tier"
    );
}

#[test]
fn user_permissions_for_other_actions_are_kept_and_edit_shell_force_ask() {
    let user = json!({
        "permissions": [
            { "action": "read", "resource": "*.env", "effect": "deny" },
            { "action": "edit", "resource": "*", "effect": "allow" },
            { "action": "shell", "resource": "*", "effect": "allow" },
            { "action": "webfetch", "resource": "*", "effect": "ask" }
        ]
    });
    let value = config_with_providers(
        Some(&user),
        &[(provider(), "sk".into())],
        ChannelOptions::default(),
        None,
    );
    assert_eq!(
        value["permissions"],
        json!([
            { "action": "read", "resource": "*.env", "effect": "deny" },
            { "action": "webfetch", "resource": "*", "effect": "ask" },
            { "action": "edit", "resource": "*", "effect": "ask" },
            { "action": "shell", "resource": "*", "effect": "ask" }
        ])
    );
}

#[test]
fn enabled_providers_lists_only_the_providers_this_overlay_adds() {
    let first = provider();
    let mut second = provider();
    second.id = "apip-2".into();
    second.name = "Second".into();
    let user = json!({ "enabled_providers": ["command-code", "free-models"] });
    let value = config_with_providers(
        Some(&user),
        &[(first, "sk-1".into()), (second, "sk-2".into())],
        ChannelOptions::default(),
        None,
    );
    assert_eq!(value["enabled_providers"], json!(["apip-1", "apip-2"]));
    let no_providers = config_with_providers(
        Some(&user),
        &[],
        ChannelOptions::default(),
        None,
    );
    assert_eq!(
        no_providers["enabled_providers"],
        json!(["command-code", "free-models"]),
        "an unmodified user config keeps its own list"
    );
}

#[test]
fn a_background_task_gets_an_explicitly_empty_mcp_list() {
    let value = provider_config(&provider(), "sk", ChannelOptions { disable_mcp: true }, None);
    assert_eq!(value["mcp"], json!({}));
}

#[test]
fn an_anthropic_provider_uses_the_anthropic_plugin() {
    let mut config = provider();
    config.kind = ApiProviderKind::Anthropic;
    let value = provider_config(&config, "sk", ChannelOptions::default(), None);
    assert_eq!(value["provider"]["apip-1"]["npm"], json!("@ai-sdk/anthropic"));
}

#[test]
fn anthropic_base_url_is_normalized_for_the_sdk() {
    let mut config = provider();
    config.kind = ApiProviderKind::Anthropic;
    config.base_url = "https://api.minimax.cn/anthropic".into();
    let value = provider_config(&config, "sk", ChannelOptions::default(), None);
    assert_eq!(
        value["provider"]["apip-1"]["options"]["baseURL"],
        json!("https://api.minimax.cn/anthropic/v1")
    );

    config.base_url = "https://api.minimax.cn/anthropic/v1".into();
    let value = provider_config(&config, "sk", ChannelOptions::default(), None);
    assert_eq!(
        value["provider"]["apip-1"]["options"]["baseURL"],
        json!("https://api.minimax.cn/anthropic/v1")
    );

    // OpenAI-compatible bases already carry their own version segment.
    config.kind = ApiProviderKind::OpenAiCompatible;
    config.base_url = "https://api.deepseek.com/v1".into();
    let value = provider_config(&config, "sk", ChannelOptions::default(), None);
    assert_eq!(
        value["provider"]["apip-1"]["options"]["baseURL"],
        json!("https://api.deepseek.com/v1")
    );
}

#[test]
fn the_overlay_writes_its_config_and_reports_the_directory() {
    let dir = tempfile::tempdir().unwrap();
    let overlay = OpenCodeOverlay::create(dir.path(), None, &provider(), "sk-live", ChannelOptions::default()).unwrap();

    let config = overlay.config_dir().join("opencode.json");
    assert!(config.is_file(), "the config is written");
    let written: serde_json::Value =
        serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    assert_eq!(written["provider"]["apip-1"]["options"]["apiKey"], json!("sk-live"));

    let (name, value) = overlay.env();
    assert_eq!(name, CONFIG_DIR_ENV);
    assert_eq!(value, overlay.config_dir().display().to_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&config).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "the key file is owner-only");
    }
}

#[test]
fn the_users_own_assets_are_linked_in_but_their_config_and_auth_are_not() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("base");
    fs::create_dir_all(base.join("plugin")).unwrap();
    fs::write(base.join("opencode.json"), "{}").unwrap();
    fs::write(base.join("auth.json"), "{}").unwrap();
    fs::write(base.join("AGENTS.md"), "mine").unwrap();

    let overlay = OpenCodeOverlay::create(dir.path(), Some(&base), &provider(), "sk", ChannelOptions::default()).unwrap();

    // Our config is ours, not the user's empty one.
    let written: serde_json::Value =
        serde_json::from_slice(&fs::read(overlay.config_dir().join("opencode.json")).unwrap()).unwrap();
    assert_eq!(written["provider"]["apip-1"]["name"], json!("Relay"));
    assert!(!overlay.config_dir().join("auth.json").exists(), "no credential copied");
    assert!(overlay.config_dir().join("plugin").exists(), "plugins still apply");
    assert!(overlay.config_dir().join("AGENTS.md").exists(), "their agent notes still apply");
}

#[test]
fn dropping_the_overlay_removes_it_and_leaves_the_users_directory_alone() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("base");
    fs::create_dir_all(base.join("plugin")).unwrap();
    fs::write(base.join("AGENTS.md"), "mine").unwrap();
    let root = dir.path().join("runs");

    let overlay = OpenCodeOverlay::create(&root, Some(&base), &provider(), "sk", ChannelOptions::default()).unwrap();
    let temp = overlay.config_dir().to_path_buf();
    assert!(temp.join("opencode.json").is_file());

    drop(overlay);

    assert!(!temp.exists(), "the temporary directory is gone");
    assert!(base.join("AGENTS.md").is_file(), "the user's file was never removed");
    assert!(base.join("plugin").is_dir(), "and neither was their directory");
}

#[test]
fn opencode_2_is_required_and_1x_is_refused_with_the_found_version() {
    assert!(require_opencode_v2("2.0.25").is_ok());
    assert!(require_opencode_v2("v2.1.0").is_ok());
    assert!(require_opencode_v2("opencode 2.0.3").is_ok());

    let error = require_opencode_v2("1.9.4").unwrap_err();
    assert_eq!(error.code(), "OPENCODE_2_REQUIRED");
    let shown = error.to_string();
    assert!(shown.contains("1.9.4"), "{shown}");
    assert!(shown.contains("2.0 or newer"), "{shown}");

    assert_eq!(
        require_opencode_v2("").unwrap_err().code(),
        "OPENCODE_2_REQUIRED",
        "an unparseable version is refused, not guessed"
    );
}

fn bot(instructions: &str, skills: Option<&std::path::Path>) -> crate::bots::SessionPackage {
    crate::bots::SessionPackage {
        slug: "dev".into(),
        name: "Dev".into(),
        instructions: instructions.into(),
        memory_mode: crate::bots::MemoryMode::Trellis,
        bot_dir: skills
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| std::path::PathBuf::from("/bots/dev")),
        engine_binding: Default::default(),
        mcp_mode: crate::bots::McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        permission_bias: Default::default(),
        extra_args: Vec::new(),
        default_working_dir: None,
        fingerprint: String::new(),
        skills: skills
            .map(|dir| {
                let path = dir.join("skills/notes/SKILL.md");
                if path.is_file() {
                    let directory = path
                        .parent()
                        .and_then(std::path::Path::file_name)
                        .map(|name| name.to_string_lossy().to_string())
                        .unwrap_or_else(|| "notes".to_string());
                    vec![crate::bots::SkillRef {
                        directory,
                        name: "notes".into(),
                        description: String::new(),
                        path: path.to_string_lossy().to_string(),
                        scope: "bot".into(),
                    }]
                } else {
                    Vec::new()
                }
            })
            .unwrap_or_default(),
    }
}

#[test]
fn a_bot_overlay_writes_the_managed_agents_file_and_links_its_skills() {
    let dir = tempfile::tempdir().unwrap();
    let bot_dir = dir.path().join("bot");
    std::fs::create_dir_all(bot_dir.join("skills/notes")).unwrap();
    std::fs::write(bot_dir.join("skills/notes/SKILL.md"), "---\nname: Notes\n---\nbody").unwrap();
    let package = bot("## Role\n\nKeep the docs true.", Some(&bot_dir));

    let overlay = OpenCodeOverlay::create_for_bot(
        dir.path(),
        None,
        &provider(),
        "sk",
        ChannelOptions::default(),
        Some(&package),
        None,
    )
    .unwrap();

    let agents = std::fs::read_to_string(overlay.config_dir().join(AGENTS_FILE)).unwrap();
    assert_eq!(agents, "## Role\n\nKeep the docs true.");
    assert!(overlay.config_dir().join("skills/notes/SKILL.md").is_file());
    let config_dir = overlay.config_dir().to_path_buf();
    drop(overlay);
    assert!(!config_dir.exists(), "the overlay is gone");
    assert!(
        bot_dir.join("skills/notes/SKILL.md").is_file(),
        "the user's skill survives"
    );
}

#[test]
fn an_acp_opencode_bot_overlay_writes_agents_md_for_native_system_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let package = bot(
        "# How you work\n\nKeep the docs true.\n\n# Host work rules\n\nAlways create an Item first.",
        None,
    );
    let overlay = OpenCodeOverlay::create_for_bot_acp(
        dir.path(),
        None,
        ChannelOptions::default(),
        &package,
        None,
    )
    .unwrap();
    let agents = std::fs::read_to_string(overlay.config_dir().join(AGENTS_FILE)).unwrap();
    assert!(agents.contains("Keep the docs true."));
    assert!(agents.contains("Always create an Item first."));
    let config: serde_json::Value = serde_json::from_slice(
        &std::fs::read(overlay.config_dir().join("opencode.json")).unwrap(),
    )
    .unwrap();
    // The isolated config still forces edit/shell to ask so the host tiers
    // (Full access auto-approval included) govern them.
    assert!(config["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|rule| rule["action"] == json!("shell") && rule["effect"] == json!("ask")));
}

#[test]
fn a_bot_overlay_builds_a_unique_skills_dir_from_resolved_skills_without_global_collision() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("base");
    let global_notes = base.join("skills/notes");
    let global_shared = base.join("skills/shared");
    let global_secret = base.join("skills/secret");
    for (path, body) in [
        (&global_notes, "global notes body"),
        (&global_shared, "shared body"),
        (&global_secret, "not allowed for this bot"),
    ] {
        fs::create_dir_all(path).unwrap();
        fs::write(path.join("SKILL.md"), body).unwrap();
    }
    let bot_dir = dir.path().join("bot");
    let private_notes = bot_dir.join("skills/notes");
    fs::create_dir_all(&private_notes).unwrap();
    fs::write(private_notes.join("SKILL.md"), "private notes body").unwrap();

    let mut package = bot("## Role\n\nUse the private notes.", Some(&bot_dir));
    package.skills = vec![
        crate::bots::SkillRef {
            directory: "notes".into(),
            name: "notes".into(),
            description: String::new(),
            path: global_notes.join("SKILL.md").to_string_lossy().to_string(),
            scope: "global".into(),
        },
        crate::bots::SkillRef {
            directory: "notes".into(),
            name: "notes".into(),
            description: String::new(),
            path: private_notes.join("SKILL.md").to_string_lossy().to_string(),
            scope: "bot".into(),
        },
        crate::bots::SkillRef {
            directory: "shared".into(),
            name: "shared".into(),
            description: String::new(),
            path: global_shared.join("SKILL.md").to_string_lossy().to_string(),
            scope: "global".into(),
        },
    ];

    let overlay = OpenCodeOverlay::create_for_bot(
        dir.path(),
        Some(&base),
        &provider(),
        "sk",
        ChannelOptions::default(),
        Some(&package),
        None,
    )
    .expect("global skills dir must not collide with the bot overlay skills dir");

    let linked = overlay.config_dir().join("skills");
    assert_eq!(
        fs::read_to_string(linked.join("notes/SKILL.md")).unwrap(),
        "private notes body"
    );
    assert_eq!(
        fs::read_to_string(linked.join("shared/SKILL.md")).unwrap(),
        "shared body"
    );
    assert!(!linked.join("secret").exists(), "disallowed global skill stays out");
    assert!(global_secret.join("SKILL.md").is_file(), "user files stay untouched");
}

#[test]
fn a_bot_without_instructions_or_skills_adds_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let package = bot("   ", None);

    let overlay = OpenCodeOverlay::create_for_bot(
        dir.path(),
        None,
        &provider(),
        "sk",
        ChannelOptions::default(),
        Some(&package),
        None,
    )
    .unwrap();

    assert!(!overlay.config_dir().join(AGENTS_FILE).exists());
    assert!(!overlay.config_dir().join("skills").exists());
}

#[test]
fn the_bots_selected_servers_become_opencode_mcp_entries() {
    let servers = vec![
        serde_json::json!({"id":"s1","name":"docs","command":"npx","args":["-y","docs-mcp"],"env":{"TOKEN":"x"}}),
        serde_json::json!({"id":"s2","name":"remote","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer y"}}),
        serde_json::json!({"id":"s3","name":"off","command":"x","enabled":false}),
        serde_json::json!({"id":"s4","name":"","command":"x"}),
    ];

    let mcp = mcp_config(&servers, &|_, _| None);

    assert_eq!(mcp["docs"]["type"], serde_json::json!("local"));
    assert_eq!(mcp["docs"]["command"], serde_json::json!(["npx", "-y", "docs-mcp"]));
    assert_eq!(mcp["docs"]["environment"]["TOKEN"], serde_json::json!("x"));
    assert_eq!(mcp["remote"]["type"], serde_json::json!("remote"));
    assert_eq!(mcp["remote"]["headers"]["Authorization"], serde_json::json!("Bearer y"));
    assert!(mcp.get("off").is_none(), "a disabled server is left out");
    assert_eq!(mcp.as_object().unwrap().len(), 2, "an unnamed server is left out");
}

#[test]
fn an_isolated_selection_is_written_and_an_inherited_one_is_not() {
    let servers = vec![serde_json::json!({"id":"s1","name":"docs","command":"npx"})];
    let mcp = mcp_config(&servers, &|_, _| None);

    let isolated = provider_config(&provider(), "sk", ChannelOptions::default(), Some(&mcp));
    assert_eq!(isolated["mcp"]["docs"]["type"], serde_json::json!("local"));

    let inherited = provider_config(&provider(), "sk", ChannelOptions::default(), None);
    assert!(inherited.get("mcp").is_none(), "OpenCode keeps its own list");
}

#[test]
fn environment_and_headers_references_expand_from_the_lookup() {
    let servers = vec![
        serde_json::json!({"id":"s1","name":"docs","command":"npx","env":{"TOKEN":"${DOCS_TOKEN}","PLAIN":"kept"}}),
        serde_json::json!({"id":"s2","name":"remote","url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer ${REMOTE_TOKEN}"}}),
    ];
    let lookup = |owner: &str, name: &str| -> Option<String> {
        match (owner, name) {
            ("s1", "DOCS_TOKEN") => Some("vault-docs".to_string()),
            ("s2", "REMOTE_TOKEN") => Some("vault-remote".to_string()),
            _ => None,
        }
    };

    let mcp = mcp_config(&servers, &lookup);

    assert_eq!(mcp["docs"]["environment"]["TOKEN"], serde_json::json!("vault-docs"));
    assert_eq!(mcp["docs"]["environment"]["PLAIN"], serde_json::json!("kept"));
    assert_eq!(
        mcp["remote"]["headers"]["Authorization"],
        serde_json::json!("Bearer vault-remote")
    );
}

#[test]
fn a_server_with_a_reference_that_cannot_be_resolved_is_left_out_whole() {
    let servers = vec![
        serde_json::json!({"id":"s1","name":"docs","command":"npx","env":{"TOKEN":"${MISSING}"}}),
        serde_json::json!({"id":"s2","name":"fine","command":"npx"}),
    ];

    let mcp = mcp_config(&servers, &|_, _| None);

    assert!(mcp.get("docs").is_none(), "a half-expanded server is not written");
    assert!(mcp.get("fine").is_some(), "the others still are");
}

#[test]
fn a_server_owned_by_its_id_reads_the_key_the_encrypt_flow_saved() {
    let servers = vec![serde_json::json!({
        "id": "srv-1",
        "name": "Docs",
        "command": "npx",
        "env": { "TOKEN": "${DOCS_TOKEN}" }
    })];
    // The lookup only holds the id owner, as the store does after Encrypt.
    let lookup = |owner: &str, name: &str| -> Option<String> {
        (owner == "srv-1" && name == "DOCS_TOKEN").then(|| "from-vault".to_string())
    };

    let mcp = mcp_config(&servers, &lookup);

    assert_eq!(mcp["Docs"]["environment"]["TOKEN"], serde_json::json!("from-vault"));
}

#[test]
fn a_server_without_an_id_falls_back_to_its_name_as_the_owner() {
    let servers = vec![serde_json::json!({
        "name": "Docs",
        "command": "npx",
        "env": { "TOKEN": "${DOCS_TOKEN}" }
    })];
    let lookup = |owner: &str, name: &str| -> Option<String> {
        (owner == "Docs" && name == "DOCS_TOKEN").then(|| "by-name".to_string())
    };

    let mcp = mcp_config(&servers, &lookup);

    assert_eq!(mcp["Docs"]["environment"]["TOKEN"], serde_json::json!("by-name"));
}

fn second_provider() -> ApiProviderConfig {
    ApiProviderConfig {
        id: "apip-2".into(),
        name: "Claude".into(),
        kind: ApiProviderKind::Anthropic,
        base_url: "https://api.anthropic.com".into(),
        models: vec!["claude-sonnet".into()],
        default_model: None,
        enabled: true,
        agent_id: None,
    }
}

#[test]
fn a_provider_overlay_keeps_everything_the_user_already_configured() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("user");
    std::fs::create_dir_all(&base).unwrap();
    let user_config = serde_json::json!({
        "$schema": "https://opencode.ai/config.json",
        "theme": "tokyonight",
        "provider": {
            "local-llama": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "http://localhost:11434/v1" } }
        }
    });
    let user_text = serde_json::to_string_pretty(&user_config).unwrap();
    std::fs::write(base.join(AGENTS_FILE), "their notes").unwrap();
    std::fs::write(base.join("opencode.json"), &user_text).unwrap();

    let providers = vec![
        (provider(), "sk-1".to_string()),
        (second_provider(), "sk-2".to_string()),
    ];
    let overlay = OpenCodeOverlay::create_for_providers(
        dir.path(),
        Some(&base),
        &providers,
        ChannelOptions::default(),
    )
    .unwrap();

    let written: serde_json::Value =
        serde_json::from_slice(&std::fs::read(overlay.config_dir().join("opencode.json")).unwrap())
            .unwrap();
    assert_eq!(written["theme"], serde_json::json!("tokyonight"), "user fields kept");
    assert_eq!(
        written["provider"]["local-llama"]["options"]["baseURL"],
        serde_json::json!("http://localhost:11434/v1"),
        "the user's own provider is kept"
    );
    assert_eq!(
        written["provider"]["apip-1"]["npm"],
        serde_json::json!("@ai-sdk/openai-compatible")
    );
    assert_eq!(
        written["provider"]["apip-2"]["npm"],
        serde_json::json!("@ai-sdk/anthropic"),
        "every enabled provider is merged"
    );
    assert_eq!(
        std::fs::read_to_string(base.join("opencode.json")).unwrap(),
        user_text,
        "the user's file is byte-for-byte untouched"
    );
    let config_dir = overlay.config_dir().to_path_buf();
    drop(overlay);
    assert!(!config_dir.exists(), "the overlay is removed with the process");
    assert!(base.join("opencode.json").is_file());
}

#[test]
fn a_provider_overlay_without_a_user_file_still_names_them() {
    let dir = tempfile::tempdir().unwrap();
    let overlay = OpenCodeOverlay::create_for_providers(
        dir.path(),
        None,
        &[(provider(), "sk".to_string())],
        ChannelOptions::default(),
    )
    .unwrap();

    let written: serde_json::Value =
        serde_json::from_slice(&std::fs::read(overlay.config_dir().join("opencode.json")).unwrap())
            .unwrap();
    assert_eq!(written["$schema"], serde_json::json!("https://opencode.ai/config.json"));
    assert!(written["provider"]["apip-1"].is_object());
    assert!(written.get("mcp").is_none());
}

#[test]
fn a_large_or_broken_user_file_is_ignored_instead_of_failing() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().join("user");
    std::fs::create_dir_all(&base).unwrap();
    std::fs::write(base.join("opencode.json"), "{ not json").unwrap();

    let overlay = OpenCodeOverlay::create_for_providers(
        dir.path(),
        Some(&base),
        &[(provider(), "sk".to_string())],
        ChannelOptions::default(),
    )
    .unwrap();

    let written: serde_json::Value =
        serde_json::from_slice(&std::fs::read(overlay.config_dir().join("opencode.json")).unwrap())
            .unwrap();
    assert!(written["provider"]["apip-1"].is_object());
}
