//! `/bots` — the engine-agnostic bot assets under the app data dir.
//!
//! Reads answer with a bot, one of its four authored files, or the compiled
//! injection preview. Writes are host-state writes and sit behind the same
//! `check_local_only` guard as `/secrets/*` and `/api-providers`: a remote
//! client cannot author the instructions a local agent will run.
//!
//! The bot root is the directory that holds `store.json` (the desktop's app
//! data dir, or the standalone server's data dir), so both transports see the
//! same bots.

use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Path as RoutePath, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

use crate::bots::connectors::composio::{
    self, ComposioOAuthLink, ComposioError, ComposioStatus, SaveComposioKeyRequest,
    StartComposioOAuthRequest,
};
use crate::secrets::SecretService;
use crate::bots::templates::BotTemplate;
use crate::bots::{
    BotConnectorsConfig, BotError, BotFile, BotMemoryChangelogEntry, BotMemoryDeleted,
    BotMemoryEntry, BotMemoryFile, BotView, Bots, ConnectorStatus, DeleteBotRequest,
    DuplicateBotRequest, InjectionPreview, PrivateMcpConfig, SaveBotRequest,
};
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

/// `?target=SOUL.md`
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct BotFileQuery {
    #[serde(default)]
    pub target: Option<String>,
}

/// The file write body; `slug` comes from the path.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WriteBotFileRequest {
    pub target: String,
    pub content: String,
    /// The `revision` the caller read; a mismatch answers 409 BOT_FILE_CONFLICT.
    #[serde(default)]
    pub expected_revision: Option<String>,
}

/// `POST /bots/clear-home` body: demote the bot's persisted home chat.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClearBotHomeRequest {
    pub slug: String,
    /// Launch transaction id whose registered home must be kept (late reset).
    #[serde(default)]
    pub txn_id: Option<String>,
}

/// The preview body.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct PreviewBotRequest {
    #[serde(default)]
    pub slug: Option<String>,
}

