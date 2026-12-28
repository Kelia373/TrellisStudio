//! Tauri transports for collaborative bot groups. They mirror `/bots/groups*`.

use serde::Deserialize;

use crate::bots::groups::{
    post_owner_message, BotGroup, BotGroupHome, BotGroupMessage, CreateGroupRequest, Groups,
    RetryGroupMessageRequest, SendGroupMessageRequest, UpdateGroupRequest,
};
use crate::bots::items::BotItem;

fn store(data: &crate::remote::SharedLiveData) -> Result<Groups, String> {
    Groups::open(&data.data_dir).map_err(|error| error.to_string())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn publish_list(relay: &std::sync::Arc<crate::web::sink::WsRelaySink>, group_id: Option<&str>) {
    crate::web::watch::publish_bot_groups_changed(relay.as_ref(), group_id);
}

fn publish_group(relay: &std::sync::Arc<crate::web::sink::WsRelaySink>, group_id: &str) {
    crate::web::watch::publish_bot_group_changed(relay.as_ref(), group_id);
}

#[tauri::command]
pub async fn bots_set_group_hop_limit(limit: u32) -> Result<(), String> {
    apply_group_hop_limit(limit)
}

/// Validate and apply the owner's group-chat consecutive-reply ceiling to the
/// installed dispatcher. Peer-mail hop limits are intentionally untouched.
pub fn apply_group_hop_limit(limit: u32) -> Result<(), String> {
    if limit == 0 {
        return Err("group chat limit must be a positive integer".to_string());
    }
    let Some(dispatch) = crate::bots::dispatch::installed() else {
        return Err("bot dispatch is not running; group chat limit was not applied".to_string());
    };
    dispatch.set_group_max_hops(limit)
}

/// The live group ceiling, or the documented default when no dispatcher is
/// installed (for example during a router unit test).
pub fn current_group_hop_limit() -> u32 {
    crate::bots::dispatch::installed()
        .map(|dispatch| dispatch.group_max_hops())
        .unwrap_or(crate::bots::dispatch::DEFAULT_GROUP_MAX_HOPS)
}

#[tauri::command]
pub async fn bots_groups_list(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
) -> Result<Vec<BotGroup>, String> {
    store(&data)?
        .list()
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn bots_groups_get(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: GroupIdRequest,
) -> Result<BotGroupHome, String> {
    store(&data)?
        .home(&request.id)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupIdRequest {
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateGroupCommand {
    #[serde(flatten)]
    pub group: CreateGroupRequest,
}

#[tauri::command]
pub async fn bots_groups_create(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: CreateGroupCommand,
) -> Result<BotGroup, String> {
    let group = store(&data)?
        .create(request.group, now_ms())
        .map_err(|error| error.to_string())?;
    publish_list(&relay, Some(&group.id));
    Ok(group)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateGroupCommand {
    pub id: String,
    #[serde(flatten)]
    pub group: UpdateGroupRequest,
}

#[tauri::command]
pub async fn bots_groups_update(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: UpdateGroupCommand,
) -> Result<BotGroup, String> {
    let group = store(&data)?
        .update(&request.id, request.group, now_ms())
        .map_err(|error| error.to_string())?;
    publish_list(&relay, Some(&group.id));
    publish_group(&relay, &group.id);
    Ok(group)
}

#[tauri::command]
pub async fn bots_groups_delete(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: GroupIdRequest,
) -> Result<bool, String> {
    let removed = store(&data)?
        .delete(&request.id)
        .map_err(|error| error.to_string())?;
    if removed {
        publish_list(&relay, Some(&request.id));
    }
    Ok(removed)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendGroupMessageCommand {
    pub id: String,
    #[serde(flatten)]
    pub message: SendGroupMessageRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryGroupMessageCommand {
    pub id: String,
    pub message_id: String,
    #[serde(flatten)]
    pub retry: RetryGroupMessageRequest,
}

#[tauri::command]
pub async fn bots_groups_send(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: SendGroupMessageCommand,
) -> Result<BotGroupMessage, String> {
    let store = store(&data)?;
    let dispatch = crate::bots::dispatch::installed();
    let message = post_owner_message(
        &store,
        dispatch.as_ref(),
        &request.id,
        request.message,
        now_ms(),
    )
    .map_err(|error| error.to_string())?;
    publish_group(&relay, &message.group_id);
    Ok(message)
}

#[tauri::command]
pub async fn bots_groups_retry(
    _data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: RetryGroupMessageCommand,
) -> Result<BotGroupMessage, String> {
    let Some(dispatch) = crate::bots::dispatch::installed() else {
        return Err(
            "BOT_GROUP_RETRY_UNAVAILABLE: bot dispatch is not running".to_string(),
        );
    };
    let message = dispatch
        .retry_group_message(
            &request.id,
            &request.message_id,
            &request.retry.expected_failed_targets,
            now_ms(),
        )
        .map_err(|error| error.to_string())?;
    publish_group(&relay, &message.group_id);
    Ok(message)
}

#[tauri::command]
pub async fn bots_groups_items(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: GroupIdRequest,
) -> Result<Vec<BotItem>, String> {
    let home = store(&data)?
        .home(&request.id)
        .map_err(|error| error.to_string())?;
    Ok(home.items)
}
