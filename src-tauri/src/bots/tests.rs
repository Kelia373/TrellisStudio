//! The bot service: create/update/duplicate/delete, who owns which file, and
//! what the panel reads back.

use std::fs;

use super::*;

fn fixture() -> (tempfile::TempDir, Bots) {
    let dir = tempfile::tempdir().unwrap();
    let bots = Bots::new(dir.path());
    (dir, bots)
}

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
        permission_bias: PermissionBias::SameAsChat,
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    }
}

#[test]
fn a_new_bot_gets_its_directory_a_soul_a_memory_and_a_manifest() {
    let (dir, bots) = fixture();

    let view = bots.save(request("Release Notes")).unwrap();

    assert_eq!(view.meta.slug, "release-notes");
    assert_eq!(view.meta.name, "Release Notes");
    let bot_dir = dir.path().join("bots").join("release-notes");
    for file in [
        "SOUL.md",
        "MEMORY.md",
        "bot.json",
        "AGENTS.md",
        "CLAUDE.md",
    ] {
        assert!(bot_dir.join(file).is_file(), "{file} is written");
    }
    let agents = fs::read_to_string(bot_dir.join("AGENTS.md")).unwrap();
    assert!(agents.contains("Release Notes"));
    assert!(agents.contains("SOUL.md"));
    assert!(agents.contains("MEMORY.md"));
    assert!(agents.contains("memory/<topic>.md"));
    assert!(agents.contains("skills/"));
    assert!(agents.contains("Trellis"));
    assert!(!agents.contains("## Role"), "SOUL.md is not copied into AGENTS.md");
    assert_eq!(
        fs::read_to_string(bot_dir.join("CLAUDE.md")).unwrap(),
        "@AGENTS.md\n"
    );
    assert!(view.soul_bytes > 0);
    assert_eq!(view.memory_lines, 0, "only the comment line is there");
    assert_eq!(bots.list().unwrap().len(), 1);
}

#[test]
fn a_second_bot_with_the_same_name_gets_the_next_number() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    let second = bots.save(request("dev")).unwrap();

    assert_eq!(second.meta.slug, "dev-2");
    assert_eq!(second.meta.name, "dev");
    assert!(dir.path().join("bots/dev/bot.json").is_file());
    assert!(dir.path().join("bots/dev-2/bot.json").is_file());
}

#[test]
fn chinese_suffixed_bot_names_do_not_collide_on_the_stripped_slug() {
    let (_dir, bots) = fixture();

    // All three strip to the ASCII part "bot"; each later create takes the
    // next numbered folder and keeps its own display name.
    let first = bots.save(request("架构Bot")).unwrap();
    let second = bots.save(request("开发Bot")).unwrap();
    let third = bots.save(request("测试Bot")).unwrap();

    assert_eq!(first.meta.slug, "bot");
    assert_eq!(first.meta.name, "架构Bot");
    assert_eq!(second.meta.slug, "bot-2");
    assert_eq!(second.meta.name, "开发Bot");
    assert_eq!(third.meta.slug, "bot-3");
    assert_eq!(third.meta.name, "测试Bot");
    assert_eq!(bots.list().unwrap().len(), 3);
}

#[test]
fn a_numbered_suffix_is_cut_to_the_slug_limit() {
    let (_dir, bots) = fixture();
    let long = "x".repeat(64);

    let first = bots.save(request(&long)).unwrap();
    let second = bots.save(request(&long)).unwrap();

    assert_eq!(first.meta.slug, long);
    assert_eq!(second.meta.slug.len(), 64);
    assert!(second.meta.slug.ends_with("-2"), "{}", second.meta.slug);
    assert_eq!(second.meta.name, long);
}

#[test]
fn a_name_with_only_chinese_in_it_gets_a_numbered_folder() {
    let (dir, bots) = fixture();

    let first = bots.save(request("架构助手")).unwrap();
    let second = bots.save(request("每日行业资讯")).unwrap();

    // The display name is kept as written; the folder is the next free
    // `bot-<n>`, which is a legal slug on every platform.
    assert_eq!(first.meta.slug, "bot-1");
    assert_eq!(first.meta.name, "架构助手");
    assert_eq!(second.meta.slug, "bot-2");
    assert_eq!(second.meta.name, "每日行业资讯");
    for slug in ["bot-1", "bot-2"] {
        let bot_dir = dir.path().join("bots").join(slug);
        for file in ["SOUL.md", "MEMORY.md", "bot.json"] {
            assert!(bot_dir.join(file).is_file(), "{slug}/{file} is written");
        }
    }
    assert_eq!(bots.list().unwrap().len(), 2);
}