fn refused<T>((detail, code): (String, &'static str)) -> Json<IpcBody<T>> {
    tracing::warn!(code, "bot request refused");
    Json(IpcBody::err(detail, code))
}

/// The bot service for this host, or the missing-store code.
pub(crate) fn bots(state: &AppState) -> Result<Bots, (String, &'static str)> {
    let Some(store) = state.store.as_deref() else {
        return Err((
            "This host has no data directory for bots".to_string(),
            "BOT_STORE_UNAVAILABLE",
        ));
    };
    let Some(app_data) = store.path().parent() else {
        return Err((
            "This host's store has no directory".to_string(),
            "BOT_STORE_UNAVAILABLE",
        ));
    };
    Ok(Bots::new(app_data))
}

/// The host's bots root (`<app_data>/bots`), or `None` when it has no data
/// dir. The file browser boundary reads it to admit a bot's own folder.
pub(crate) fn bot_root(state: &AppState) -> Option<std::path::PathBuf> {
    let store = state.store.as_deref()?;
    let app_data = store.path().parent()?;
    Some(Bots::new(app_data).root().to_path_buf())
}

fn with_bots<T>(
    state: &AppState,
    work: impl FnOnce(&Bots) -> Result<T, BotError>,
) -> Result<T, (String, &'static str)> {
    let bots = bots(state)?;
    work(&bots).map_err(|error| (error.detail(), error.code()))
}



/// `GET /bots` → every bot, with its file state.
pub async fn list(State(state): State<AppState>) -> Json<IpcBody<Vec<BotView>>> {
    match with_bots(&state, Bots::list) {
        Ok(bots) => Json(IpcBody::ok(bots)),
        Err(error) => refused(error),
    }
}

/// `GET /bots/templates` - the built-in single-bot template catalog.
pub async fn templates() -> Json<IpcBody<Vec<BotTemplate>>> {
    Json(IpcBody::ok(crate::bots::templates::all()))
}

/// `POST /bots` — body `SaveBotRequest` → the saved bot.
pub async fn save(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<BotView>> {
    if let Some(forbidden) = check_local_only::<BotView>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots",
    ) {
        return Json(forbidden);
    }
    let request: SaveBotRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "bot save rejected a malformed body");
            return Json(IpcBody::err("Malformed bot request", "BOT_INVALID_INPUT"));
        }
    };
    let previous = request
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|slug| !slug.is_empty())
        .and_then(|slug| with_bots(&state, |bots| bots.get(slug)).ok());
    match with_bots(&state, |bots| bots.save(request)) {
        Ok(view) => {
            if previous
                .as_ref()
                .is_some_and(|before| crate::bots::runtime_identity_changed(before, &view))
            {
                state.acp.stop_bot_runtime(&view.meta.slug).await;
            }
            if previous.is_none() {
                state.acp.mark_new_bot_keep_alive(&view.meta.slug);
            }
            if previous
                .as_ref()
                .is_some_and(|before| before.meta.enabled && !view.meta.enabled)
            {
                if let Some(service) = crate::automation::service::installed() {
                    service.engine().cancel_bot_runs(&view.meta.slug);
                }
            }
            crate::web::watch::publish_bots_changed(state.relay.as_ref(), Some(&view.meta.slug));
            Json(IpcBody::ok(view))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/delete` — body `{ "slug": "..." }` → whether it existed.
pub async fn delete(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<bool>> {
    if let Some(forbidden) = check_local_only::<bool>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/delete",
    ) {
        return Json(forbidden);
    }
    let request: DeleteBotRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed bot request", "BOT_INVALID_INPUT")),
    };
    let bot_dir = match with_bots(&state, |bots| bots.bot_dir(&request.slug)) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    // Release every live agent's cwd handle before removing the folder, so a
    // Windows delete does not race the stopped process tree (os error 32).
    state
        .acp
        .stop_all_bot_agents(&request.slug, &bot_dir)
        .await;
    match with_bots(&state, |bots| bots.delete(&request.slug)) {
        Ok(removed) => {
            if removed {
                if let Some(persistence) = state.acp.persistence() {
                    match persistence.clear_bot_slug(&request.slug).await {
                        Ok(changed) if !changed.is_empty() => {
                            crate::web::watch::publish_chat_history(&state.relay, &[]);
                        }
                        Ok(_) => {}
                        Err(error) => {
                            tracing::warn!(
                                error = %error,
                                slug = %request.slug,
                                "bot delete could not unbind persisted sessions"
                            );
                        }
                    }
                }
                crate::web::watch::publish_bots_changed(state.relay.as_ref(), Some(&request.slug));
            }
            Json(IpcBody::ok(removed))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/clear-home` — body `{ "slug": "...", "txnId": "..." }`.
/// Demotes the bot's persisted home chat immediately (restart main chat) as
/// one host transaction; returns the demoted session ids.
pub async fn clear_home(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<Vec<String>>> {
    if let Some(forbidden) = check_local_only::<Vec<String>>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/clear-home",
    ) {
        return Json(forbidden);
    }
    let request: ClearBotHomeRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed bot request", "BOT_INVALID_INPUT")),
    };
    let Some(persistence) = state.acp.persistence() else {
        return Json(IpcBody::ok(Vec::new()));
    };
    match persistence
        .clear_bot_home(&request.slug, request.txn_id.as_deref())
        .await
    {
        Ok(changed) => {
            if !changed.is_empty() {
                crate::web::watch::publish_chat_history(&state.relay, &[]);
            }
            Json(IpcBody::ok(changed))
        }
        Err(error) => {
            tracing::warn!(
                error = %error,
                slug = %request.slug,
                "bot home clear failed"
            );
            Json(IpcBody::err(
                format!("Could not reset the bot's main chat: {error}"),
                "BOT_HOME_CLEAR_FAILED",
            ))
        }
    }
}

/// `POST /bots/duplicate` — body `{ "slug": "...", "name": "..." }`.
pub async fn duplicate(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<BotView>> {
    if let Some(forbidden) = check_local_only::<BotView>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/duplicate",
    ) {
        return Json(forbidden);
    }
    let request: DuplicateBotRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed bot request", "BOT_INVALID_INPUT")),
    };
    match with_bots(&state, |bots| bots.duplicate(request)) {
        Ok(view) => {
            crate::web::watch::publish_bots_changed(state.relay.as_ref(), Some(&view.meta.slug));
            Json(IpcBody::ok(view))
        }
        Err(error) => refused(error),
    }
}

