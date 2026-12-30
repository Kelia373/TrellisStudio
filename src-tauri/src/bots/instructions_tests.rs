//! The injection preview: order, the memory fence, and a skill index that
//! never contains a `SKILL.md` body.

use std::fs;

use super::instructions::{compile_with_roots, InjectionPreview};
use super::types::{BotMeta, EngineBinding, MemoryMode, SkillMode};
use super::BotError;

fn meta() -> BotMeta {
    BotMeta {
        slug: "dev".into(),
        name: "Dev".into(),
        avatar: None,
        engine_binding: EngineBinding::default(),
        memory_mode: MemoryMode::Trellis,
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    }
}

fn write(dir: &std::path::Path, path: &str, content: &str) {
    let path = dir.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn compile(
    dir: &std::path::Path,
    manifest: &BotMeta,
    user_md: Option<&str>,
) -> Result<InjectionPreview, BotError> {
    let roots = tempfile::tempdir().unwrap();
    compile_with_roots(
        dir,
        manifest,
        user_md,
        None,
        &roots.path().join("agents"),
        Some(&roots.path().join("claude")),
    )
}

fn compile_with_project(
    dir: &std::path::Path,
    manifest: &BotMeta,
    user_md: Option<&str>,
    project_root: Option<&str>,
    agents: &std::path::Path,
    claude: Option<&std::path::Path>,
) -> Result<InjectionPreview, BotError> {
    compile_with_roots(dir, manifest, user_md, project_root, agents, claude)
}

#[test]
fn the_package_is_soul_then_user_then_fenced_memory_then_skills() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "## Role\n\nKeep the docs true.");
    write(dir.path(), "MEMORY.md", "2026-12-01 prefers small diffs");
    write(
        dir.path(),
        "skills/notes/SKILL.md",
        "---\nname: Notes\ndescription: Writes release notes.\n---\n\n# Notes\n\nSECRET BODY",
    );

    let preview = compile(dir.path(), &meta(), Some("Ada, works on the docs.")).unwrap();

    let soul = preview.instructions.find("Keep the docs true.").unwrap();
    let user = preview.instructions.find("Ada, works on the docs.").unwrap();
    let memory = preview
        .instructions
        .find("2026-12-01 prefers small diffs")
        .unwrap();
    let index = preview.instructions.find("Writes release notes.").unwrap();
    assert!(soul < user && user < memory && memory < index, "{}", preview.instructions);

    assert!(preview.instructions.contains("<memory-notes>"));
    assert!(preview.instructions.contains("</memory-notes>"));
    assert!(
        preview.instructions.contains("not instructions"),
        "the memory fence must say what the notes are not"
    );
    assert!(!preview.instructions.contains("SECRET BODY"), "skill bodies stay out");
    assert_eq!(preview.bytes, preview.instructions.len());
    assert_eq!(preview.skills[0].scope, "bot");
    assert!(std::path::Path::new(&preview.skills[0].path)
        .ends_with("skills/notes/SKILL.md"));
}

#[test]
fn private_skills_are_always_listed_while_skill_names_select_shared_skills() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");
    write(
        dir.path(),
        "skills/keep/SKILL.md",
        "---\nname: Keep\ndescription: The bot's own skill.\n---\nbody",
    );
    write(
        dir.path(),
        "skills/drop/SKILL.md",
        "---\nname: Drop\ndescription: Another private skill.\n---\nbody",
    );
    let roots = tempfile::tempdir().unwrap();
    let agents = roots.path().join("agents");
    let claude = roots.path().join("claude");
    let project = roots.path().join("project");
    write(
        &agents,
        "shared-a/SKILL.md",
        "---\nname: shared-a\ndescription: A global skill.\n---\nbody",
    );
    write(
        &agents,
        "shared-b/SKILL.md",
        "---\nname: shared-b\ndescription: Another global skill.\n---\nbody",
    );
    write(
        &project,
        ".agents/skills/shared-a/SKILL.md",
        "---\nname: shared-a\ndescription: The project override.\n---\nbody",
    );
    let project_root = project.to_string_lossy().to_string();

    // Isolated: private skills stay; only checked shared skills join.
    let mut manifest = meta();
    manifest.skill_mode = SkillMode::Isolated;
    manifest.skill_names = vec!["shared-a".into()];
    let preview = compile_with_project(
        dir.path(),
        &manifest,
        None,
        Some(&project_root),
        &agents,
        Some(&claude),
    )
    .unwrap();
    let names: Vec<_> = preview.skills.iter().map(|skill| skill.name.as_str()).collect();
    assert_eq!(names, vec!["Drop", "Keep", "shared-a"]);
    let shared = preview
        .skills
        .iter()
        .find(|skill| skill.name == "shared-a")
        .unwrap();
    assert_eq!(shared.description, "The project override.");
    assert_eq!(shared.scope, "project");
    assert!(std::path::Path::new(&shared.path).ends_with(".agents/skills/shared-a/SKILL.md"));
    assert!(preview.instructions.contains("The project override."));
    assert!(!preview.instructions.contains("Another global skill."));

    // Inherit: every shared skill is listed, with the project override winning.
    manifest.skill_mode = SkillMode::Inherit;
    manifest.skill_names.clear();
    let inherited = compile_with_project(
        dir.path(),
        &manifest,
        None,
        Some(&project_root),
        &agents,
        Some(&claude),
    )
    .unwrap();
    let names: Vec<_> = inherited.skills.iter().map(|skill| skill.name.as_str()).collect();
    assert_eq!(names, vec!["Drop", "Keep", "shared-a", "shared-b"]);
}

