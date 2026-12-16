//! Tauri transports for collaborative bot groups. They mirror `/bots/groups*`.

use serde::Deserialize;

use crate::bots::groups::{
    post_owner_message, BotGroup, BotGroupHome, BotGroupMessage, CreateGroupRequest, Groups,
    SendGroupMessageRequest, UpdateGroupRequest,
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
pub async fn bots_groups_items(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: GroupIdRequest,
) -> Result<Vec<BotItem>, String> {
    let home = store(&data)?
        .home(&request.id)
        .map_err(|error| error.to_string())?;
    Ok(home.items)
}