/// `GET /bots/:slug/file?target=SOUL.md` → the file's text.
pub async fn read_file(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
    Query(query): Query<BotFileQuery>,
) -> Json<IpcBody<BotFile>> {
    let target = query.target.unwrap_or_else(|| "SOUL.md".to_string());
    match with_bots(&state, |bots| bots.read_file(&slug, &target)) {
        Ok(file) => Json(IpcBody::ok(file)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/:slug/file` — body `{ "target", "content" }` → what was written.
pub async fn write_file(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Response {
    if let Some(forbidden) = check_local_only::<BotFile>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/file",
    ) {
        return (StatusCode::OK, Json(forbidden)).into_response();
    }
    let request: WriteBotFileRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return (
                StatusCode::OK,
                Json(IpcBody::<BotFile>::err(
                    "Malformed bot request",
                    "BOT_INVALID_INPUT",
                )),
            )
                .into_response()
        }
    };
    match with_bots(&state, |bots| {
        bots.write_file_checked(
            &slug,
            &request.target,
            &request.content,
            request.expected_revision.as_deref(),
        )
    }) {
        Ok(file) => {
            crate::web::watch::publish_bot_file_changed(
                state.relay.as_ref(),
                &slug,
                &request.target,
            );
            (StatusCode::OK, Json(IpcBody::ok(file))).into_response()
        }
        Err((detail, "BOT_FILE_CONFLICT")) => (
            StatusCode::CONFLICT,
            Json(IpcBody::<BotFile>::err(detail, "BOT_FILE_CONFLICT")),
        )
            .into_response(),
        Err(error) => (StatusCode::OK, refused::<BotFile>(error)).into_response(),
    }
}

/// `GET /bots/profile` → the shared `USER.md`.
pub async fn read_profile(State(state): State<AppState>) -> Json<IpcBody<BotFile>> {
    match with_bots(&state, Bots::read_user_md) {
        Ok(file) => Json(IpcBody::ok(file)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/profile` — body `{ "content": "...", "expectedRevision"?: "..." }`
/// → the written profile.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WriteProfileRequest {
    pub content: String,
    /// The `revision` the caller read; a mismatch answers 409 BOT_FILE_CONFLICT.
    #[serde(default)]
    pub expected_revision: Option<String>,
}

pub async fn write_profile(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Response {
    if let Some(forbidden) = check_local_only::<BotFile>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/profile",
    ) {
        return (StatusCode::OK, Json(forbidden)).into_response();
    }
    let request: WriteProfileRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return (
                StatusCode::OK,
                Json(IpcBody::<BotFile>::err(
                    "Malformed bot request",
                    "BOT_INVALID_INPUT",
                )),
            )
                .into_response()
        }
    };
    match with_bots(&state, |bots| {
        bots.write_user_md_checked(&request.content, request.expected_revision.as_deref())
    }) {
        Ok(file) => {
            crate::web::watch::publish_bot_file_changed(state.relay.as_ref(), "", "USER.md");
            (StatusCode::OK, Json(IpcBody::ok(file))).into_response()
        }
        Err((detail, "BOT_FILE_CONFLICT")) => (
            StatusCode::CONFLICT,
            Json(IpcBody::<BotFile>::err(detail, "BOT_FILE_CONFLICT")),
        )
            .into_response(),
        Err(error) => (StatusCode::OK, refused::<BotFile>(error)).into_response(),
    }
}

/// `GET /bots/:slug/preview?projectRoot=` — the compiled standing instructions.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewBotQuery {
    #[serde(default)]
    pub project_root: Option<String>,
}

