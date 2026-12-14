//! Tauri transports for the bot assets.
//!
//! The capability of record is `/bots` (`web::bots_api`); these commands run
//! the same [`crate::bots::Bots`] service against the desktop's app data dir,
//! so the React renderer needs no server round-trip. An empty `slug` on a file
//! command addresses the shared `USER.md`.

use serde::Deserialize;

use crate::bots::{
    BotFile, BotView, Bots, DeleteBotRequest, DuplicateBotRequest, InjectionPreview,
    MemoryTopic, SaveBotRequest, SkillEntry, SkillFile,
};

fn bots(data: &crate::remote::SharedLiveData) -> Bots {
    Bots::new(&data.data_dir)
}

/// Every bot, with its file state.
#[tauri::command]
pub async fn bots_list(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
) -> Result<Vec<BotView>, String> {
    bots(&data).list().map_err(|error| error.to_string())
}

/// Create a bot, or rewrite the manifest of one that exists.
#[tauri::command]
pub async fn bots_save(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: SaveBotRequest,
) -> Result<BotView, String> {
    bots(&data).save(request).map_err(|error| error.to_string())
}

/// Remove a bot and its directory.
#[tauri::command]
pub async fn bots_delete(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: DeleteBotRequest,
) -> Result<bool, String> {
    bots(&data)
        .delete(&request.slug)
        .map_err(|error| error.to_string())
}

/// Copy a bot into a new one.
#[tauri::command]
pub async fn bots_duplicate(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: DuplicateBotRequest,
) -> Result<BotView, String> {
    bots(&data)
        .duplicate(request)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotFileRequest {
    #[serde(default)]
    pub slug: String,
    pub target: String,
}

/// Read one of a bot's files (or the shared profile, with an empty slug).
#[tauri::command]
pub async fn bots_file_read(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotFileRequest,
) -> Result<BotFile, String> {
    bots(&data)
        .read_file(&request.slug, &request.target)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBotFileRequest {
    #[serde(default)]
    pub slug: String,
    pub target: String,
    pub content: String,
}

/// Write one of a bot's files (or the shared profile, with an empty slug).
#[tauri::command]
pub async fn bots_file_write(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: WriteBotFileRequest,
) -> Result<BotFile, String> {
    bots(&data)
        .write_file(&request.slug, &request.target, &request.content)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewBotRequest {
    pub slug: String,
}

/// What a session bound to this bot would carry as standing instructions.
#[tauri::command]
pub async fn bots_preview(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: PreviewBotRequest,
) -> Result<InjectionPreview, String> {
    bots(&data)
        .preview(&request.slug)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotSlugRequest {
    pub slug: String,
}

/// Open the bot's own folder in this computer's file manager.
#[tauri::command]
pub async fn bots_open_folder(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<String, String> {
    let folder = bots(&data)
        .folder_of(&request.slug)
        .map_err(|error| error.to_string())?;
    crate::bots::reveal_in_file_manager(&folder).map_err(|error| error.to_string())?;
    Ok(folder.display().to_string())
}

/// The topic files under the bot's memory folder.
#[tauri::command]
pub async fn bots_memory_topics(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<Vec<MemoryTopic>, String> {
    bots(&data)
        .memory_topics(&request.slug)
        .map_err(|error| error.to_string())
}

/// The skills the bot owns.
#[tauri::command]
pub async fn bots_skills(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<Vec<SkillEntry>, String> {
    bots(&data)
        .skills(&request.slug)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotSkillRequest {
    pub slug: String,
    pub name: String,
}

/// Read one of the bot's skill files.
#[tauri::command]
pub async fn bots_skill_read(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSkillRequest,
) -> Result<SkillFile, String> {
    bots(&data)
        .read_skill(&request.slug, &request.name)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBotSkillRequest {
    pub slug: String,
    pub name: String,
    pub content: String,
}

/// Write one of the bot's skill files, creating its folder.
#[tauri::command]
pub async fn bots_skill_write(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: WriteBotSkillRequest,
) -> Result<SkillFile, String> {
    bots(&data)
        .write_skill(&request.slug, &request.name, &request.content)
        .map_err(|error| error.to_string())
}
