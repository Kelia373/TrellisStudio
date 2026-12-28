//! `/bots/groups` — collaborative bot groups, messages and aggregate items.
//!
//! Group writes sit behind the same `check_local_only` guard as other bot
//! state writes. Every successful mutation publishes an incremental delta on
//! the `bots` watch.

use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Path as RoutePath, State},
    Json,
};
use crate::bots::groups::{
    post_owner_message, BotGroup, BotGroupHome, BotGroupMessage, CreateGroupRequest, GroupError,
    Groups, RetryGroupMessageRequest, SendGroupMessageRequest, UpdateGroupRequest,
};
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

fn refused<T>((detail, code): (String, &'static str)) -> Json<IpcBody<T>> {
    Json(IpcBody::err(detail, code))
}

fn groups(state: &AppState) -> Result<Groups, (String, &'static str)> {
    let Some(store) = state.store.as_deref() else {
        return Err((
            "This host has no data directory for bot groups".to_string(),
            "BOT_GROUP_STORE_UNAVAILABLE",
        ));
    };
    let Some(app_data) = store.path().parent() else {
        return Err((
            "This host's store has no directory".to_string(),
            "BOT_GROUP_STORE_UNAVAILABLE",
        ));
    };
    Groups::open(app_data).map_err(|error| (error.detail(), error.code()))
}

fn error_of(error: GroupError) -> (String, &'static str) {
    (error.detail(), error.code())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn publish_list(state: &AppState, group_id: Option<&str>) {
    crate::web::watch::publish_bot_groups_changed(state.relay.as_ref(), group_id);
}

fn publish_group(state: &AppState, group_id: &str) {
    crate::web::watch::publish_bot_group_changed(state.relay.as_ref(), group_id);
}

/// `GET /bots/groups` — all groups with their members.
pub async fn list(State(state): State<AppState>) -> Json<IpcBody<Vec<BotGroup>>> {
    match groups(&state).and_then(|store| store.list().map_err(error_of)) {
        Ok(groups) => Json(IpcBody::ok(groups)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/groups` — create a group.
pub async fn create(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<BotGroup>> {
    if let Some(forbidden) = check_local_only::<BotGroup>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/groups",
    ) {
        return Json(forbidden);
    }
    let request: CreateGroupRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return Json(IpcBody::err(
                "Malformed group request",
                "BOT_GROUP_INVALID_INPUT",
            ))
        }
    };
    match groups(&state).and_then(|store| store.create(request, now_ms()).map_err(error_of)) {
        Ok(group) => {
            publish_list(&state, Some(&group.id));
            Json(IpcBody::ok(group))
        }
        Err(error) => refused(error),
    }
}

/// `GET /bots/groups/{id}` — one group with aggregate items and messages.
pub async fn get_one(
    State(state): State<AppState>,
    RoutePath(id): RoutePath<String>,
) -> Json<IpcBody<BotGroupHome>> {
    match groups(&state).and_then(|store| store.home(&id).map_err(error_of)) {
        Ok(home) => Json(IpcBody::ok(home)),
        Err(error) => refused(error),
    }
}

/// `POST /bots/groups/{id}` — update name, description, members or projects.
pub async fn update(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(id): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotGroup>> {
    if let Some(forbidden) = check_local_only::<BotGroup>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/groups/:id",
    ) {
        return Json(forbidden);
    }
    let request: UpdateGroupRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return Json(IpcBody::err(
                "Malformed group update",
                "BOT_GROUP_INVALID_INPUT",
            ))
        }
    };
    match groups(&state).and_then(|store| store.update(&id, request, now_ms()).map_err(error_of)) {
        Ok(group) => {
            publish_list(&state, Some(&group.id));
            publish_group(&state, &group.id);
            Json(IpcBody::ok(group))
        }
        Err(error) => refused(error),
    }
}

/// `DELETE /bots/groups/{id}` — delete a group and detach its items.
pub async fn delete(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(id): RoutePath<String>,
) -> Json<IpcBody<bool>> {
    if let Some(forbidden) = check_local_only::<bool>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/groups/:id",
    ) {
        return Json(forbidden);
    }
    let removed = groups(&state).and_then(|store| store.delete(&id).map_err(error_of));
    match removed {
        Ok(removed) => {
            if removed {
                publish_list(&state, Some(&id));
            }
            Json(IpcBody::ok(removed))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/groups/{id}/messages/{messageId}/retry` — manually requeue the
/// expected still-failed member deliveries of one original group message. The
/// expected list must match the current failed queue set exactly; otherwise
/// nothing is requeued and the caller refreshes before retrying again.
pub async fn retry_message(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath((id, message_id)): RoutePath<(String, String)>,
    body: Bytes,
) -> Json<IpcBody<BotGroupMessage>> {
    if let Some(forbidden) = check_local_only::<BotGroupMessage>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/groups/:id/messages/:messageId/retry",
    ) {
        return Json(forbidden);
    }
    let request: RetryGroupMessageRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return Json(IpcBody::err(
                "Malformed group retry request",
                "BOT_GROUP_INVALID_INPUT",
            ))
        }
    };
    let result = (|| {
        let dispatch = crate::bots::dispatch::installed().ok_or_else(|| {
            (
                "Bot dispatch is not running".to_string(),
                "BOT_GROUP_RETRY_UNAVAILABLE",
            )
        })?;
        dispatch
            .retry_group_message(
                &id,
                &message_id,
                &request.expected_failed_targets,
                now_ms(),
            )
            .map_err(error_of)
    })();
    match result {
        Ok(message) => {
            publish_group(&state, &message.group_id);
            Json(IpcBody::ok(message))
        }
        Err(error) => refused(error),
    }
}

/// `POST /bots/groups/{id}/messages` — post an owner message and wake mentioned bots.
pub async fn send_message(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    RoutePath(id): RoutePath<String>,
    body: Bytes,
) -> Json<IpcBody<BotGroupMessage>> {
    if let Some(forbidden) = check_local_only::<BotGroupMessage>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/bots/groups/:id/messages",
    ) {
        return Json(forbidden);
    }
    let request: SendGroupMessageRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return Json(IpcBody::err(
                "Malformed group message",
                "BOT_GROUP_INVALID_INPUT",
            ))
        }
    };
    let result = (|| {
        let store = groups(&state)?;
        let dispatch = crate::bots::dispatch::installed();
        post_owner_message(&store, dispatch.as_ref(), &id, request, now_ms())
            .map_err(error_of)
    })();
    match result {
        Ok(message) => {
            publish_group(&state, &message.group_id);
            Json(IpcBody::ok(message))
        }
        Err(error) => refused(error),
    }
}

/// `GET /bots/groups/{id}/items` — aggregate items across every member bot.
pub async fn items(
    State(state): State<AppState>,
    RoutePath(id): RoutePath<String>,
) -> Json<IpcBody<Vec<crate::bots::items::BotItem>>> {
    let result = (|| {
        let store = groups(&state)?;
        let home = store.home(&id).map_err(error_of)?;
        Ok::<_, (String, &'static str)>(home.items)
    })();
    match result {
        Ok(items) => Json(IpcBody::ok(items)),
        Err(error) => refused(error),
    }
}