pub async fn preview(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
    Query(query): Query<PreviewBotQuery>,
) -> Json<IpcBody<InjectionPreview>> {
    let bots = match bots(&state) {
        Ok(bots) => bots,
        Err(error) => return refused(error),
    };
    let project_root = query.project_root;
    // The compiled preview probes gh/gog connector statuses; keep that
    // blocking work off the async runtime task.
    match tokio::task::spawn_blocking(move || {
        bots.preview_with_project(&slug, project_root.as_deref())
    })
    .await
    {
        Ok(Ok(preview)) => Json(IpcBody::ok(preview)),
        Ok(Err(error)) => refused((error.detail(), error.code())),
        Err(error) => {
            tracing::warn!(error = %error, "bot preview task failed");
            Json(IpcBody::err("Bot preview failed", "BOT_PREVIEW_FAILED"))
        }
    }
}

/// `POST /bots/{slug}/open-folder` — open the bot's own folder in this
/// computer's file manager. A local-only action: a remote client cannot make
/// the host pop a window.
pub async fn open_folder(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<String>> {
    if let Some(forbidden) = check_local_only::<String>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/open-folder",
    ) {
        return Json(forbidden);
    }
    let folder = match with_bots(&state, |bots| bots.folder_of(&slug)) {
        Ok(folder) => folder,
        Err(error) => return refused(error),
    };
    if let Err(error) = crate::bots::reveal_in_file_manager(&folder) {
        return refused((error.detail(), error.code()));
    }
    Json(IpcBody::ok(folder.display().to_string()))
}

/// `GET /bots/{slug}/memory` → the `memory/<topic>.md` files.
pub async fn memory_topics(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<Vec<crate::bots::MemoryTopic>>> {
    match with_bots(&state, |bots| bots.memory_topics(&slug)) {
        Ok(topics) => Json(IpcBody::ok(topics)),
        Err(error) => refused(error),
    }
}

/// Body for adding one structured memory fact.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddBotMemoryEntryRequest {
    pub content: String,
}