#[test]
fn a_numbered_folder_skips_one_another_bot_already_owns() {
    let (dir, bots) = fixture();
    // "Bot 1" takes `bot-1` the ordinary way; the Chinese-named bot takes 2.
    bots.save(request("Bot 1")).unwrap();

    let view = bots.save(request("常规")).unwrap();

    assert_eq!(view.meta.slug, "bot-2");
    assert_eq!(view.meta.name, "常规");
    assert!(dir.path().join("bots/bot-1/bot.json").is_file());
    assert!(dir.path().join("bots/bot-2/bot.json").is_file());
}

#[test]
fn a_duplicate_under_a_chinese_name_gets_a_numbered_folder() {
    let (_dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    let copy = bots
        .duplicate(DuplicateBotRequest {
            slug: "dev".into(),
            name: "开发副本".into(),
        })
        .unwrap();

    assert_eq!(copy.meta.slug, "bot-1");
    assert_eq!(copy.meta.name, "开发副本");
}

#[test]
fn an_update_rewrites_the_manifest_and_leaves_the_users_files_alone() {
    let (dir, bots) = fixture();
    let created = bots.save(request("Dev")).unwrap();
    let soul = dir.path().join("bots/dev/SOUL.md");
    fs::write(&soul, "## Role\n\nMine.").unwrap();

    let mut update = request("Dev (renamed)");
    update.slug = Some(created.meta.slug.clone());
    update.memory_mode = MemoryMode::Native;
    let updated = bots.save(update).unwrap();

    assert_eq!(updated.meta.name, "Dev (renamed)");
    assert_eq!(updated.meta.memory_mode, MemoryMode::Native);
    assert_eq!(fs::read_to_string(&soul).unwrap(), "## Role\n\nMine.");
}

#[test]
fn an_update_of_a_bot_that_does_not_exist_is_refused() {
    let (_dir, bots) = fixture();
    let mut update = request("Ghost");
    update.slug = Some("ghost".into());

    let error = bots.save(update).unwrap_err();

    assert_eq!(error, BotError::NotFound("ghost".into()));
    assert!(!bots_root_exists(&bots), "nothing was created");
}

fn bots_root_exists(bots: &Bots) -> bool {
    bots.list().map(|bots| !bots.is_empty()).unwrap_or(false)
}

#[test]
fn delete_removes_the_directory_and_a_second_delete_is_quiet() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    assert!(bots.bot_dir("dev").unwrap().ends_with("bots/dev"));
    assert!(bots.delete("dev").unwrap());
    assert!(!dir.path().join("bots/dev").exists());
    assert!(bots.list().unwrap().is_empty());
    assert!(!bots.delete("dev").unwrap());
}

#[test]
fn transient_directory_lock_is_retried_until_the_handle_releases() {
    use std::cell::Cell;

    let calls = Cell::new(0);
    let sleeps = Cell::new(0);
    super::remove_dir_all_retrying_with(
        std::path::Path::new("bot-dir"),
        |_| {
            let next = calls.get() + 1;
            calls.set(next);
            if next < 3 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "os error 32",
                ))
            } else {
                Ok(())
            }
        },
        |_| sleeps.set(sleeps.get() + 1),
    )
    .unwrap();
    assert_eq!(calls.get(), 3);
    assert_eq!(sleeps.get(), 2, "two transient locks wait before the third try");
}

#[test]
fn persistent_lock_gives_up_after_the_retry_limit() {
    use std::cell::Cell;

    let calls = Cell::new(0);
    let sleeps = Cell::new(0);
    let error = super::remove_dir_all_retrying_with(
        std::path::Path::new("bot-dir"),
        |_| {
            calls.set(calls.get() + 1);
            Err(std::io::Error::from_raw_os_error(32))
        },
        |_| sleeps.set(sleeps.get() + 1),
    )
    .unwrap_err();
    assert_eq!(calls.get(), super::DELETE_RETRY_LIMIT + 1);
    assert_eq!(sleeps.get(), super::DELETE_RETRY_LIMIT);
    assert_eq!(error.raw_os_error(), Some(32));
}

