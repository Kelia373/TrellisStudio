//! Tauri transports for peer bot mail. Read-only views mirror
//! `/bots/{slug}/mail`.

use serde::Deserialize;

use crate::bots::mail::{BotMail, BotMailThread, MailFilter, MailStatus, MailStore};

fn store(data: &crate::remote::SharedLiveData) -> Result<MailStore, String> {
    MailStore::open(&data.data_dir).map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListMailRequest {
    pub slug: String,
    #[serde(default, alias = "thread_id")]
    pub thread_id: Option<String>,
    #[serde(default, alias = "item_id")]
    pub item_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[tauri::command]
pub async fn bots_mail_list(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: ListMailRequest,
) -> Result<Vec<BotMail>, String> {
    let status = match request
        .status
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => Some(MailStatus::parse(raw).map_err(|error| error.to_string())?),
        None => None,
    };
    let filter = MailFilter {
        thread_id: request.thread_id,
        item_id: request.item_id,
        status,
        limit: request.limit,
    };
    store(&data)?
        .list_for_bot(&request.slug, &filter)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailRefRequest {
    pub slug: String,
    pub id: String,
}

#[tauri::command]
pub async fn bots_mail_get(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: MailRefRequest,
) -> Result<BotMail, String> {
    store(&data)?
        .get(&request.id)
        .map_err(|error| error.to_string())?
        .filter(|mail| mail.from_bot_slug == request.slug || mail.to_bot_slug == request.slug)
        .ok_or_else(|| format!("BOT_MAIL_NOT_FOUND: no mail {}", request.id))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailThreadRequest {
    pub slug: String,
    #[serde(alias = "thread_id")]
    pub thread_id: String,
}

#[tauri::command]
pub async fn bots_mail_thread(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: MailThreadRequest,
) -> Result<BotMailThread, String> {
    store(&data)?
        .thread_for_bot(&request.slug, &request.thread_id)
        .map_err(|error| error.to_string())
}