/// `GET /bots/{slug}/memory/entries` - structured `MEMORY.md` facts.
pub async fn memory_entries(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<Vec<BotMemoryEntry>>> {
    match with_bots(&state, |bots| bots.memory_entries(&slug)) {
        Ok(entries) => Json(IpcBody::ok(entries)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/memory/entries` - body `{ "content": "..." }`.
pub async fn add_memory_entry(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotMemoryEntry>> {
    if let Some(forbidden) = check_local_only::<BotMemoryEntry>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/memory/entries",
    ) {
        return Json(forbidden);
    }
    let request: AddBotMemoryEntryRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed memory request", "BOT_INVALID_INPUT")),
    };
    match with_bots(&state, |bots| bots.add_memory_entry(&slug, &request.content)) {
        Ok(entry) => {
            crate::web::watch::publish_bot_file_changed(state.relay.as_ref(), &slug, "MEMORY.md");
            Json(IpcBody::ok(entry))
        }
        Err(error) => refused(error),
    }
}

/// Body for editing one structured memory fact.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotMemoryEntryRequest {
    pub id: String,
    pub content: String,
}

/// `POST /bots/{slug}/memory/entries/update` - body `{ "id", "content" }`.
pub async fn update_memory_entry(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotMemoryEntry>> {
    if let Some(forbidden) = check_local_only::<BotMemoryEntry>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/memory/entries/update",
    ) {
        return Json(forbidden);
    }
    let request: UpdateBotMemoryEntryRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed memory request", "BOT_INVALID_INPUT")),
    };
    match with_bots(&state, |bots| {
        bots.update_memory_entry(&slug, &request.id, &request.content)
    }) {
        Ok(entry) => {
            crate::web::watch::publish_bot_file_changed(state.relay.as_ref(), &slug, "MEMORY.md");
            Json(IpcBody::ok(entry))
        }
        Err(error) => refused(error),
    }
}

/// Body for deleting one structured memory fact.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBotMemoryEntryRequest {
    pub id: String,
}

/// `POST /bots/{slug}/memory/entries/delete` - body `{ "id" }`.
pub async fn delete_memory_entry(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotMemoryDeleted>> {
    if let Some(forbidden) = check_local_only::<BotMemoryDeleted>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/memory/entries/delete",
    ) {
        return Json(forbidden);
    }
    let request: DeleteBotMemoryEntryRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed memory request", "BOT_INVALID_INPUT")),
    };
    match with_bots(&state, |bots| bots.delete_memory_entry(&slug, &request.id)) {
        Ok(deleted) => {
            if deleted {
                crate::web::watch::publish_bot_file_changed(
                    state.relay.as_ref(),
                    &slug,
                    "MEMORY.md",
                );
            }
            Json(IpcBody::ok(BotMemoryDeleted { deleted }))
        }
        Err(error) => refused(error),
    }
}

/// `GET /bots/{slug}/memory/changelog` - the persisted memory change log.
pub async fn memory_changelog(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<Vec<BotMemoryChangelogEntry>>> {
    match with_bots(&state, |bots| bots.memory_changelog(&slug)) {
        Ok(entries) => Json(IpcBody::ok(entries)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/memory/open-file` - local absolute path of `MEMORY.md`.
pub async fn open_memory_file(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<BotMemoryFile>> {
    if let Some(forbidden) = check_local_only::<BotMemoryFile>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/memory/open-file",
    ) {
        return Json(forbidden);
    }
    let path = match with_bots(&state, |bots| bots.memory_file_path(&slug)) {
        Ok(path) => path,
        Err(error) => return refused(error),
    };
    if let Err(error) = crate::bots::reveal_in_file_manager(&path) {
        tracing::warn!(
            code = error.code(),
            slug = %slug,
            "could not open MEMORY.md in the default app; returning its path"
        );
    }
    Json(IpcBody::ok(BotMemoryFile {
        path: path.display().to_string(),
    }))
}

/// `GET /bots/{slug}/private-mcp` → the bot's own `.trellis/bot-tools.json`
/// servers. A missing file reads as an empty list.
pub async fn read_private_mcp(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<PrivateMcpConfig>> {
    match with_bots(&state, |bots| bots.read_private_mcp(&slug)) {
        Ok(config) => Json(IpcBody::ok(config)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/private-mcp` — body `{ "servers": [...] }` → the saved
/// config. A host-state write behind the local-peer guard; saving stops any
/// live OpenCode runtime of the bot so the next chat picks up the new list.
pub async fn write_private_mcp(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<PrivateMcpConfig>> {
    if let Some(forbidden) = check_local_only::<PrivateMcpConfig>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/private-mcp",
    ) {
        return Json(forbidden);
    }
    let config: PrivateMcpConfig = match serde_json::from_slice(&body) {
        Ok(config) => config,
        Err(_) => {
            tracing::warn!("bot private MCP save rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed private MCP request",
                "BOT_INVALID_INPUT",
            ));
        }
    };
    match with_bots(&state, |bots| bots.save_private_mcp(&slug, config)) {
        Ok(saved) => {
            state.acp.stop_bot_runtime(&slug).await;
            crate::web::watch::publish_bots_changed(state.relay.as_ref(), Some(&slug));
            Json(IpcBody::ok(saved))
        }
        Err(error) => refused(error),
    }
}

/// `?refresh=true` for a manual connector re-probe.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorsStatusQuery {
    #[serde(default)]
    pub refresh: bool,
}

/// `GET /bots/connectors/status?refresh=` → the host's connector statuses.
/// The probe runs on the blocking pool; results are cached briefly unless
/// `refresh` asks for a fresh `gh` / `gog` / credential check.
pub async fn connectors_status(
    State(state): State<AppState>,
    Query(query): Query<ConnectorsStatusQuery>,
) -> Json<IpcBody<Vec<ConnectorStatus>>> {
    let app_data = match bots(&state) {
        Ok(bots) => bots.root().parent().map(std::path::Path::to_path_buf),
        Err(error) => return refused(error),
    };
    match tokio::task::spawn_blocking(move || {
        crate::bots::connectors::probe_statuses(app_data.as_deref(), query.refresh)
    })
    .await
    {
        Ok(statuses) => Json(IpcBody::ok(statuses)),
        Err(error) => {
            tracing::warn!(error = %error, "connector probe task failed");
            Json(IpcBody::err(
                "Connector probe failed",
                "BOT_CONNECTORS_FAILED",
            ))
        }
    }
}

/// `GET /bots/{slug}/connectors` → the bot's `.trellis/connectors.json`
/// bindings. A missing file reads as every connector off.
pub async fn read_connectors(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<BotConnectorsConfig>> {
    match with_bots(&state, |bots| bots.read_connectors(&slug)) {
        Ok(config) => Json(IpcBody::ok(config)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/connectors` — body `BotConnectorsConfig` → the saved
/// bindings. A host-state write behind the local-peer guard; saving stops any
/// live bot runtime so the next chat compiles the new connector section.
pub async fn write_connectors(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotConnectorsConfig>> {
    if let Some(forbidden) = check_local_only::<BotConnectorsConfig>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/connectors",
    ) {
        return Json(forbidden);
    }
    let config: BotConnectorsConfig = match serde_json::from_slice(&body) {
        Ok(config) => config,
        Err(_) => {
            tracing::warn!("bot connectors save rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed connectors request",
                "BOT_INVALID_INPUT",
            ));
        }
    };
    match with_bots(&state, |bots| bots.save_connectors(&slug, config)) {
        Ok(saved) => {
            state.acp.stop_bot_runtime(&slug).await;
            crate::web::watch::publish_bots_changed(state.relay.as_ref(), Some(&slug));
            Json(IpcBody::ok(saved))
        }
        Err(error) => refused(error),
    }
}

/// `GET /bots/composio/status` → key custody state and connected accounts.
/// Never returns the API key. A missing key reports `configured: false` with
/// no network call.
pub async fn composio_status() -> Json<IpcBody<ComposioStatus>> {
    let service = SecretService::global();
    let base = composio::api_base();
    match composio::status(&service, &base).await {
        Ok(status) => Json(IpcBody::ok(status)),
        Err(error) => composio_refused(error),
    }
}

fn composio_refused<T>(error: ComposioError) -> Json<IpcBody<T>> {
    tracing::warn!(code = error.code, "composio request refused");
    Json(IpcBody::err(error.message, error.code))
}

/// `POST /bots/composio/key` — body `{ "apiKey": "..." }`. Validates the key
/// against Composio before storing it in the encrypted vault; a rejected key
/// is never written. Host-state write behind the local-peer guard.
pub async fn save_composio_key(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ComposioStatus>> {
    if let Some(forbidden) = check_local_only::<ComposioStatus>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/composio/key",
    ) {
        return Json(forbidden);
    }
    let request: SaveComposioKeyRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            tracing::warn!("composio key save rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed Composio key request",
                "BOT_INVALID_INPUT",
            ));
        }
    };
    let service = SecretService::global();
    let base = composio::api_base();
    match composio::save_key(&service, &base, &request.api_key).await {
        Ok(status) => Json(IpcBody::ok(status)),
        Err(error) => composio_refused(error),
    }
}

/// `DELETE /bots/composio/key` → clear the vaulted Composio API key.
pub async fn delete_composio_key(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> Json<IpcBody<ComposioStatus>> {
    if let Some(forbidden) = check_local_only::<ComposioStatus>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/composio/key",
    ) {
        return Json(forbidden);
    }
    let service = SecretService::global();
    match composio::delete_key(&service) {
        Ok(status) => Json(IpcBody::ok(status)),
        Err(error) => composio_refused(error),
    }
}

/// `POST /bots/composio/oauth/start` — body `StartComposioOAuthRequest`.
/// Returns the Composio browser OAuth redirect URL for one app, or an honest
/// `COMPOSIO_AUTH_CONFIG_MISSING` error when the app has no enabled Auth Config.
/// Host-state write behind the same local-peer guard as `/bots/composio/key`.
pub async fn start_composio_oauth(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ComposioOAuthLink>> {
    if let Some(forbidden) = check_local_only::<ComposioOAuthLink>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/composio/oauth/start",
    ) {
        return Json(forbidden);
    }
    let request: StartComposioOAuthRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            tracing::warn!("composio oauth start rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed Composio OAuth request",
                "BOT_INVALID_INPUT",
            ));
        }
    };
    let service = SecretService::global();
    let base = composio::api_base();
    match composio::start_oauth(&service, &base, &request).await {
        Ok(link) => Json(IpcBody::ok(link)),
        Err(error) => composio_refused(error),
    }
}

/// `GET /bots/{slug}/skills` → the bot's skills with their descriptions.
pub async fn skills(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
) -> Json<IpcBody<Vec<crate::bots::SkillEntry>>> {
    match with_bots(&state, |bots| bots.skills(&slug)) {
        Ok(skills) => Json(IpcBody::ok(skills)),
        Err(error) => refused(error),
    }
}

/// `?name=` for a skill file.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SkillNameQuery {
    #[serde(default)]
    pub name: String,
}

