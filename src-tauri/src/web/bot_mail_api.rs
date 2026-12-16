//! `/bots/{slug}/mail` — read-only views over durable peer bot mail.

use axum::{
    extract::{Path as RoutePath, Query, State},
    Json,
};
use serde::Deserialize;

use crate::bots::mail::{BotMail, BotMailThread, MailFilter, MailStatus, MailStore};
use crate::web::fs_api::IpcBody;
use crate::web::ws::AppState;

fn refused<T>((detail, code): (String, &'static str)) -> Json<IpcBody<T>> {
    Json(IpcBody::err(detail, code))
}

fn mail_store(state: &AppState) -> Result<MailStore, (String, &'static str)> {
    let Some(store) = state.store.as_deref() else {
        return Err((
            "This host has no data directory for bot mail".to_string(),
            "BOT_MAIL_STORE_UNAVAILABLE",
        ));
    };
    let Some(app_data) = store.path().parent() else {
        return Err((
            "This host's store has no directory".to_string(),
            "BOT_MAIL_STORE_UNAVAILABLE",
        ));
    };
    MailStore::open(app_data).map_err(|error| (error.detail(), error.code()))
}

#[derive(Debug, Default, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MailListQuery {
    #[serde(default, alias = "thread_id")]
    pub thread_id: Option<String>,
    #[serde(default, alias = "item_id")]
    pub item_id: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

fn parse_status(raw: Option<&str>) -> Result<Option<MailStatus>, (String, &'static str)> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    MailStatus::parse(raw)
        .map(Some)
        .map_err(|error| (error.detail(), error.code()))
}

pub async fn list(
    State(state): State<AppState>,
    RoutePath(slug): RoutePath<String>,
    Query(query): Query<MailListQuery>,
) -> Json<IpcBody<Vec<BotMail>>> {
    let status = match parse_status(query.status.as_deref()) {
        Ok(status) => status,
        Err(error) => return refused(error),
    };
    let filter = MailFilter {
        thread_id: query.thread_id,
        item_id: query.item_id,
        status,
            limit: query.limit,
    };
    let result = (|| {
        let mail = mail_store(&state)?;
        mail.list_for_bot(&slug, &filter)
            .map_err(|error| (error.detail(), error.code()))
    })();
    match result {
        Ok(mails) => Json(IpcBody::ok(mails)),
        Err(error) => refused(error),
    }
}

pub async fn get_one(
    State(state): State<AppState>,
    RoutePath((slug, id)): RoutePath<(String, String)>,
) -> Json<IpcBody<BotMail>> {
    let result = (|| {
        let mail = mail_store(&state)?;
        mail.get(&id)
            .map_err(|error| (error.detail(), error.code()))?
            .filter(|entry| entry.from_bot_slug == slug || entry.to_bot_slug == slug)
            .ok_or_else(|| (format!("no mail {id} for bot {slug}"), "BOT_MAIL_NOT_FOUND"))
    })();
    match result {
        Ok(mail) => Json(IpcBody::ok(mail)),
        Err(error) => refused(error),
    }
}

pub async fn thread(
    State(state): State<AppState>,
    RoutePath((slug, thread_id)): RoutePath<(String, String)>,
) -> Json<IpcBody<BotMailThread>> {
    let result = (|| {
        let mail = mail_store(&state)?;
        mail.thread_for_bot(&slug, &thread_id)
            .map_err(|error| (error.detail(), error.code()))
    })();
    match result {
        Ok(thread) => Json(IpcBody::ok(thread)),
        Err(error) => refused(error),
    }
}