#[test]
fn a_non_transient_delete_error_is_not_retried() {
    use std::cell::Cell;

    let calls = Cell::new(0);
    super::remove_dir_all_retrying_with(
        std::path::Path::new("bot-dir"),
        |_| {
            calls.set(calls.get() + 1);
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "missing",
            ))
        },
        |_| panic!("a missing directory must not wait"),
    )
    .unwrap_err();
    assert_eq!(calls.get(), 1);
}

#[test]
fn duplicate_copies_the_authored_files_and_starts_a_manifest_of_its_own() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");
    fs::write(dev.join("MEMORY.md"), "2026-12-01 a note\n").unwrap();
    fs::create_dir_all(dev.join("memory")).unwrap();
    fs::write(dev.join("memory/decisions.md"), "we chose A").unwrap();
    fs::create_dir_all(dev.join("skills/notes")).unwrap();
    fs::write(
        dev.join("skills/notes/SKILL.md"),
        "---\nname: Notes\ndescription: notes.\n---\nbody",
    )
    .unwrap();

    let copy = bots
        .duplicate(DuplicateBotRequest {
            slug: "dev".into(),
            name: "Dev Two".into(),
        })
        .unwrap();

    assert_eq!(copy.meta.slug, "dev-two");
    assert_eq!(copy.meta.name, "Dev Two");
    assert_eq!(copy.memory_lines, 1);
    assert_eq!(copy.skills, vec!["notes".to_string()]);
    let copied = dir.path().join("bots/dev-two");
    assert_eq!(
        fs::read_to_string(copied.join("memory/decisions.md")).unwrap(),
        "we chose A"
    );
    assert!(copied.join("skills/notes/SKILL.md").is_file());
}

#[test]
fn duplicate_refuses_a_name_that_is_already_taken() {
    let (_dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    bots.save(request("Other")).unwrap();

    let error = bots
        .duplicate(DuplicateBotRequest {
            slug: "dev".into(),
            name: "Other".into(),
        })
        .unwrap_err();

    assert_eq!(error, BotError::Exists("other".into()));
}

#[test]
fn a_file_is_written_and_read_back_through_the_service() {
    let (_dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    let written = bots
        .write_file("dev", "memory/decisions.md", "we chose A")
        .unwrap();
    assert_eq!(written.target, "memory/decisions.md");
    assert!(written.exists);

    let read_back = bots.read_file("dev", "memory/decisions.md").unwrap();
    assert_eq!(read_back.content, "we chose A");
}

#[test]
fn a_stale_file_revision_is_refused_without_overwriting_the_disk_change() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");

    let soul = bots.read_file("dev", "SOUL.md").unwrap();
    assert_eq!(soul.revision.len(), 64, "SOUL.md carries its sha256 revision");
    let written = bots
        .write_file_checked("dev", "SOUL.md", "edited", Some(&soul.revision))
        .unwrap();
    assert_ne!(written.revision, soul.revision);
    assert_eq!(
        bots.read_file("dev", "SOUL.md").unwrap().content,
        "edited"
    );

    // An agent memory write changes MEMORY.md behind the editor's back.
    let memory = bots.read_file("dev", "MEMORY.md").unwrap();
    fs::write(dev.join("MEMORY.md"), "2026-12-15 agent note\n").unwrap();
    let error = bots
        .write_file_checked("dev", "MEMORY.md", "stale editor body", Some(&memory.revision))
        .unwrap_err();
    assert_eq!(error.code(), "BOT_FILE_CONFLICT");
    assert_eq!(
        fs::read_to_string(dev.join("MEMORY.md")).unwrap(),
        "2026-12-15 agent note\n",
        "the fresh agent memory survives a stale save"
    );

    // A missing topic file reports the absent revision and accepts it once.
    let missing = bots.read_file("dev", "memory/fresh.md").unwrap();
    assert!(!missing.exists);
    assert_eq!(missing.revision, "absent");
    let created = bots
        .write_file_checked("dev", "memory/fresh.md", "first note", Some(&missing.revision))
        .unwrap();
    assert_eq!(created.revision.len(), 64);
    assert_eq!(
        bots.read_file("dev", "memory/fresh.md").unwrap().content,
        "first note"
    );
}

#[test]
fn the_shared_profile_lives_beside_the_bots_and_ignores_the_slug() {
    let (dir, bots) = fixture();

    let written = bots.write_file("", "USER.md", "Ada, writes docs.").unwrap();
    assert_eq!(written.target, "USER.md");
    assert!(dir.path().join("bots/USER.md").is_file());
    assert_eq!(bots.read_user_md().unwrap().content, "Ada, writes docs.");
    assert_eq!(
        bots.read_file("anything", "USER.md").unwrap().content,
        "Ada, writes docs."
    );
}

#[test]
fn the_shared_profile_write_checks_its_revision_and_answers_conflict() {
    let (dir, bots) = fixture();
    let first = bots.write_user_md_checked("Ada, writes docs.", None).unwrap();
    let stale = bots.write_user_md_checked("Ada, stale", Some(&first.revision)).unwrap();
    assert_eq!(stale.content, "Ada, stale");
    fs::write(dir.path().join("bots/USER.md"), "Changed on disk").unwrap();
    let error = bots
        .write_user_md_checked("old editor body", Some(&stale.revision))
        .unwrap_err();
    assert_eq!(error.code(), "BOT_FILE_CONFLICT");
    assert_eq!(
        fs::read_to_string(dir.path().join("bots/USER.md")).unwrap(),
        "Changed on disk"
    );
}

#[test]
fn a_file_operation_on_an_unknown_bot_is_not_found() {
    let (_dir, bots) = fixture();
    assert_eq!(
        bots.read_file("ghost", "SOUL.md").unwrap_err(),
        BotError::NotFound("ghost".into())
    );
    assert_eq!(
        bots.write_file("ghost", "SOUL.md", "x").unwrap_err(),
        BotError::NotFound("ghost".into())
    );
}

#[test]
fn traversal_and_unknown_targets_are_refused_before_the_filesystem() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    for target in ["../SOUL.md", "memory/../../SOUL.md", "bot.json", "/etc/passwd"] {
        let error = bots.read_file("dev", target).unwrap_err();
        assert_eq!(error.code(), "BOT_FILE_NOT_ALLOWED", "{target}");
    }
    assert!(!dir.path().join("bots/dev/bot.json").metadata().is_err(), "bot.json is still there");
}

