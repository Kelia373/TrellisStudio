//! Built-in bot templates: catalog completeness, de-project-coupled copy, and
//! what creating a bot from a template writes to disk.

use std::collections::HashSet;
use std::fs;

use super::templates::{self, BotTemplateCategory};
use super::*;

fn request(name: &str) -> SaveBotRequest {
    SaveBotRequest {
        slug: None,
        name: name.into(),
        avatar: None,
        engine_binding: EngineBinding::default(),
        memory_mode: MemoryMode::Trellis,
        include_user_md: true,
        mcp_mode: McpMode::Inherit,
        mcp_server_ids: Vec::new(),
        skill_mode: SkillMode::Inherit,
        skill_names: Vec::new(),
        permission_bias: None,
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    }
}

#[test]
fn catalog_has_the_eight_single_bot_templates_grouped_by_category() {
    let catalog = templates::all();
    assert_eq!(catalog.len(), 8, "8 built-in single-bot templates");

    let engineering: Vec<&str> = catalog
        .iter()
        .filter(|template| template.category == BotTemplateCategory::Engineering)
        .map(|template| template.id.as_str())
        .collect();
    let general: Vec<&str> = catalog
        .iter()
        .filter(|template| template.category == BotTemplateCategory::General)
        .map(|template| template.id.as_str())
        .collect();
    assert_eq!(
        engineering,
        vec![
            "architect",
            "developer",
            "design-engineer",
            "reviewer",
            "release-ops"
        ]
    );
    assert_eq!(general, vec!["general-assistant", "deep-researcher", "tech-writer"]);

    let ids: HashSet<&str> = catalog.iter().map(|template| template.id.as_str()).collect();
    assert_eq!(ids.len(), catalog.len(), "template ids are unique");
    for template in &catalog {
        let id = &template.id;
        assert!(!id.is_empty(), "id");
        assert!(!template.name.en.is_empty() && !template.name.zh.is_empty(), "{id} name");
        assert!(
            !template.subtitle.en.is_empty() && !template.subtitle.zh.is_empty(),
            "{id} subtitle"
        );
        assert!(
            !template.summary.en.is_empty() && !template.summary.zh.is_empty(),
            "{id} summary"
        );
        assert!(
            !template.model_tier_hint.en.is_empty() && !template.model_tier_hint.zh.is_empty(),
            "{id} model tier hint"
        );
        assert!(
            !template.collaboration.upstream.en.is_empty()
                && !template.collaboration.upstream.zh.is_empty(),
            "{id} upstream"
        );
        assert!(
            !template.collaboration.downstream.en.is_empty()
                && !template.collaboration.downstream.zh.is_empty(),
            "{id} downstream"
        );
        assert!(
            matches!(
                template.avatar.style.as_str(),
                "bottts" | "open-peeps" | "pixel-art"
            ),
            "{id} avatar style {}",
            template.avatar.style
        );
        assert!(!template.avatar.seed.trim().is_empty(), "{id} avatar seed");
        assert!(
            !template.starter_prompt.en.trim().is_empty()
                && !template.starter_prompt.zh.trim().is_empty(),
            "{id} starter prompt"
        );
        assert!(
            template.soul_md.len() >= 400,
            "{id} SOUL.md is a full role brief, not a placeholder"
        );
        for heading in ["# Role", "## What you do", "## Working style", "## Boundaries"] {
            assert!(
                template.soul_md.contains(heading),
                "{id} SOUL.md has {heading}"
            );
        }
        assert!(
            !template.soul_md.contains("What this bot is for, in a sentence or two."),
            "{id} does not reuse the blank SOUL placeholder"
        );
    }
}

#[test]
fn default_permission_tiers_match_the_product_contract() {
    let permission = |id: &str| templates::find(id).unwrap().default_permission_bias;
    assert_eq!(permission("architect"), PermissionBias::Ask);
    assert_eq!(permission("developer"), PermissionBias::AcceptEdits);
    assert_eq!(permission("design-engineer"), PermissionBias::AcceptEdits);
    assert_eq!(permission("reviewer"), PermissionBias::Ask);
    assert_eq!(permission("release-ops"), PermissionBias::Ask);
    assert_eq!(permission("general-assistant"), PermissionBias::Ask);
    assert_eq!(permission("deep-researcher"), PermissionBias::Ask);
    assert_eq!(permission("tech-writer"), PermissionBias::AcceptEdits);
}

