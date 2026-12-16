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
    acp_manager: tauri::State<'_, std::sync::Arc<crate::acp::AcpManager>>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: SaveBotRequest,
) -> Result<BotView, String> {
    let service = bots(&data);
    let previous = request
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|slug| !slug.is_empty())
        .and_then(|slug| service.get(slug).ok());
    let saved = service.save(request).map_err(|error| error.to_string())?;
    if previous
        .as_ref()
        .is_some_and(|before| crate::bots::runtime_identity_changed(before, &saved))
    {
        acp_manager.stop_bot_runtime(&saved.meta.slug).await;
    }
    if previous
        .as_ref()
        .is_some_and(|before| before.meta.enabled && !saved.meta.enabled)
    {
        if let Some(service) = crate::automation::service::installed() {
            service.engine().cancel_bot_runs(&saved.meta.slug);
        }
    }
    crate::web::watch::publish_bots_changed(relay.as_ref(), Some(&saved.meta.slug));
    Ok(saved)
}

/// Remove a bot and its directory.
#[tauri::command]
pub async fn bots_delete(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    acp_manager: tauri::State<'_, std::sync::Arc<crate::acp::AcpManager>>,
    history: tauri::State<'_, crate::commands::HostHistoryStore>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: DeleteBotRequest,
) -> Result<bool, String> {
    let removed = bots(&data)
        .delete(&request.slug)
        .map_err(|error| error.to_string())?;
    if removed {
        acp_manager.stop_bot_runtime(&request.slug).await;
        if let Some(persistence) = history.0.as_ref() {
            match persistence.clear_bot_slug(&request.slug).await {
                Ok(changed) if !changed.is_empty() => {
                    crate::web::watch::publish_chat_history(&relay, &[]);
                }
                Ok(_) => {}
                Err(error) => {
                    log::warn!(
                        "[bots] delete could not unbind persisted sessions for {}: {error}",
                        request.slug
                    );
                }
            }
        }
        crate::web::watch::publish_bots_changed(relay.as_ref(), Some(&request.slug));
    }
    Ok(removed)
}

/// Copy a bot into a new one.
#[tauri::command]
pub async fn bots_duplicate(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: DuplicateBotRequest,
) -> Result<BotView, String> {
    let view = bots(&data)
        .duplicate(request)
        .map_err(|error| error.to_string())?;
    crate::web::watch::publish_bots_changed(relay.as_ref(), Some(&view.meta.slug));
    Ok(view)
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
    #[serde(default)]
    pub expected_revision: Option<String>,
}

/// Write one of a bot's files (or the shared profile, with an empty slug).
#[tauri::command]
pub async fn bots_file_write(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: WriteBotFileRequest,
) -> Result<BotFile, String> {
    let written = bots(&data)
        .write_file_checked(
            &request.slug,
            &request.target,
            &request.content,
            request.expected_revision.as_deref(),
        )
        .map_err(|error| error.to_string())?;
    crate::web::watch::publish_bot_file_changed(
        relay.as_ref(),
        &request.slug,
        &request.target,
    );
    Ok(written)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewBotRequest {
    pub slug: String,
    #[serde(default)]
    pub project_root: Option<String>,
}

/// What a session bound to this bot would carry as standing instructions.
#[tauri::command]
pub async fn bots_preview(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: PreviewBotRequest,
) -> Result<InjectionPreview, String> {
    bots(&data)
        .preview_with_project(&request.slug, request.project_root.as_deref())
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
