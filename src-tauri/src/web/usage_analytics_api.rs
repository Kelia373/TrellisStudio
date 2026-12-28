//! `/api/usage-analytics` — the settings "usage monitoring" HTTP surface.
//!
//! - `GET /api/usage-analytics?range=7d|30d|90d|all&force=false` returns the
//!   per-account usage slices described by [`UsageAnalyticsResponse`].
//! - `PUT /api/usage-analytics/preferences` persists an account's
//!   `includedInOverview` toggle.
//!
//! Reads are token-gated like the other `/api/*` routes. The preference write
//! is additionally loopback-guarded (host-state write), matching the repo's
//! other host-state PUT/POST routes.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Query, State},
    Json,
};
use serde::Deserialize;

use crate::usage_analytics::{
    shared_service, TimeRange, UsageAnalyticsPreference, UsageAnalyticsPreferencesBatch,
    UsageAnalyticsResponse, UsageAnalyticsRoots,
};
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UsageAnalyticsQuery {
    /// `7d` | `30d` | `90d` | `all`; defaults to `30d`.
    #[serde(default)]
    pub range: Option<String>,
    /// Bypass the 60-second in-memory cache.
    #[serde(default)]
    pub force: Option<bool>,
}

fn host_sessions_dir(state: &AppState) -> Option<PathBuf> {
    let persistence_root = state
        .acp
        .persistence()
        .map(|persistence| persistence.root().to_path_buf());
    if persistence_root.is_some() {
        return persistence_root;
    }
    let app_data_dir = state
        .store
        .as_deref()
        .and_then(|store| store.path().parent().map(Path::to_path_buf))?;
    let desktop = app_data_dir.join("acp-sessions");
    if desktop.is_dir() {
        Some(desktop)
    } else {
        Some(app_data_dir.join("sessions"))
    }
}

fn host_app_data_dir(state: &AppState) -> Option<PathBuf> {
    if let Some(parent) = state
        .store
        .as_deref()
        .and_then(|store| store.path().parent())
    {
        return Some(parent.to_path_buf());
    }
    state
        .acp
        .persistence()
        .and_then(|persistence| persistence.root().parent().map(Path::to_path_buf))
}

fn analytics_roots(state: &AppState) -> UsageAnalyticsRoots {
    UsageAnalyticsRoots::for_host(host_sessions_dir(state), host_app_data_dir(state))
}

/// `GET /api/usage-analytics?range=...&force=false`.
pub async fn get_usage_analytics(
    State(state): State<AppState>,
    Query(query): Query<UsageAnalyticsQuery>,
) -> Json<IpcBody<UsageAnalyticsResponse>> {
    let range = match query.range.as_deref().map(str::trim).filter(|raw| !raw.is_empty()) {
        None => TimeRange::Days30,
        Some("7d") => TimeRange::Days7,
        Some("30d") => TimeRange::Days30,
        Some("90d") => TimeRange::Days90,
        Some("all") => TimeRange::All,
        Some(other) => {
            return Json(IpcBody::err(
                format!("Unsupported usage analytics range '{other}'"),
                "USAGE_ANALYTICS_INVALID_RANGE",
            ));
        }
    };
    let force = query.force.unwrap_or(false);
    let service = shared_service(analytics_roots(&state));
    match tokio::task::spawn_blocking(move || service.analytics(range, force)).await {
        Ok(response) => Json(IpcBody::ok(response)),
        Err(error) => {
            tracing::warn!(
                error = %error,
                "usage analytics aggregation task failed"
            );
            Json(IpcBody::err(
                "Usage analytics aggregation failed",
                "USAGE_ANALYTICS_FAILED",
            ))
        }
    }
}

/// `PUT /api/usage-analytics/preferences` — body
/// `{ accountId: string, includedInOverview: boolean }`.
pub async fn set_usage_analytics_preference(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<UsageAnalyticsPreference>> {
    if let Some(forbidden) = check_local_only::<UsageAnalyticsPreference>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api/usage-analytics/preferences",
    ) {
        return Json(forbidden);
    }
    let request: UsageAnalyticsPreference = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(
                error = %error,
                "usage analytics preference rejected a malformed body"
            );
            return Json(IpcBody::err(
                "Malformed usage analytics preference request",
                "USAGE_ANALYTICS_INVALID",
            ));
        }
    };
    let account_id = request.account_id.trim();
    if account_id.is_empty() {
        return Json(IpcBody::err(
            "accountId must not be empty",
            "USAGE_ANALYTICS_INVALID",
        ));
    }
    let roots = analytics_roots(&state);
    if roots.preferences_path.is_none() {
        return Json(IpcBody::err(
            "This host has no data directory for usage analytics preferences",
            "USAGE_ANALYTICS_UNAVAILABLE",
        ));
    }
    let service = shared_service(roots);
    match service.set_preference(account_id, request.included_in_overview) {
        Ok(preference) => Json(IpcBody::ok(preference)),
        Err(error) => {
            tracing::warn!(
                error = %error,
                account_id = %account_id,
                "usage analytics preference write failed"
            );
            Json(IpcBody::err(
                "Could not save the usage analytics preference",
                "USAGE_ANALYTICS_PREFERENCE_WRITE_FAILED",
            ))
        }
    }
}

/// `PUT /api/usage-analytics/preferences/batch` — body
/// `{ preferences: [{ accountId, includedInOverview }, ...] }`.
pub async fn set_usage_analytics_preferences(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<Vec<UsageAnalyticsPreference>>> {
    if let Some(forbidden) = check_local_only::<Vec<UsageAnalyticsPreference>>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api/usage-analytics/preferences/batch",
    ) {
        return Json(forbidden);
    }
    let request: UsageAnalyticsPreferencesBatch = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(
                error = %error,
                "usage analytics batch preference rejected a malformed body"
            );
            return Json(IpcBody::err(
                "Malformed usage analytics preference batch request",
                "USAGE_ANALYTICS_INVALID",
            ));
        }
    };
    if request.preferences.is_empty() {
        return Json(IpcBody::err(
            "preferences must not be empty",
            "USAGE_ANALYTICS_INVALID",
        ));
    }
    let mut cleaned = Vec::with_capacity(request.preferences.len());
    for preference in request.preferences {
        let account_id = preference.account_id.trim();
        if account_id.is_empty() {
            return Json(IpcBody::err(
                "accountId must not be empty",
                "USAGE_ANALYTICS_INVALID",
            ));
        }
        cleaned.push(UsageAnalyticsPreference {
            account_id: account_id.to_string(),
            included_in_overview: preference.included_in_overview,
        });
    }
    let roots = analytics_roots(&state);
    if roots.preferences_path.is_none() {
        return Json(IpcBody::err(
            "This host has no data directory for usage analytics preferences",
            "USAGE_ANALYTICS_UNAVAILABLE",
        ));
    }
    let service = shared_service(roots);
    match service.set_preferences(&cleaned) {
        Ok(saved) => Json(IpcBody::ok(saved)),
        Err(error) => {
            tracing::warn!(
                error = %error,
                accounts = cleaned.len(),
                "usage analytics batch preference write failed"
            );
            Json(IpcBody::err(
                "Could not save the usage analytics preferences",
                "USAGE_ANALYTICS_PREFERENCE_WRITE_FAILED",
            ))
        }
    }
}
