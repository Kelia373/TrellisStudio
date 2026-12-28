//! `/bots/{slug}/items` — SQLite-backed bot items, their events and actions.
//!
//! Writes sit behind `check_local_only`, exactly like `/bots` file edits. Every
//! successful mutation publishes `bot_items_changed` over the `bots` watch.

use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Path as RoutePath, Query, State},
    Json,
};
use serde::Deserialize;

use crate::bots::items::{
    AnswerRequest, BotItem, BotItemDetail, BotItems, CreateItemRequest, ItemAuthorKind,
    ItemError, ItemStatus, SetStatusRequest, UpdateItemRequest,
};
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

fn refused<T>((detail, code): (String, &'static str)) -> Json<IpcBody<T>> {
    Json(IpcBody::err(detail, code))
}

pub(crate) fn items(state: &AppState) -> Result<BotItems, (String, &'static str)> {
    let Some(store) = state.store.as_deref() else {
        return Err((
            "This host has no data directory for bot items".to_string(),
            "BOT_ITEM_STORE_UNAVAILABLE",
        ));
    };
    let Some(app_data) = store.path().parent() else {
        return Err((
            "This host's store has no directory".to_string(),
            "BOT_ITEM_STORE_UNAVAILABLE",
        ));
    };
    BotItems::open(app_data).map_err(|error| (error.detail(), error.code()))
}

fn with_items<T>(
    state: &AppState,
    work: impl FnOnce(&BotItems) -> Result<T, ItemError>,
) -> Result<T, (String, &'static str)> {
    let items = items(state)?;
    work(&items).map_err(|error| (error.detail(), error.code()))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn publish(state: &AppState, slug: &str) {
    crate::web::watch::publish_bot_items_changed(state.relay.as_ref(), slug);
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ItemListQuery {
    #[serde(default)]
    pub status: Option<String>,
}

/// `GET /bots/{slug}/items?status=needs_you` → the bot's items.
pub async fn list(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
    Query(query): Query<ItemListQuery>,
) -> Json<IpcBody<Vec<BotItem>>> {
    let status = match query.status.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match ItemStatus::parse(raw) {
            Ok(status) => Some(status),
            Err(error) => return refused((error.detail(), error.code())),
        },
        None => None,
    };
    match with_items(&state, |items| items.list(&slug, status)) {
        Ok(items) => Json(IpcBody::ok(items)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items` → create an item.
pub async fn create(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(slug): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotItem>> {
    if let Some(forbidden) = check_local_only::<BotItem>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items",
    ) {
        return Json(forbidden);
    }
    let request: CreateItemRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed item request", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.create(&slug, request, ItemAuthorKind::Owner, now_ms())
    }) {
        Ok(item) => {
            publish(&state, &slug);
            Json(IpcBody::ok(item))
        }
        Err(error) => refused(error),
    }
}

/// `GET /bots/{slug}/items/{id}` → one item with its event stream.
pub async fn get_one(
    State(state): State<AppState>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
) -> Json<IpcBody<BotItemDetail>> {
    match with_items(&state, |items| items.get(&slug, &id)) {
        Ok(Some(detail)) => Json(IpcBody::ok(detail)),
        Ok(None) => refused((format!("no item {id}"), "BOT_ITEM_NOT_FOUND")),
        Err(error) => refused(error),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CommentRequest {
    pub body: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CancelRequest {
    #[serde(default)]
    pub cancel_reason: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LinkRequest {
    pub links: Vec<serde_json::Value>,
}

/// `POST /bots/{slug}/items/{id}/status` → change status.
pub async fn set_status(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/status",
    ) {
        return Json(forbidden);
    }
    let request: SetStatusRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed item status", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.set_status(&slug, &id, request, ItemAuthorKind::Owner, now_ms())
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/snooze` - snooze until a future timestamp.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SnoozeRequest {
    pub snoozed_until: i64,
}

pub async fn snooze(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/snooze",
    ) {
        return Json(forbidden);
    }
    let request: SnoozeRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed snooze request", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.snooze(
            &slug,
            &id,
            request.snoozed_until,
            ItemAuthorKind::Owner,
            now_ms(),
        )
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/comment` → append a comment.
pub async fn comment(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/comment",
    ) {
        return Json(forbidden);
    }
    let request: CommentRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed comment", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.comment(&slug, &id, &request.body, ItemAuthorKind::Owner, now_ms())
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/answer` → answer a `needs_you` ask.
pub async fn answer(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/answer",
    ) {
        return Json(forbidden);
    }
    let request: AnswerRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed answer", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.answer(&slug, &id, request, ItemAuthorKind::Owner, now_ms())
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/done` → mark done (archives journal line).
pub async fn done(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/done",
    ) {
        return Json(forbidden);
    }
    match with_items(&state, |items| {
        items.done(&slug, &id, ItemAuthorKind::Owner, now_ms())
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/cancel` → cancel an open item.
pub async fn cancel(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/cancel",
    ) {
        return Json(forbidden);
    }
    let request = if body.is_empty() {
        CancelRequest {
            cancel_reason: None,
            note: None,
        }
    } else {
        match serde_json::from_slice::<CancelRequest>(&body) {
            Ok(request) => request,
            Err(_) => return Json(IpcBody::err("Malformed cancel", "BOT_ITEM_INVALID_INPUT")),
        }
    };
    let reason = request.cancel_reason.as_deref().or(request.note.as_deref());
    match with_items(&state, |items| {
        items.cancel(
            &slug,
            &id,
            ItemAuthorKind::Owner,
            now_ms(),
            reason,
        )
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/link` — append links and write `linked`.
pub async fn link(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/link",
    ) {
        return Json(forbidden);
    }
    let request: LinkRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed link request", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.link(
            &slug,
            &id,
            request.links,
            ItemAuthorKind::Owner,
            now_ms(),
        )
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/{slug}/items/{id}/update` — edit open item fields.
pub async fn update(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id/update",
    ) {
        return Json(forbidden);
    }
    let request: UpdateItemRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed update request", "BOT_ITEM_INVALID_INPUT")),
    };
    match with_items(&state, |items| {
        items.update(&slug, &id, request, now_ms())
    }) {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}

/// A single POST `/bots/{slug}/items/{id}` body: `{ action, ... }` where action
/// is one of `status`, `comment`, `answer`, `done`, `cancel`. Kept as a
/// convenience alongside the explicit subroutes.
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ItemActionRequest {
    pub action: String,
    #[serde(default)]
    pub status: Option<ItemStatus>,
    #[serde(default)]
    pub waiting_note: Option<String>,
    #[serde(default)]
    pub pending_ask: Option<crate::bots::items::ItemAsk>,
    #[serde(default)]
    pub cancel_reason: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub answer: Option<String>,
    #[serde(default)]
    pub option_index: Option<u32>,
    #[serde(default)]
    pub note: Option<String>,
}

pub async fn item_action(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotItemDetail>> {
    if let Some(forbidden) = check_local_only::<BotItemDetail>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/:slug/items/:id",
    ) {
        return Json(forbidden);
    }
    let request: ItemActionRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => return Json(IpcBody::err("Malformed item action", "BOT_ITEM_INVALID_INPUT")),
    };
    let now = now_ms();
    let result = with_items(&state, |items| match request.action.as_str() {
        "status" => {
            let status = request.status.ok_or_else(|| {
                ItemError::InvalidInput("status action needs a status".to_string())
            })?;
            items.set_status(
                &slug,
                &id,
                SetStatusRequest {
                    status,
                    waiting_note: request.waiting_note,
                    pending_ask: request.pending_ask,
                    group_id: None,
                    worktree_path: None,
                    worktree_branch: None,
                    cancel_reason: request.cancel_reason,
                    comment: request.comment,
                    snoozed_until: None,
                },
                ItemAuthorKind::Owner,
                now,
            )
        }
        "comment" => items.comment(
            &slug,
            &id,
            request.body.as_deref().unwrap_or_default(),
            ItemAuthorKind::Owner,
            now,
        ),
        "answer" => items.answer(
            &slug,
            &id,
            AnswerRequest {
                answer: request.answer.unwrap_or_default(),
                option_index: request.option_index,
            },
            ItemAuthorKind::Owner,
            now,
        ),
        "done" => items.done(&slug, &id, ItemAuthorKind::Owner, now),
        "cancel" => items.cancel(
            &slug,
            &id,
            ItemAuthorKind::Owner,
            now,
            request.cancel_reason.as_deref().or(request.note.as_deref()),
        ),
        other => Err(ItemError::InvalidInput(format!(
            "unknown item action {other:?}; use status, comment, answer, done or cancel"
        ))),
    });
    match result {
        Ok(detail) => {
            publish(&state, &slug);
            Json(IpcBody::ok(detail))
        }
        Err(error) => refused(error),
    }
}