/// `GET /bots/{slug}/skill?name=notes` → that skill's `SKILL.md`.
pub async fn read_skill(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
    Query(query): Query<SkillNameQuery>,
) -> Json<IpcBody<crate::bots::SkillFile>> {
    match with_bots(&state, |bots| bots.read_skill(&slug, &query.name)) {
        Ok(file) => Json(IpcBody::ok(file)),
        Err(error) => refused(error),
    }
}

/// The skill write body.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WriteSkillRequest {
    pub name: String,
    pub content: String,
}

/// `POST /bots/{slug}/skill` — body `{ name, content }`.
pub async fn write_skill(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<crate::bots::SkillFile>> {
    if let Some(forbidden) = check_local_only::<crate::bots::SkillFile>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/skill",
    ) {
        return Json(forbidden);
    }
    let request: WriteSkillRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed skill request", "BOT_INVALID_INPUT")),
    };
    match with_bots(&state, |bots| {
        bots.write_skill(&slug, &request.name, &request.content)
    }) {
        Ok(file) => Json(IpcBody::ok(file)),
        Err(error) => refused(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::store::{StorePolicy, WebStore};
    use std::sync::Arc;

    #[tokio::test]
    async fn composio_host_writes_refuse_remote_and_read_only_peers_before_parsing() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = AppState::desktop_local(crate::web::router::DesktopLocalParts {
            acp: Arc::new(crate::acp::AcpManager::new(vec![])),
            pty: crate::web::test_pty_manager(),
            relay: Arc::new(crate::web::sink::WsRelaySink::new()),
            registry: Arc::new(crate::web::project_registry::ProjectRegistry::new()),
            acp_catalog: None,
            acp_install: None,
            store: Arc::new(WebStore::open(dir.path().join("store.json"), StorePolicy::default()).unwrap()),
            remote_auth_dir: None,
        });
        for (ip, read_only) in [([192, 0, 2, 1], false), ([127, 0, 0, 1], true)] {
            state.shared_live_writes_denied = read_only;
            let peer = SocketAddr::from((ip, 1234));
            let Json(start) =
                start_composio_oauth(State(state.clone()), ConnectInfo(peer), Bytes::new()).await;
            let Json(save) =
                save_composio_key(State(state.clone()), ConnectInfo(peer), Bytes::new()).await;
            let Json(delete) = delete_composio_key(State(state.clone()), ConnectInfo(peer)).await;
            assert_eq!(start.code.as_deref(), Some("FORBIDDEN"));
            assert_eq!(start.code, save.code);
            assert_eq!(start.code, delete.code);
        }
        state.shared_live_writes_denied = false;
        let local = ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1234)));
        let Json(start) = start_composio_oauth(State(state), local, Bytes::new()).await;
        assert_eq!(start.code.as_deref(), Some("BOT_INVALID_INPUT"));
    }
}