#[test]
fn the_preview_carries_the_memory_fence_and_only_skill_descriptions() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");
    fs::write(dev.join("MEMORY.md"), "2026-12-01 a note\n").unwrap();
    bots.write_file("", "USER.md", "Ada, writes docs.").unwrap();
    fs::create_dir_all(dev.join("skills/notes")).unwrap();
    fs::write(
        dev.join("skills/notes/SKILL.md"),
        "---\nname: Notes\ndescription: Writes release notes.\n---\nSECRET BODY",
    )
    .unwrap();

    let preview = bots.preview("dev").unwrap();

    assert!(preview.instructions.contains("Ada, writes docs."));
    assert!(preview.instructions.contains("<memory-notes>"));
    assert!(preview.instructions.contains("Writes release notes."));
    assert!(!preview.instructions.contains("SECRET BODY"));
}

#[test]
fn a_directory_without_a_manifest_is_left_out_of_the_list() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    fs::create_dir_all(dir.path().join("bots/junk")).unwrap();

    let listed = bots.list().unwrap();

    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].meta.slug, "dev");
}

#[test]
fn an_invalid_slug_from_a_client_is_a_refusal_not_a_path() {
    let (_dir, bots) = fixture();
    assert_eq!(
        bots.get("../store").unwrap_err().code(),
        "BOT_INVALID_SLUG"
    );
    assert_eq!(bots.preview("a/b").unwrap_err().code(), "BOT_INVALID_SLUG");
}

#[test]
fn a_session_package_carries_the_package_and_the_memory_location() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");
    fs::write(dev.join("MEMORY.md"), "2026-12-01 a note\n").unwrap();

    let package = bots.session_package("dev").unwrap();

    assert_eq!(package.slug, "dev");
    assert_eq!(package.name, "Dev");
    assert_eq!(package.memory_mode, MemoryMode::Trellis);
    assert!(package.bot_dir.ends_with("bots/dev"));
    assert!(package.instructions.contains("<memory-notes>"));
    assert!(package.instructions.contains("a note"));
}

