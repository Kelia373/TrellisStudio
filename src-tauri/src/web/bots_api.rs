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

use crate::bots::{
    BotError, BotFile, BotView, Bots, DeleteBotRequest, DuplicateBotRequest, InjectionPreview,
    SaveBotRequest,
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
    match with_bots(&state, |bots| bots.delete(&request.slug)) {
        Ok(removed) => {
            if removed {
                state.acp.stop_bot_runtime(&request.slug).await;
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
    match with_bots(&state, |bots| {
        bots.preview_with_project(&slug, query.project_root.as_deref())
    }) {
        Ok(preview) => Json(IpcBody::ok(preview)),
        Err(error) => refused(error),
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
