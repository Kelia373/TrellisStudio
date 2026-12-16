use super::*;
use crate::bots::SkillMode;

fn write_skill(dir: &Path, name: &str, description: &str) {
    let skill_dir = dir.join(name);
    fs::create_dir_all(&skill_dir).unwrap();
    fs::write(
        skill_dir.join("SKILL.md"),
        format!(
            "---\nname: {name}\ndescription: {description}\n---\n\nbody for {name}\n"
        ),
    )
    .unwrap();
}

#[test]
fn bot_resolution_layers_project_and_global_by_skill_mode() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path();
    let agents = root.join("agents");
    let project = root.join("project");
    let project_root = project.to_string_lossy().to_string();
    let bot = root.join("bot");

    write_skill(&agents, "shared-both", "global version");
    write_skill(&agents, "global-only", "global only");
    write_skill(&project.join(".agents/skills"), "shared-both", "project version");
    write_skill(&project.join(".agents/skills"), "project-only", "project only");
    write_skill(&bot.join("skills"), "private-only", "private description");
    write_skill(&bot.join("skills"), "shared-both", "bot version");

    let inherited = resolve_bot_skills_with_roots(
        &bot,
        SkillMode::Inherit,
        &[],
        &agents,
        None,
        Some(&project_root),
    )
    .unwrap();
    let by_name: HashMap<_, _> = inherited
        .iter()
        .map(|skill| (skill.name.as_str(), skill))
        .collect();
    assert_eq!(by_name.len(), 4);
    assert_eq!(by_name["shared-both"].description, "bot version");
    assert_eq!(by_name["shared-both"].scope, "bot");
    assert_eq!(by_name["project-only"].scope, "project");
    assert_eq!(by_name["global-only"].scope, "global");

    let isolated = resolve_bot_skills_with_roots(
        &bot,
        SkillMode::Isolated,
        &["global-only".to_string()],
        &agents,
        None,
        Some(&project_root),
    )
    .unwrap();
    let names: Vec<_> = isolated.iter().map(|skill| skill.name.as_str()).collect();
    assert_eq!(names, vec!["global-only", "private-only", "shared-both"]);

    let content = read_resolved_skill(&isolated, "private-only").unwrap();
    assert_eq!(content.scope, "bot");
    assert!(content.body.contains("body for private-only"));
}
