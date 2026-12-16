//! Tauri transports for Bot Items. They mirror `/bots/{slug}/items` and share
//! the SQLite service behind [`crate::bots::items`].

use serde::Deserialize;

use crate::bots::items::{
    AnswerRequest, BotItem, BotItemDetail, BotItems, CreateItemRequest, ItemAuthorKind,
    ItemStatus, SetStatusRequest,
};

fn items(data: &crate::remote::SharedLiveData) -> Result<BotItems, String> {
    BotItems::open(&data.data_dir).map_err(|error| error.to_string())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn publish(relay: &std::sync::Arc<crate::web::sink::WsRelaySink>, slug: &str) {
    crate::web::watch::publish_bot_items_changed(relay.as_ref(), slug);
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItemsRequest {
    pub slug: String,
    #[serde(default)]
    pub status: Option<String>,
}

#[tauri::command]
pub async fn bots_items_list(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: ListItemsRequest,
) -> Result<Vec<BotItem>, String> {
    let status = match request
        .status
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => Some(ItemStatus::parse(raw).map_err(|error| error.to_string())?),
        None => None,
    };
    items(&data)?
        .list(&request.slug, status)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateItemCommand {
    pub slug: String,
    #[serde(flatten)]
    pub item: CreateItemRequest,
}

#[tauri::command]
pub async fn bots_items_create(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: CreateItemCommand,
) -> Result<BotItem, String> {
    let item = items(&data)?
        .create(
            &request.slug,
            request.item,
            ItemAuthorKind::Owner,
            now_ms(),
        )
        .map_err(|error| error.to_string())?;
    publish(&relay, &request.slug);
    Ok(item)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemRefRequest {
    pub slug: String,
    pub id: String,
}

#[tauri::command]
pub async fn bots_items_get(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: ItemRefRequest,
) -> Result<BotItemDetail, String> {
    items(&data)?
        .get(&request.slug, &request.id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("BOT_ITEM_NOT_FOUND: no item {}", request.id))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetStatusCommand {
    pub slug: String,
    pub id: String,
    #[serde(flatten)]
    pub status: SetStatusRequest,
}

#[tauri::command]
pub async fn bots_items_set_status(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: SetStatusCommand,
) -> Result<BotItemDetail, String> {
    let detail = items(&data)?
        .set_status(
            &request.slug,
            &request.id,
            request.status,
            ItemAuthorKind::Owner,
            now_ms(),
        )
        .map_err(|error| error.to_string())?;
    publish(&relay, &request.slug);
    Ok(detail)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentCommand {
    pub slug: String,
    pub id: String,
    pub body: String,
}

#[tauri::command]
pub async fn bots_items_comment(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: CommentCommand,
) -> Result<BotItemDetail, String> {
    let detail = items(&data)?
        .comment(
            &request.slug,
            &request.id,
            &request.body,
            ItemAuthorKind::Owner,
            now_ms(),
        )
        .map_err(|error| error.to_string())?;
    publish(&relay, &request.slug);
    Ok(detail)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerCommand {
    pub slug: String,
    pub id: String,
    #[serde(flatten)]
    pub answer: AnswerRequest,
}

#[tauri::command]
pub async fn bots_items_answer(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: AnswerCommand,
) -> Result<BotItemDetail, String> {
    let detail = items(&data)?
        .answer(
            &request.slug,
            &request.id,
            request.answer,
            ItemAuthorKind::Owner,
            now_ms(),
        )
        .map_err(|error| error.to_string())?;
    publish(&relay, &request.slug);
    Ok(detail)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoneCommand {
    pub slug: String,
    pub id: String,
}

#[tauri::command]
pub async fn bots_items_done(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: DoneCommand,
) -> Result<BotItemDetail, String> {
    let detail = items(&data)?
        .done(&request.slug, &request.id, ItemAuthorKind::Owner, now_ms())
        .map_err(|error| error.to_string())?;
    publish(&relay, &request.slug);
    Ok(detail)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelCommand {
    pub slug: String,
    pub id: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[tauri::command]
pub async fn bots_items_cancel(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<crate::web::sink::WsRelaySink>>,
    request: CancelCommand,
) -> Result<BotItemDetail, String> {
    let detail = items(&data)?
        .cancel(
            &request.slug,
            &request.id,
            ItemAuthorKind::Owner,
            now_ms(),
            request.note.as_deref(),
        )
        .map_err(|error| error.to_string())?;
    publish(&relay, &request.slug);
    Ok(detail)
}