#[test]
fn catalog_copy_has_no_repository_or_model_vendor_hardcoding() {
    let catalog = templates::all();
    let everything = serde_json::to_string(&catalog).unwrap().to_lowercase();
    for forbidden in [
        // Repositories and product names from this workspace or elsewhere.
        "trellisstudio",
        "kelia373",
        "pointstudio",
        "termul",
        "github.com",
        // Model vendors and concrete products.
        "anthropic",
        "openai",
        "claude",
        "codex",
        "gpt-",
        "chatgpt",
        "gemini",
        "deepseek",
        "qwen",
        "llama",
        "mistral",
        "copilot",
        "cursor",
        "windsurf",
        "minimax",
        "moonshot",
        "kimi",
        "grok",
        "azure",
        "bedrock",
        "vertex",
    ] {
        assert!(
            !everything.contains(forbidden),
            "template catalog must not mention {forbidden:?}"
        );
    }

    for template in &catalog {
        let id = &template.id;
        let role_copy = format!(
            "{} {} {} {} {} {} {} {} {}",
            template.soul_md,
            template.subtitle.en,
            template.subtitle.zh,
            template.summary.en,
            template.summary.zh,
            template.model_tier_hint.en,
            template.model_tier_hint.zh,
            template.starter_prompt.en,
            template.starter_prompt.zh
        )
        .to_lowercase();
        for tied in [
            "github",
            "gitlab",
            "bitbucket",
            "slack",
            "typescript",
            "javascript",
            "python",
            "react",
            "next.js",
            "docker",
            "kubernetes",
        ] {
            assert!(
                !role_copy.contains(tied),
                "{id} role copy is bound to {tied:?}"
            );
        }
    }
}

#[test]
fn templates_serialize_to_camel_case_with_stable_categories_and_tiers() {
    let catalog = serde_json::to_value(templates::all()).unwrap();
    let developer = catalog
        .as_array()
        .unwrap()
        .iter()
        .find(|template| template["id"] == "developer")
        .unwrap();
    assert_eq!(developer["category"], "engineering");
    assert_eq!(developer["defaultPermissionBias"], "accept-edits");
    assert_eq!(developer["name"]["en"], "Full-stack Developer");
    assert_eq!(developer["name"]["zh"], "全栈开发");
    assert!(developer["modelTierHint"]["zh"].as_str().unwrap().contains("写码"));
    assert!(developer["starterPrompt"]["en"].as_str().unwrap().contains("baseline"));
    assert!(developer["soulMd"].as_str().unwrap().contains("## Boundaries"));
    assert_eq!(developer["avatar"]["style"], "bottts");
    assert_eq!(developer["avatar"]["seed"], "cobalt");
    assert!(developer["collaboration"]["upstream"]["zh"].is_string());
    assert!(developer["collaboration"]["downstream"]["en"].is_string());
}

#[test]
fn creating_a_bot_from_a_template_writes_its_soul_and_default_permission() {
    let dir = tempfile::tempdir().unwrap();
    let bots = Bots::new(dir.path());
    let template = templates::find("developer").unwrap();

    let mut body = request("Dev");
    body.template_id = Some("developer".into());
    let view = bots.save(body).unwrap();

    assert_eq!(view.meta.slug, "dev");
    assert_eq!(view.meta.template_id.as_deref(), Some("developer"));
    assert_eq!(view.meta.permission_bias, PermissionBias::AcceptEdits);
    let bot_dir = dir.path().join("bots/dev");
    assert_eq!(
        fs::read_to_string(bot_dir.join("SOUL.md")).unwrap(),
        template.soul_md
    );
    let stored: serde_json::Value =
        serde_json::from_slice(&fs::read(bot_dir.join("bot.json")).unwrap()).unwrap();
    assert_eq!(stored["templateId"], "developer");
    assert_eq!(stored["permissionBias"], "accept-edits");

    let loaded = bots.get("dev").unwrap();
    assert_eq!(loaded.meta.template_id.as_deref(), Some("developer"));
    assert_eq!(loaded.meta.permission_bias, PermissionBias::AcceptEdits);
}