#[test]
fn session_fingerprint_tracks_body_only_skill_edits_and_compiled_instructions() {
    let (dir, bots) = fixture();
    let mut req = request("Dev");
    req.skill_mode = SkillMode::Isolated;
    bots.save(req).unwrap();
    let dev = dir.path().join("bots/dev");
    let skill = dev.join("skills/notes/SKILL.md");
    fs::create_dir_all(skill.parent().unwrap()).unwrap();
    let write = |body: &str| {
        fs::write(&skill, format!("---\nname: notes\ndescription: test\n---\n{body}")).unwrap();
    };
    write("first");
    let first = bots.session_package("dev").unwrap();
    assert_eq!(first.skills.len(), 1);
    assert_eq!(first.fingerprint, bots.session_package("dev").unwrap().fingerprint);
    write("second");
    let edited = bots.session_package("dev").unwrap();
    assert_eq!(first.instructions, edited.instructions);
    assert_ne!(first.fingerprint, edited.fingerprint);
    fs::write(dev.join("SOUL.md"), "New rules").unwrap();
    assert_ne!(edited.fingerprint, bots.session_package("dev").unwrap().fingerprint);
}

#[test]
fn a_session_package_for_an_unknown_bot_is_not_found() {
    let (_dir, bots) = fixture();
    assert_eq!(
        bots.session_package("ghost").unwrap_err().code(),
        "BOT_NOT_FOUND"
    );
}

#[test]
fn legacy_permission_bias_values_load_and_map_to_the_three_tiers() {
    let parse = |raw: &str| serde_json::from_str::<PermissionBias>(raw).unwrap();
    assert_eq!(parse("\"workspace-write\""), PermissionBias::SameAsChat);
    assert_eq!(parse("\"auto-worktree\""), PermissionBias::SameAsChat);
    assert_eq!(parse("\"same-as-chat\""), PermissionBias::SameAsChat);
    assert_eq!(parse("\"read-only\""), PermissionBias::Ask);
    assert_eq!(parse("\"ask\""), PermissionBias::Ask);
    assert_eq!(parse("\"accept-edits\""), PermissionBias::AcceptEdits);
    assert_eq!(parse("\"full-access\""), PermissionBias::FullAccess);
    // New saves always write the canonical tier names.
    assert_eq!(
        serde_json::to_value(PermissionBias::Ask).unwrap(),
        serde_json::json!("ask")
    );
    assert_eq!(
        serde_json::to_value(PermissionBias::AcceptEdits).unwrap(),
        serde_json::json!("accept-edits")
    );
    assert_eq!(
        serde_json::to_value(PermissionBias::FullAccess).unwrap(),
        serde_json::json!("full-access")
    );
}

#[test]
fn runtime_identity_changes_only_for_mcp_or_extra_flags() {
    let (dir, bots) = fixture();
    let before = bots.save(request("Dev")).unwrap();
    assert!(!super::runtime_identity_changed(&before, &before));

    let mut renamed = before.clone();
    renamed.meta.name = "Renamed".into();
    assert!(
        !super::runtime_identity_changed(&before, &renamed),
        "a display-name save keeps the live OpenCode process"
    );

    let mut engine = before.clone();
    engine.meta.engine_binding.model = Some("gpt-5".into());
    assert!(
        !super::runtime_identity_changed(&before, &engine),
        "changing default routing must not kill existing sessions' runtime (Item 221)"
    );
    engine.meta.engine_binding.pool_id = Some("pool_1".into());
    assert!(!super::runtime_identity_changed(&before, &engine));

    let mut mcp = before.clone();
    mcp.meta.mcp_mode = McpMode::Isolated;
    mcp.meta.mcp_server_ids = vec!["docs".into()];
    assert!(super::runtime_identity_changed(&before, &mcp));

    let mut flags = before.clone();
    flags.meta.extra_args = vec!["--fast".into()];
    assert!(super::runtime_identity_changed(&before, &flags));
    drop(dir);
}

