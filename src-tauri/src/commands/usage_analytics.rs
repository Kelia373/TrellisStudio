//! Tauri transports for the settings usage analytics service.
//!
//! The capability of record is `/api/usage-analytics`
//! (`web::usage_analytics_api`); these commands run the same
//! [`crate::usage_analytics`] service against the desktop host's roots so the
//! renderer reaches real JSON without a server round-trip.

use std::path::{Path, PathBuf};

use tauri::State;

use crate::commands::{HostHistoryStore, IpcResult};
use crate::remote::SharedLiveData;
use crate::usage_analytics::{
    shared_service, TimeRange, UsageAnalyticsPreference, UsageAnalyticsResponse,
    UsageAnalyticsRoots,
};

fn parse_range(raw: Option<&str>) -> Result<TimeRange, String> {
    match raw.map(str::trim).filter(|raw| !raw.is_empty()) {
        None => Ok(TimeRange::Days30),
        Some(value) => TimeRange::parse(value)
            .ok_or_else(|| format!("Unsupported usage analytics range '{value}'")),
    }
}

fn desktop_roots(sessions_dir: Option<PathBuf>, app_data_dir: &Path) -> UsageAnalyticsRoots {
    let sessions_dir = sessions_dir.or_else(|| {
        let desktop = app_data_dir.join("acp-sessions");
        if desktop.is_dir() {
            Some(desktop)
        } else {
            Some(app_data_dir.join("sessions"))
        }
    });
    UsageAnalyticsRoots::for_host(sessions_dir, Some(app_data_dir.to_path_buf()))
}

fn analytics_roots(history: &HostHistoryStore, data: &SharedLiveData) -> UsageAnalyticsRoots {
    let sessions_dir = history.0.as_ref().map(|p| p.root().to_path_buf());
    desktop_roots(sessions_dir, &data.data_dir)
}

/// `GET /api/usage-analytics?range=...&force=false` desktop twin.
#[tauri::command]
pub async fn usage_analytics_get(
    history: State<'_, HostHistoryStore>,
    data: State<'_, SharedLiveData>,
    range: Option<String>,
    force: Option<bool>,
) -> Result<IpcResult<UsageAnalyticsResponse>, String> {
    let range = match parse_range(range.as_deref()) {
        Ok(range) => range,
        Err(error) => return Ok(IpcResult::error(error, "USAGE_ANALYTICS_INVALID_RANGE")),
    };
    let service = shared_service(analytics_roots(&history, &data));
    let force = force.unwrap_or(false);
    match tokio::task::spawn_blocking(move || service.analytics(range, force)).await {
        Ok(response) => Ok(IpcResult::success(response)),
        Err(error) => {
            log::warn!("[usage-analytics] aggregation task failed on desktop: {error}");
            Ok(IpcResult::error(
                "Usage analytics aggregation failed",
                "USAGE_ANALYTICS_FAILED",
            ))
        }
    }
}

/// `PUT /api/usage-analytics/preferences` desktop twin.
#[tauri::command]
pub async fn usage_analytics_set_preference(
    history: State<'_, HostHistoryStore>,
    data: State<'_, SharedLiveData>,
    account_id: String,
    included_in_overview: bool,
) -> Result<IpcResult<UsageAnalyticsPreference>, String> {
    let account_id = account_id.trim();
    if account_id.is_empty() {
        return Ok(IpcResult::error(
            "accountId must not be empty",
            "USAGE_ANALYTICS_INVALID",
        ));
    }
    let roots = analytics_roots(&history, &data);
    if roots.preferences_path.is_none() {
        return Ok(IpcResult::error(
            "This host has no data directory for usage analytics preferences",
            "USAGE_ANALYTICS_UNAVAILABLE",
        ));
    }
    let service = shared_service(roots);
    match service.set_preference(account_id, included_in_overview) {
        Ok(preference) => Ok(IpcResult::success(preference)),
        Err(error) => {
            log::warn!(
                "[usage-analytics] preference write failed on desktop account={account_id}: {error}"
            );
            Ok(IpcResult::error(
                "Could not save the usage analytics preference",
                "USAGE_ANALYTICS_PREFERENCE_WRITE_FAILED",
            ))
        }
    }
}

/// `PUT /api/usage-analytics/preferences/batch` desktop twin.
#[tauri::command]
pub async fn usage_analytics_set_preferences(
    history: State<'_, HostHistoryStore>,
    data: State<'_, SharedLiveData>,
    preferences: Vec<UsageAnalyticsPreference>,
) -> Result<IpcResult<Vec<UsageAnalyticsPreference>>, String> {
    if preferences.is_empty() {
        return Ok(IpcResult::error(
            "preferences must not be empty",
            "USAGE_ANALYTICS_INVALID",
        ));
    }
    let mut cleaned = Vec::with_capacity(preferences.len());
    for preference in preferences {
        let account_id = preference.account_id.trim();
        if account_id.is_empty() {
            return Ok(IpcResult::error(
                "accountId must not be empty",
                "USAGE_ANALYTICS_INVALID",
            ));
        }
        cleaned.push(UsageAnalyticsPreference {
            account_id: account_id.to_string(),
            included_in_overview: preference.included_in_overview,
        });
    }
    let roots = analytics_roots(&history, &data);
    if roots.preferences_path.is_none() {
        return Ok(IpcResult::error(
            "This host has no data directory for usage analytics preferences",
            "USAGE_ANALYTICS_UNAVAILABLE",
        ));
    }
    let service = shared_service(roots);
    match service.set_preferences(&cleaned) {
        Ok(saved) => Ok(IpcResult::success(saved)),
        Err(error) => {
            log::warn!(
                "[usage-analytics] batch preference write failed on desktop ({} account(s)): {error}",
                cleaned.len()
            );
            Ok(IpcResult::error(
                "Could not save the usage analytics preferences",
                "USAGE_ANALYTICS_PREFERENCE_WRITE_FAILED",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_range_defaults_and_rejects_unknown_values() {
        assert_eq!(parse_range(None), Ok(TimeRange::Days30));
        assert_eq!(parse_range(Some("  ")), Ok(TimeRange::Days30));
        assert_eq!(parse_range(Some("7d")), Ok(TimeRange::Days7));
        assert_eq!(parse_range(Some("all")), Ok(TimeRange::All));
        assert_eq!(
            parse_range(Some("1y")),
            Err("Unsupported usage analytics range '1y'".to_string())
        );
    }

    #[test]
    fn desktop_roots_prefer_the_persistence_root_and_fall_back_to_app_data() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = dir.path();
        let acp_sessions = app_data.join("acp-sessions");
        std::fs::create_dir_all(&acp_sessions).unwrap();
        let roots = desktop_roots(None, app_data);
        assert_eq!(roots.sessions_dir.as_deref(), Some(acp_sessions.as_path()));
        assert_eq!(
            roots.preferences_path.as_deref(),
            Some(app_data.join("usage-analytics.json").as_path())
        );

        let explicit = app_data.join("custom-sessions");
        let roots = desktop_roots(Some(explicit.clone()), app_data);
        assert_eq!(roots.sessions_dir.as_deref(), Some(explicit.as_path()));
    }
}
