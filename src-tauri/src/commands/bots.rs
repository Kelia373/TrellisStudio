//! Tauri transports for the bot assets.
//!
//! The capability of record is `/bots` (`web::bots_api`); these commands run
//! the same [`crate::bots::Bots`] service against the desktop's app data dir,
//! so the React renderer needs no server round-trip. An empty `slug` on a file
//! command addresses the shared `USER.md`.

use serde::Deserialize;

use crate::bots::connectors::composio::{
    self, ComposioOAuthLink, ComposioStatus, SaveComposioKeyRequest, StartComposioOAuthRequest,
};
use crate::bots::templates::BotTemplate;
use crate::bots::{
    BotConnectorsConfig, BotFile, BotMemoryChangelogEntry, BotMemoryDeleted, BotMemoryEntry,
    BotMemoryFile, BotView, Bots, ConnectorStatus, DeleteBotRequest, DuplicateBotRequest,
    InjectionPreview, MemoryTopic, PrivateMcpConfig, PrivateMcpServer, SaveBotRequest, SkillEntry,
    SkillFile,
};
use crate::secrets::SecretService;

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

/// The built-in single-bot templates, grouped by category.
#[tauri::command]
pub async fn bots_templates() -> Result<Vec<BotTemplate>, String> {
    Ok(crate::bots::templates::all())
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
    if previous.is_none() {
        // A freshly created bot keeps its ACP agents for the 2-hour keep-alive
        // even before it becomes the most recently active primary bot.
        acp_manager.mark_new_bot_keep_alive(&saved.meta.slug);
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
    let service = bots(&data);
    let bot_dir = service
        .bot_dir(&request.slug)
        .map_err(|error| error.to_string())?;
    // Stop every live agent (and release its process tree / cwd handle) before
    // removing the bot folder; otherwise Windows fails with os error 32.
    acp_manager
        .stop_all_bot_agents(&request.slug, &bot_dir)
        .await;
    let removed = service
        .delete(&request.slug)
        .map_err(|error| error.to_string())?;
    if removed {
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

/// `POST /bots/clear-home` request body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearBotHomeRequest {
    pub slug: String,
    #[serde(default)]
    pub txn_id: Option<String>,
}

/// Restart a bot's main chat: demote its persisted home chat immediately as
/// one host transaction (same service as `POST /bots/clear-home`).
#[tauri::command]
pub async fn bots_clear_home(
    history: tauri::State<'_, crate::commands::HostHistoryStore>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: ClearBotHomeRequest,
) -> Result<Vec<String>, String> {
    let Some(persistence) = history.0.as_ref() else {
        return Ok(Vec::new());
    };
    let changed = persistence
        .clear_bot_home(&request.slug, request.txn_id.as_deref())
        .await
        .map_err(|error| format!("BOT_HOME_CLEAR_FAILED: {error}"))?;
    if !changed.is_empty() {
        crate::web::watch::publish_chat_history(relay.as_ref(), &[]);
    }
    Ok(changed)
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
    let service = bots(&data);
    let slug = request.slug;
    let project_root = request.project_root;
    tokio::task::spawn_blocking(move || {
        service.preview_with_project(&slug, project_root.as_deref())
    })
    .await
    .map_err(|error| format!("bot preview task failed: {error}"))?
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

/// Structured dated facts parsed from the bot's `MEMORY.md`.
#[tauri::command]
pub async fn bots_memory_entries(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<Vec<BotMemoryEntry>, String> {
    bots(&data)
        .memory_entries(&request.slug)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddBotMemoryEntryRequest {
    pub slug: String,
    pub content: String,
}

/// Add one structured fact through the unified memory writer.
#[tauri::command]
pub async fn bots_memory_entry_add(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: AddBotMemoryEntryRequest,
) -> Result<BotMemoryEntry, String> {
    let entry = bots(&data)
        .add_memory_entry(&request.slug, &request.content)
        .map_err(|error| error.to_string())?;
    crate::web::watch::publish_bot_file_changed(relay.as_ref(), &request.slug, "MEMORY.md");
    Ok(entry)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotMemoryEntryRequest {
    pub slug: String,
    pub id: String,
    pub content: String,
}

/// Edit one structured fact by id through the unified memory writer.
#[tauri::command]
pub async fn bots_memory_entry_update(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: UpdateBotMemoryEntryRequest,
) -> Result<BotMemoryEntry, String> {
    let entry = bots(&data)
        .update_memory_entry(&request.slug, &request.id, &request.content)
        .map_err(|error| error.to_string())?;
    crate::web::watch::publish_bot_file_changed(relay.as_ref(), &request.slug, "MEMORY.md");
    Ok(entry)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBotMemoryEntryRequest {
    pub slug: String,
    pub id: String,
}

/// Delete one structured fact by id through the unified memory writer.
#[tauri::command]
pub async fn bots_memory_entry_delete(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: DeleteBotMemoryEntryRequest,
) -> Result<BotMemoryDeleted, String> {
    let deleted = bots(&data)
        .delete_memory_entry(&request.slug, &request.id)
        .map_err(|error| error.to_string())?;
    if deleted {
        crate::web::watch::publish_bot_file_changed(relay.as_ref(), &request.slug, "MEMORY.md");
    }
    Ok(BotMemoryDeleted { deleted })
}

/// The bot's memory change log, newest first.
#[tauri::command]
pub async fn bots_memory_changelog(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<Vec<BotMemoryChangelogEntry>, String> {
    bots(&data)
        .memory_changelog(&request.slug)
        .map_err(|error| error.to_string())
}

/// Open the bot's `MEMORY.md` in the system default application and return
/// its local absolute path.
#[tauri::command]
pub async fn bots_memory_open_file(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<BotMemoryFile, String> {
    let path = bots(&data)
        .memory_file_path(&request.slug)
        .map_err(|error| error.to_string())?;
    if let Err(error) = crate::bots::reveal_in_file_manager(&path) {
        log::warn!(
            "[bots] could not open MEMORY.md for {} in the default app ({}); returning its path",
            request.slug,
            error.code()
        );
    }
    Ok(BotMemoryFile {
        path: path.display().to_string(),
    })
}

/// The bot's own private MCP servers from `.trellis/bot-tools.json`.
#[tauri::command]
pub async fn bots_private_mcp_read(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<PrivateMcpConfig, String> {
    bots(&data)
        .read_private_mcp(&request.slug)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveBotPrivateMcpRequest {
    pub slug: String,
    #[serde(default)]
    pub servers: Vec<PrivateMcpServer>,
}

/// Save the bot's private MCP servers; stops its live OpenCode runtime so the
/// next chat reads the new list.
#[tauri::command]
pub async fn bots_private_mcp_save(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    acp_manager: tauri::State<'_, std::sync::Arc<crate::acp::AcpManager>>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: SaveBotPrivateMcpRequest,
) -> Result<PrivateMcpConfig, String> {
    let config = PrivateMcpConfig {
        servers: request.servers,
    };
    let saved = bots(&data)
        .save_private_mcp(&request.slug, config)
        .map_err(|error| error.to_string())?;
    acp_manager.stop_bot_runtime(&request.slug).await;
    crate::web::watch::publish_bots_changed(relay.as_ref(), Some(&request.slug));
    Ok(saved)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorsStatusRequest {
    #[serde(default)]
    pub refresh: bool,
}

/// The host's connector statuses (GitHub, Google / Gmail and coming-soon
/// placeholders). The probe runs on the blocking pool; `refresh` bypasses the
/// short status cache.
#[tauri::command]
pub async fn bots_connectors_status(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: ConnectorsStatusRequest,
) -> Result<Vec<ConnectorStatus>, String> {
    let app_data = data.data_dir.clone();
    tokio::task::spawn_blocking(move || {
        crate::bots::connectors::probe_statuses(Some(app_data.as_path()), request.refresh)
    })
    .await
    .map_err(|error| format!("connectors probe task failed: {error}"))
}

/// The bot's own connector bindings from `.trellis/connectors.json`.
#[tauri::command]
pub async fn bots_connectors_read(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: BotSlugRequest,
) -> Result<BotConnectorsConfig, String> {
    bots(&data)
        .read_connectors(&request.slug)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveBotConnectorsRequest {
    pub slug: String,
    pub config: BotConnectorsConfig,
}

/// Save the bot's connector bindings; stops any live bot runtime so the next
/// chat compiles the new connector instruction block.
#[tauri::command]
pub async fn bots_connectors_save(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    acp_manager: tauri::State<'_, std::sync::Arc<crate::acp::AcpManager>>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: SaveBotConnectorsRequest,
) -> Result<BotConnectorsConfig, String> {
    let saved = bots(&data)
        .save_connectors(&request.slug, request.config)
        .map_err(|error| error.to_string())?;
    acp_manager.stop_bot_runtime(&request.slug).await;
    crate::web::watch::publish_bots_changed(relay.as_ref(), Some(&request.slug));
    Ok(saved)
}

/// Key custody state plus the current Composio connected accounts. Never
/// returns the API key; a missing key reports `configured: false`.
#[tauri::command]
pub async fn bots_composio_status() -> Result<ComposioStatus, String> {
    let service = SecretService::global();
    let base = composio::api_base();
    composio::status(&service, &base)
        .await
        .map_err(|error| error.to_string())
}

/// Validate a Composio API key against Composio, then store it in the
/// encrypted vault. A key that fails validation is never stored.
#[tauri::command]
pub async fn bots_composio_key_save(
    request: SaveComposioKeyRequest,
) -> Result<ComposioStatus, String> {
    let service = SecretService::global();
    let base = composio::api_base();
    composio::save_key(&service, &base, &request.api_key)
        .await
        .map_err(|error| error.to_string())
}

/// Clear the stored Composio API key from the encrypted vault.
#[tauri::command]
pub async fn bots_composio_key_delete() -> Result<ComposioStatus, String> {
    let service = SecretService::global();
    composio::delete_key(&service).map_err(|error| error.to_string())
}

/// Ask Composio for the browser OAuth redirect link of one app; the frontend
/// opens it in the system browser to complete authorization.
#[tauri::command]
pub async fn bots_composio_oauth_start(
    request: StartComposioOAuthRequest,
) -> Result<ComposioOAuthLink, String> {
    let service = SecretService::global();
    let base = composio::api_base();
    composio::start_oauth(&service, &base, &request)
        .await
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
