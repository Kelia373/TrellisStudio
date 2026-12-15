//! The injection preview: order, the memory fence, and a skill index that
//! never contains a `SKILL.md` body.

use std::fs;

use super::instructions::compile;
use super::types::{BotMeta, EngineBinding, MemoryMode};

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
        default_working_dir: None,
    }
}

fn write(dir: &std::path::Path, path: &str, content: &str) {
    let path = dir.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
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
}

#[test]
fn a_skill_index_names_only_what_the_manifest_selects() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), "SOUL.md", "work");
    write(
        dir.path(),
        "skills/keep/SKILL.md",
        "---\nname: Keep\ndescription: The one kept.\n---\nbody",
    );
    write(
        dir.path(),
        "skills/drop/SKILL.md",
        "---\nname: Drop\ndescription: The one dropped.\n---\nbody",
    );
    let mut manifest = meta();
    manifest.skill_names = vec!["keep".into()];

    let preview = compile(dir.path(), &manifest, None).unwrap();

    assert_eq!(preview.skills.len(), 1);
    assert_eq!(preview.skills[0].name, "Keep");
    assert!(preview.instructions.contains("The one kept."));
    assert!(!preview.instructions.contains("The one dropped."));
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
fn native_memory_mode_does_not_paste_the_trellis_memory_file() {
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
fn a_bot_with_no_files_yet_compiles_to_an_empty_package() {
    let dir = tempfile::tempdir().unwrap();

    let preview = compile(dir.path(), &meta(), None).unwrap();

    assert_eq!(preview.instructions, "");
    assert_eq!(preview.bytes, 0);
    assert!(preview.skills.is_empty());
    assert!(preview.sources.iter().all(|source| !source.included));
}
