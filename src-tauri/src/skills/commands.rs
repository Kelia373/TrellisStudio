//! Tauri IPC for Agent Skills discovery.

use super::files::{list_skill_files, skill_file_entries, SkillFileEntry};
use super::{
    list_agent_skills, read_agent_skill, read_resolved_skill, AgentSkillContent, AgentSkillSummary,
};
use crate::bots::Bots;

fn bots(data: &crate::remote::SharedLiveData) -> Bots {
    Bots::new(&data.data_dir)
}

/// List installed skills. With `botSlug` the bot's manifest resolves the
/// unique effective list (bot private → mounted project → global shared by
/// `skillMode` / selected subset). Without it the legacy shared listing runs.
#[tauri::command]
pub async fn list_agent_skills_cmd(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    project_root: Option<String>,
    bot_slug: Option<String>,
) -> Result<Vec<AgentSkillSummary>, String> {
    if let Some(slug) = bot_slug.as_deref().map(str::trim).filter(|slug| !slug.is_empty()) {
        return bots(&data)
            .effective_skills(slug, project_root.as_deref())
            .map_err(|error| error.to_string());
    }
    list_agent_skills(project_root.as_deref())
}

#[tauri::command]
pub async fn read_agent_skill_cmd(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    name: String,
    project_root: Option<String>,
    bot_slug: Option<String>,
) -> Result<AgentSkillContent, String> {
    if let Some(slug) = bot_slug.as_deref().map(str::trim).filter(|slug| !slug.is_empty()) {
        let skills = bots(&data)
            .effective_skills(slug, project_root.as_deref())
            .map_err(|error| error.to_string())?;
        return read_resolved_skill(&skills, &name);
    }
    read_agent_skill(&name, project_root.as_deref())
}

#[tauri::command]
pub async fn list_skill_files_cmd(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    project_root: Option<String>,
    bot_slug: Option<String>,
) -> Result<Vec<SkillFileEntry>, String> {
    if let Some(slug) = bot_slug.as_deref().map(str::trim).filter(|slug| !slug.is_empty()) {
        let skills = bots(&data)
            .effective_skills(slug, project_root.as_deref())
            .map_err(|error| error.to_string())?;
        return Ok(skill_file_entries(&skills));
    }
    list_skill_files(project_root.as_deref())
}