#[test]
fn older_bots_get_the_entry_files_filled_in_without_touching_authored_files() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let bot_dir = dir.path().join("bots/dev");
    fs::write(bot_dir.join("SOUL.md"), "## Role\n\nMine.").unwrap();
    fs::remove_file(bot_dir.join("AGENTS.md")).unwrap();
    fs::remove_file(bot_dir.join("CLAUDE.md")).unwrap();

    let listed = bots.list().unwrap();
    assert_eq!(listed.len(), 1);
    let agents = fs::read_to_string(bot_dir.join("AGENTS.md")).unwrap();
    assert!(agents.contains("Dev"));
    assert_eq!(
        fs::read_to_string(bot_dir.join("CLAUDE.md")).unwrap(),
        "@AGENTS.md\n"
    );
    assert_eq!(
        fs::read_to_string(bot_dir.join("SOUL.md")).unwrap(),
        "## Role\n\nMine."
    );

    // Saving under a new name refreshes the generated entry files.
    let mut renamed = request("Dev Renamed");
    renamed.slug = Some("dev".into());
    bots.save(renamed).unwrap();
    let agents = fs::read_to_string(bot_dir.join("AGENTS.md")).unwrap();
    assert!(agents.contains("Dev Renamed"));
    assert_eq!(
        fs::read_to_string(bot_dir.join("SOUL.md")).unwrap(),
        "## Role\n\nMine."
    );
}

#[test]
fn a_manifest_the_renderer_reads_back_is_camel_case_and_keeps_its_enums() {
    let (_dir, bots) = fixture();
    let mut body = request("Dev");
    body.engine_binding = EngineBinding {
        kind: EngineKind::OpenCodeApi,
        agent_id: None,
        provider_id: Some("apip-1".into()),
        model: Some("gpt-5".into()),
        thought_level: Some("high".into()),
        pool_id: None,
        account_id: None,
    };
    body.mcp_server_ids = vec!["docs".into()];
    body.permission_bias = PermissionBias::FullAccess;
    let view = bots.save(body).unwrap();

    let wire = serde_json::to_value(&view).unwrap();

    assert_eq!(wire["engineBinding"]["kind"], serde_json::json!("opencode-api"));
    assert_eq!(wire["engineBinding"]["thoughtLevel"], serde_json::json!("high"));
    assert_eq!(wire["mcpMode"], serde_json::json!("inherit"));
    assert_eq!(wire["permissionBias"], serde_json::json!("full-access"));
    assert_eq!(wire["includeUserMd"], serde_json::json!(true));
    assert_eq!(wire["mcpServerIds"][0], serde_json::json!("docs"));
}

#[test]
fn a_bot_reports_its_own_folder_and_hides_behind_a_valid_slug() {
    let (dir, bots) = fixture();
    let view = bots.save(request("Dev")).unwrap();

    let expected = dir.path().join("bots").join("dev");
    assert_eq!(view.folder_path, expected.display().to_string());
    assert_eq!(bots.folder_of("dev").unwrap(), expected);
    assert_eq!(bots.folder_of("ghost").unwrap_err().code(), "BOT_NOT_FOUND");
    assert_eq!(bots.folder_of("../x").unwrap_err().code(), "BOT_INVALID_SLUG");
}

#[test]
fn extra_args_and_a_default_working_dir_are_part_of_the_manifest() {
    let (dir, bots) = fixture();
    let mut body = request("Dev");
    body.extra_args = vec!["--fast".into(), "--no-color".into()];
    body.default_working_dir = Some("/work/dev".into());
    let view = bots.save(body).unwrap();

    assert_eq!(view.meta.extra_args, vec!["--fast", "--no-color"]);
    assert_eq!(view.meta.default_working_dir.as_deref(), Some("/work/dev"));
    let stored: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.path().join("bots/dev/bot.json")).unwrap()).unwrap();
    assert_eq!(stored["extraArgs"][0], serde_json::json!("--fast"));
    assert_eq!(stored["defaultWorkingDir"], serde_json::json!("/work/dev"));
    let listed = bots.get("dev").unwrap();
    assert_eq!(listed.meta.extra_args.len(), 2);
}

#[test]
fn reading_memory_through_the_service_restores_an_agent_wiped_line() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");
    memory::save(&dev, "prefers small diffs", None, None, "2026-12-13").unwrap();
    fs::write(dev.join("MEMORY.md"), "<!-- One fact per line. -->\n").unwrap();

    let file = bots.read_file("dev", "MEMORY.md").unwrap();

    assert!(file.content.contains("2026-12-13 prefers small diffs"), "{}", file.content);
}