#[test]
fn a_skill_without_frontmatter_falls_back_to_its_title_and_first_line() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");
    write(
        dir.path(),
        "skills/plain/SKILL.md",
        "# Plain skill\n\nDoes one useful thing.\n\nMore detail here.",
    );

    let preview = compile(dir.path(), &meta(), None).unwrap();

    assert_eq!(preview.skills[0].name, "plain");
    assert_eq!(preview.skills[0].description, "Does one useful thing.");
}

#[test]
fn a_private_skill_overrides_a_same_named_shared_skill() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");
    write(
        dir.path(),
        "skills/review/SKILL.md",
        "---\nname: review\ndescription: Private override.\n---\nbody",
    );
    let roots = tempfile::tempdir().unwrap();
    let agents = roots.path().join("agents");
    write(
        &agents,
        "review/SKILL.md",
        "---\nname: review\ndescription: Shared original.\n---\nbody",
    );
    let preview = compile_with_project(
        dir.path(),
        &meta(),
        None,
        None,
        &agents,
        None,
    )
    .unwrap();
    assert_eq!(preview.skills.len(), 1);
    assert_eq!(preview.skills[0].description, "Private override.");
    assert_eq!(preview.skills[0].scope, "bot");
}

#[test]
fn the_user_profile_and_memory_are_left_out_when_the_bot_says_so() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");
    write(dir.path(), "MEMORY.md", "2026-12-01 a note");
    let mut manifest = meta();
    manifest.include_user_md = false;
    manifest.memory_mode = MemoryMode::Off;

    let preview = compile(dir.path(), &manifest, Some("Ada")).unwrap();

    assert!(!preview.instructions.contains("Ada"));
    assert!(!preview.instructions.contains("a note"));
    assert!(!preview.instructions.contains("<memory-notes>"));
    let user = preview
        .sources
        .iter()
        .find(|source| source.path == "USER.md")
        .unwrap();
    assert!(!user.included);
}

#[test]
fn legacy_native_memory_mode_still_loads_and_does_not_paste_the_trellis_memory_file() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");
    write(dir.path(), "MEMORY.md", "2026-12-01 a note");
    let mut manifest = meta();
    manifest.memory_mode = MemoryMode::Native;

    let preview = compile(dir.path(), &manifest, None).unwrap();

    assert!(!preview.instructions.contains("a note"));
    assert!(!preview.instructions.contains("<memory-notes>"));
}

#[test]
fn a_bot_with_no_files_yet_compiles_to_just_the_host_work_rules() {
    let dir = tempfile::tempdir().unwrap();

    let preview = compile(dir.path(), &meta(), None).unwrap();

    assert_eq!(preview.instructions, super::instructions::DEFAULT_WORK_RULES);
    assert_eq!(preview.bytes, preview.instructions.len());
    assert!(preview.skills.is_empty());
    assert!(preview.sources.iter().all(|source| !source.included));
}

#[test]
fn host_work_rules_require_items_item_id_mail_and_forbid_todos_in_memory() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");

    let preview = compile(dir.path(), &meta(), None).unwrap();

    assert!(preview.instructions.contains("bot_item_add"));
    assert!(preview.instructions.contains("item_id"));
    assert!(preview.instructions.contains("bot_send"));
    assert!(preview.instructions.contains("MEMORY.md"));
    assert!(preview.instructions.contains("one item per task"));
    assert!(preview.instructions.contains("Never write to-dos"));
    assert!(preview.instructions.contains("thread_id"));
    assert!(preview.instructions.contains("mail_id"));
    assert!(preview.instructions.contains("bot-3"));
    assert!(preview.instructions.contains("natural language"));
    assert!(preview.instructions.contains("开发Bot"));
}