#[test]
fn a_template_create_honours_an_explicit_permission_and_copies_the_avatar() {
    let dir = tempfile::tempdir().unwrap();
    let bots = Bots::new(dir.path());
    let mut body = request("Reviewer");
    body.template_id = Some("reviewer".into());
    body.permission_bias = Some(PermissionBias::Ask);
    body.avatar = Some("bottts:flint:d9e1ea".into());

    let view = bots.save(body).unwrap();

    assert_eq!(view.meta.permission_bias, PermissionBias::Ask);
    assert_eq!(view.meta.avatar.as_deref(), Some("bottts:flint:d9e1ea"));
    assert_eq!(
        fs::read_to_string(dir.path().join("bots/reviewer/SOUL.md")).unwrap(),
        templates::find("reviewer").unwrap().soul_md
    );
}

#[test]
fn an_unknown_template_is_refused_and_a_blank_bot_stays_on_the_generic_soul() {
    let dir = tempfile::tempdir().unwrap();
    let bots = Bots::new(dir.path());

    let mut unknown = request("Ghost");
    unknown.template_id = Some("not-a-template".into());
    let error = bots.save(unknown).unwrap_err();
    assert_eq!(error.code(), "BOT_INVALID_INPUT");
    assert!(error.detail().contains("not-a-template"));
    assert!(!dir.path().join("bots/ghost").exists());

    let blank = bots.save(request("Blank")).unwrap();
    assert!(blank.meta.template_id.is_none());
    assert_eq!(blank.meta.permission_bias, PermissionBias::SameAsChat);
    let soul = fs::read_to_string(dir.path().join("bots/blank/SOUL.md")).unwrap();
    assert!(soul.contains("What this bot is for, in a sentence or two."));
}

#[test]
fn explicit_same_as_chat_is_never_overwritten_by_the_template_default() {
    let dir = tempfile::tempdir().unwrap();
    let bots = Bots::new(dir.path());
    let mut body = request("Explicit");
    body.template_id = Some("developer".into());
    body.permission_bias = Some(PermissionBias::SameAsChat);
    let view = bots.save(body).unwrap();
    assert_eq!(view.meta.permission_bias, PermissionBias::SameAsChat);
    let stored: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.path().join("bots/explicit/bot.json")).unwrap())
            .unwrap();
    assert_eq!(stored["permissionBias"], "same-as-chat");

    let mut explicit_accept = request("ExplicitAccept");
    explicit_accept.template_id = Some("reviewer".into());
    explicit_accept.permission_bias = Some(PermissionBias::AcceptEdits);
    let saved = bots.save(explicit_accept).unwrap();
    assert_eq!(saved.meta.permission_bias, PermissionBias::AcceptEdits);
}

#[test]
fn updating_a_template_bot_keeps_its_link_and_authored_soul() {
    let dir = tempfile::tempdir().unwrap();
    let bots = Bots::new(dir.path());
    let mut create = request("Writer");
    create.template_id = Some("tech-writer".into());
    let created = bots.save(create).unwrap();
    let bot_dir = dir.path().join("bots/writer");
    fs::write(bot_dir.join("SOUL.md"), "My edited SOUL").unwrap();

    let mut update = request("Writer Renamed");
    update.slug = Some(created.meta.slug.clone());
    update.permission_bias = Some(PermissionBias::AcceptEdits);
    let saved = bots.save(update).unwrap();

    assert_eq!(saved.meta.template_id.as_deref(), Some("tech-writer"));
    assert_eq!(saved.meta.name, "Writer Renamed");
    assert_eq!(
        fs::read_to_string(bot_dir.join("SOUL.md")).unwrap(),
        "My edited SOUL",
        "an update never rewrites authored SOUL.md"
    );
}