#[test]
fn an_explicit_memory_save_lets_a_user_deletion_stick() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");
    memory::save(&dev, "first fact", None, None, "2026-12-01").unwrap();

    bots.write_file("dev", "MEMORY.md", "2026-12-02 second fact\n").unwrap();
    let file = bots.read_file("dev", "MEMORY.md").unwrap();

    assert!(!file.content.contains("first fact"), "{}", file.content);
    assert!(file.content.contains("second fact"), "{}", file.content);
}

#[test]
fn private_mcp_round_trips_and_counts_in_the_bot_view() {
    let (dir, bots) = fixture();
    let saved = bots.save(request("Dev")).unwrap();
    assert_eq!(saved.private_mcp_count, 0);
    assert!(bots.read_private_mcp("dev").unwrap().is_empty());
    assert!(!dir.path().join("bots/dev/.trellis").exists());

    let stored = bots
        .save_private_mcp(
            "dev",
            crate::bots::PrivateMcpConfig {
                servers: vec![crate::bots::PrivateMcpServer {
                    name: "Local".into(),
                    command: Some("npx".into()),
                    args: vec!["local-mcp".into()],
                    url: None,
                    transport: None,
                    env: Default::default(),
                    headers: Default::default(),
                }],
            },
        )
        .unwrap();
    assert_eq!(stored.len(), 1);
    assert!(dir.path().join("bots/dev/.trellis/bot-tools.json").is_file());
    assert_eq!(bots.get("dev").unwrap().private_mcp_count, 1);
    assert_eq!(bots.read_private_mcp("dev").unwrap(), stored);
}

#[test]
fn memory_topics_and_skills_are_listed_without_leaving_the_bot_folder() {
    let (dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();
    let dev = dir.path().join("bots/dev");
    fs::create_dir_all(dev.join("memory")).unwrap();
    fs::write(dev.join("memory/decisions.md"), "we chose A").unwrap();
    fs::write(dev.join("memory/notes.txt"), "not a topic").unwrap();
    fs::create_dir_all(dev.join("skills/notes")).unwrap();
    fs::write(
        dev.join("skills/notes/SKILL.md"),
        "---\nname: Notes\ndescription: Writes release notes.\n---\nbody",
    )
    .unwrap();

    let topics = bots.memory_topics("dev").unwrap();
    assert_eq!(topics.len(), 1);
    assert_eq!(topics[0].name, "decisions");

    let skills = bots.skills("dev").unwrap();
    assert_eq!(skills.len(), 1);
    assert_eq!(skills[0].name, "notes");
    assert_eq!(skills[0].description, "Writes release notes.");

    let read = bots.read_skill("dev", "notes").unwrap();
    assert!(read.content.contains("Writes release notes."));
}

#[test]
fn a_skill_name_cannot_leave_the_bot_folder() {
    let (_dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    for name in ["../x", "a/b", "Notes", ""] {
        let error = bots.read_skill("dev", name).unwrap_err();
        assert_eq!(error.code(), "BOT_FILE_NOT_ALLOWED", "{name}");
    }
}

#[test]
fn writing_a_skill_creates_its_folder_and_reads_back() {
    let (_dir, bots) = fixture();
    bots.save(request("Dev")).unwrap();

    let written = bots
        .write_skill("dev", "release-notes", "---\nname: Notes\ndescription: Writes notes.\n---\n")
        .unwrap();
    assert_eq!(written.name, "release-notes");
    let read = bots.read_skill("dev", "release-notes").unwrap();
    assert_eq!(read.content, written.content);
    let listed = bots.skills("dev").unwrap();
    assert_eq!(listed.len(), 1);
}

#[test]
fn a_bot_is_enabled_unless_it_says_otherwise() {
    let (dir, bots) = fixture();
    let view = bots.save(request("Dev")).unwrap();
    assert!(view.meta.enabled, "a new bot is offered");
    let stored: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.path().join("bots/dev/bot.json")).unwrap()).unwrap();
    assert_eq!(stored["enabled"], serde_json::json!(true));

    let mut off = request("Dev");
    off.slug = Some("dev".into());
    off.enabled = false;
    let updated = bots.save(off).unwrap();
    assert!(!updated.meta.enabled);
    assert!(!bots.get("dev").unwrap().meta.enabled, "the choice persists");
}
