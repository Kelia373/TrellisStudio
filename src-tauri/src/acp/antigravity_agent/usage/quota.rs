//! Direct Antigravity/Cloud Code quota read over the Account's official OAuth
//! credential: `loadCodeAssist` for the project/tier, then
//! `retrieveUserQuotaSummary` for the model-group windows. Uses the same
//! encrypted credential lifecycle and Windows system-proxy passthrough as the
//! rest of the host, and never logs a token.

use serde_json::{json, Value};

use super::report::{QuotaReport, VERIFY_ACCOUNT_MESSAGE};
use super::super::token::{self, AntigravityCredential, TokenError};
use crate::acp::antigravity_accounts::usage::AntigravityUsageWindow;
use crate::acp::cli_credential_lifecycle::{load_file, CliProvider};

const DAILY_CLOUD_CODE_BASE: &str = "https://daily-cloudcode-pa.googleapis.com";
const PROD_CLOUD_CODE_BASE: &str = "https://cloudcode-pa.googleapis.com";
const CLOUD_CODE_BASES: [&str; 2] = [DAILY_CLOUD_CODE_BASE, PROD_CLOUD_CODE_BASE];
const CLI_VERSION: &str = "1.5.18";
const CLI_BUILD: &str = "1030252320";
const SUBSCRIPTION_REQUIRED_MESSAGE: &str =
    "This account does not have an active Antigravity plan. Check the subscription in Antigravity, then check again.";

/// What one successful direct quota read concluded.
pub(crate) struct QuotaFetchSuccess {
    pub(crate) report: QuotaReport,
    /// Antigravity plan/tier name from `loadCodeAssist`, when present.
    pub(crate) plan: Option<String>,
}

/// Why the direct quota read could not finish.
#[derive(Debug)]
pub(crate) enum QuotaFetchError {
    /// The stored credential layout cannot use the direct API; try the legacy
    /// `/usage` agent path when the installed agent still supports it.
    LegacyFallback,
    SignedOut(String),
    Unavailable(String),
    Failed(String),
}

/// Info read from `loadCodeAssist`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LoadCodeAssistInfo {
    pub(crate) project: Option<String>,
    pub(crate) plan: Option<String>,
}

fn load_credential(account_id: &str) -> Option<AntigravityCredential> {
    for store_key in CliProvider::Antigravity.store_keys() {
        let Ok(Some(bytes)) = load_file(CliProvider::Antigravity, account_id, store_key) else {
            continue;
        };
        let Ok(contents) = std::str::from_utf8(&bytes) else {
            continue;
        };
        let Some(credential) = token::parse_credential(contents) else {
            continue;
        };
        if credential.can_fetch_quota() {
            return Some(credential);
        }
    }
    None
}

fn cloud_code_user_agent() -> String {
    let os = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(any(target_arch = "aarch64", target_arch = "arm")) {
        "arm64"
    } else {
        "amd64"
    };
    format!(
        "antigravity/cli/{CLI_VERSION} (aidev_client; os_type={os}; arch={arch}; cl={CLI_BUILD}; auth_method=consumer)"
    )
}

fn client_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "WINDOWS_AMD64"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "DARWIN_ARM64"
        } else {
            "DARWIN_AMD64"
        }
    } else if cfg!(target_arch = "aarch64") {
        "LINUX_ARM64"
    } else {
        "LINUX_AMD64"
    }
}

fn load_code_assist_body() -> Value {
    json!({
        "metadata": {
            "ideType": "ANTIGRAVITY",
            "ideVersion": CLI_VERSION,
            "pluginVersion": CLI_VERSION,
            "platform": client_platform(),
            "updateChannel": "stable",
            "ideName": "Antigravity CLI"
        }
    })
}

fn quota_summary_body(project: Option<&str>) -> Value {
    match project.filter(|project| !project.is_empty()) {
        Some(project) => json!({ "project": project }),
        None => json!({}),
    }
}

enum ApiReply {
    Success(Value),
    Error { status: u16, body: Option<Value> },
    Unreadable,
    Transport,
}

async fn post_cloud_code(
    client: &reqwest::Client,
    base: &str,
    method: &str,
    access_token: &str,
    body: &Value,
) -> ApiReply {
    let response = client
        .post(format!("{base}/v1internal:{method}"))
        .header(reqwest::header::USER_AGENT, cloud_code_user_agent())
        .bearer_auth(access_token)
        .json(body)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(_) => return ApiReply::Transport,
    };
    let status = response.status().as_u16();
    let text = response.text().await.ok();
    let body = text.and_then(|text| serde_json::from_str::<Value>(&text).ok());
    if (200..300).contains(&status) {
        match body {
            Some(body) => ApiReply::Success(body),
            None => ApiReply::Unreadable,
        }
    } else {
        ApiReply::Error { status, body }
    }
}

fn token_error_to_quota(error: TokenError, forced: bool) -> QuotaFetchError {
    match error {
        TokenError::MissingRefresh if forced => {
            QuotaFetchError::SignedOut("Antigravity asks this account to sign in again.".to_string())
        }
        TokenError::MissingRefresh => QuotaFetchError::LegacyFallback,
        TokenError::Rejected(400 | 401) => {
            QuotaFetchError::SignedOut("Antigravity asks this account to sign in again.".to_string())
        }
        TokenError::Rejected(status) => QuotaFetchError::Failed(format!(
            "Antigravity sign-in refresh answered HTTP {status}."
        )),
        TokenError::Network => QuotaFetchError::Failed(
            "Could not reach Google sign-in to refresh this Antigravity account.".to_string(),
        ),
        TokenError::Unreadable => {
            QuotaFetchError::Failed("Antigravity sign-in refresh sent an unreadable answer.".to_string())
        }
    }
}

async fn access_token(
    client: &reqwest::Client,
    credential: &AntigravityCredential,
    current: &mut Option<String>,
    force_refresh: bool,
) -> Result<String, QuotaFetchError> {
    if !force_refresh {
        if let Some(token) = current {
            return Ok(token.clone());
        }
    }
    let refreshed = if force_refresh {
        token::refresh_access_token(client, credential)
            .await
            .map(|refreshed| refreshed.access_token)
    } else {
        token::access_token(client, credential).await
    };
    match refreshed {
        Ok(token) => {
            *current = Some(token.clone());
            Ok(token)
        }
        Err(error) => Err(token_error_to_quota(error, force_refresh)),
    }
}

async fn post_with_auth_retry(
    client: &reqwest::Client,
    credential: &AntigravityCredential,
    base: &str,
    method: &str,
    body: &Value,
    current: &mut Option<String>,
) -> Result<ApiReply, QuotaFetchError> {
    let token = access_token(client, credential, current, false).await?;
    let reply = post_cloud_code(client, base, method, &token, body).await;
    if matches!(reply, ApiReply::Error { status: 401, .. }) {
        let token = access_token(client, credential, current, true).await?;
        return Ok(post_cloud_code(client, base, method, &token, body).await);
    }
    Ok(reply)
}

fn body_contains(body: Option<&Value>, needle: &str) -> bool {
    body.is_some_and(|body| body.to_string().contains(needle))
}

fn http_error(status: u16, body: Option<&Value>) -> QuotaFetchError {
    if body_contains(body, "VALIDATION_REQUIRED") {
        return QuotaFetchError::Unavailable(VERIFY_ACCOUNT_MESSAGE.to_string());
    }
    if body_contains(body, "SUBSCRIPTION_REQUIRED") {
        return QuotaFetchError::Unavailable(SUBSCRIPTION_REQUIRED_MESSAGE.to_string());
    }
    match status {
        401 => QuotaFetchError::SignedOut("Antigravity asks this account to sign in again.".to_string()),
        403 => QuotaFetchError::Unavailable(
            "Antigravity refused the quota read for this account (HTTP 403). Check that the account can use Antigravity, then check again."
                .to_string(),
        ),
        429 => QuotaFetchError::Failed(
            "Antigravity is rate limiting quota checks. Wait a moment, then check again.".to_string(),
        ),
        _ => QuotaFetchError::Failed(format!(
            "Antigravity quota request answered HTTP {status}."
        )),
    }
}

/// Read one Account's real model/group quota windows through the official
/// Cloud Code API. A stored login without usable OAuth refresh data asks the
/// caller to try the legacy `/usage` path.
pub(crate) async fn fetch_quota(account_id: &str) -> Result<QuotaFetchSuccess, QuotaFetchError> {
    let credential = load_credential(account_id).ok_or(QuotaFetchError::LegacyFallback)?;
    let client = token::http_client().map_err(QuotaFetchError::Failed)?;
    let mut current_access = None;
    let load_body = load_code_assist_body();

    let mut selected: Option<(&str, Value)> = None;
    let mut endpoint_missing = false;
    let mut last_status = None;
    let mut had_transport_error = false;
    for base in CLOUD_CODE_BASES {
        match post_with_auth_retry(
            &client,
            &credential,
            base,
            "loadCodeAssist",
            &load_body,
            &mut current_access,
        )
        .await?
        {
            ApiReply::Success(value) => {
                selected = Some((base, value));
                break;
            }
            ApiReply::Transport => {
                had_transport_error = true;
                continue;
            }
            ApiReply::Unreadable => {
                return Err(QuotaFetchError::Failed(
                    "Antigravity sent an unreadable quota answer.".to_string(),
                ));
            }
            ApiReply::Error { status: 401, .. } => {
                return Err(QuotaFetchError::SignedOut(
                    "Antigravity asks this account to sign in again.".to_string(),
                ));
            }
            ApiReply::Error { status, .. } if status == 404 || status == 405 => {
                endpoint_missing = true;
                last_status = Some(status);
                continue;
            }
            ApiReply::Error { status, .. } if status >= 500 => {
                last_status = Some(status);
                continue;
            }
            ApiReply::Error { status, body } => return Err(http_error(status, body.as_ref())),
        }
    }
    let Some((base, load_value)) = selected else {
        if endpoint_missing {
            return Err(QuotaFetchError::LegacyFallback);
        }
        return Err(if had_transport_error {
            QuotaFetchError::Failed(
                "Could not reach Antigravity to read the quota.".to_string(),
            )
        } else {
            http_error(last_status.unwrap_or(500), None)
        });
    };
    let info = parse_load_code_assist(&load_value);
    let summary_body = quota_summary_body(
        info.project
            .as_deref()
            .or(credential.project_id.as_deref()),
    );
    let summary = match post_with_auth_retry(
        &client,
        &credential,
        base,
        "retrieveUserQuotaSummary",
        &summary_body,
        &mut current_access,
    )
    .await?
    {
        ApiReply::Success(value) => value,
        ApiReply::Transport => {
            return Err(QuotaFetchError::Failed(
                "Could not reach Antigravity to read the quota.".to_string(),
            ));
        }
        ApiReply::Unreadable => {
            return Err(QuotaFetchError::Failed(
                "Antigravity sent an unreadable quota answer.".to_string(),
            ));
        }
        ApiReply::Error { status: 401, .. } => {
            return Err(QuotaFetchError::SignedOut(
                "Antigravity asks this account to sign in again.".to_string(),
            ));
        }
        ApiReply::Error { status, .. } if status == 404 || status == 405 => {
            return Err(QuotaFetchError::LegacyFallback);
        }
        ApiReply::Error { status, body } => return Err(http_error(status, body.as_ref())),
    };
    Ok(QuotaFetchSuccess {
        report: parse_quota_summary(&summary),
        plan: info.plan,
    })
}

/// Parse the project and plan name out of `loadCodeAssist`.
#[must_use]
pub(crate) fn parse_load_code_assist(value: &Value) -> LoadCodeAssistInfo {
    let project = text_field(
        value,
        &[
            "cloudaicompanionProject",
            "cloudaicompanion_project",
            "project",
        ],
    );
    let plan = value
        .get("paidTier")
        .or_else(|| value.get("paid_tier"))
        .and_then(|tier| text_field(tier, &["name", "displayName", "display_name"]))
        .or_else(|| {
            value
                .get("currentTier")
                .or_else(|| value.get("current_tier"))
                .and_then(|tier| text_field(tier, &["name", "displayName", "display_name"]))
        });
    LoadCodeAssistInfo { project, plan }
}

fn quota_root(value: &Value) -> &Value {
    let mut current = value;
    for _ in 0..4 {
        let next = current
            .get("quotaSummary")
            .filter(|value| value.is_object())
            .or_else(|| current.get("quota_summary").filter(|value| value.is_object()))
            .or_else(|| current.get("response").filter(|value| value.is_object()))
            .or_else(|| current.get("result").filter(|value| value.is_object()))
            .or_else(|| {
                current
                    .get("command")
                    .and_then(|command| command.get("data"))
                    .filter(|value| value.is_object())
            });
        match next {
            Some(next) => current = next,
            None => break,
        }
    }
    current
}

/// Parse a `retrieveUserQuotaSummary` response into the existing report shape.
/// Each group bucket becomes one `model` window with percent used and the
/// reset time; most-used windows come first.
#[must_use]
pub(crate) fn parse_quota_summary(value: &Value) -> QuotaReport {
    let root = quota_root(value);
    let mut windows = Vec::new();
    let mut notes = Vec::new();
    if let Some(groups) = root
        .get("groups")
        .or_else(|| root.get("quotaGroups"))
        .or_else(|| root.get("quota_groups"))
        .and_then(Value::as_array)
    {
        for group in groups {
            let group_name = text_field(group, &["displayName", "display_name", "name"]);
            if let Some(buckets) = group
                .get("buckets")
                .or_else(|| group.get("quotaBuckets"))
                .and_then(Value::as_array)
            {
                for bucket in buckets {
                    if let Some(window) = window_from_bucket(bucket, group_name.as_deref()) {
                        windows.push(window);
                    }
                }
            }
        }
    } else if let Some(buckets) = root.get("buckets").and_then(Value::as_array) {
        for bucket in buckets {
            if let Some(window) = window_from_bucket(bucket, None) {
                windows.push(window);
            }
        }
    }
    if windows.is_empty() {
        if notes.is_empty() {
            notes.push("Antigravity did not report any quota limits for this account.".to_string());
        }
        return QuotaReport::NoMeters(notes);
    }
    windows.sort_by(|a, b| b.percent.total_cmp(&a.percent));
    QuotaReport::Meters { windows, notes }
}

fn text_field(container: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = container.get(*key).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn number_field(container: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(value) = container.get(*key).and_then(Value::as_f64) {
            if value.is_finite() {
                return Some(value);
            }
        }
    }
    None
}

fn percent_used(bucket: &Value) -> Option<f64> {
    if let Some(used) = number_field(bucket, &["usedPercent", "used_percent"]) {
        return Some(used.clamp(0.0, 100.0));
    }
    if let Some(remaining) = number_field(
        bucket,
        &["remainingFraction", "remaining_fraction"],
    ) {
        let remaining = remaining.clamp(0.0, 1.0);
        return Some(((1.0 - remaining) * 100.0).clamp(0.0, 100.0));
    }
    let remaining_percent = number_field(
        bucket,
        &[
            "remainingPercent",
            "remaining_percent",
            "percentRemaining",
            "percent_remaining",
        ],
    )
    .or_else(|| number_field(bucket, &["remaining"]).map(|value| {
        // A bare `remaining` is a fraction in protojson; tolerate a percent
        // response from other compatible shapes.
        if value <= 1.0 {
            value * 100.0
        } else {
            value
        }
    }));
    remaining_percent.map(|remaining| (100.0 - remaining).clamp(0.0, 100.0))
}

fn bucket_label(bucket: &Value, window: Option<&str>) -> String {
    if let Some(label) = text_field(bucket, &["displayName", "display_name", "name"]) {
        return label;
    }
    if let Some(window) = window {
        let lower = window.to_ascii_lowercase();
        if lower == "weekly" {
            return "Weekly Limit Remaining".to_string();
        }
        if matches!(lower.as_str(), "5h" | "five_hour" | "fivehour") {
            return "Five Hour Limit Remaining".to_string();
        }
    }
    text_field(bucket, &["bucketId", "bucket_id", "window"])
        .unwrap_or_else(|| "Quota".to_string())
}

fn reset_time(bucket: &Value) -> Option<String> {
    let raw = text_field(
        bucket,
        &["resetTime", "reset_time", "resetsAt", "resets_at"],
    )?;
    chrono::DateTime::parse_from_rfc3339(&raw)
        .ok()
        .map(|time| {
            time.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        })
}

fn window_from_bucket(
    bucket: &Value,
    group: Option<&str>,
) -> Option<AntigravityUsageWindow> {
    let percent = percent_used(bucket)?;
    let window_name = text_field(bucket, &["window", "windowDuration", "window_duration"]);
    let label = match group {
        Some(group) => format!("{group} · {}", bucket_label(bucket, window_name.as_deref())),
        None => bucket_label(bucket, window_name.as_deref()),
    };
    Some(AntigravityUsageWindow {
        kind: "model".to_string(),
        label: label.clone(),
        model_id: label,
        percent,
        resets_at: reset_time(bucket),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::antigravity_accounts::usage::AntigravityUsageStatus;

    #[test]
    fn live_quota_summary_maps_groups_and_buckets_to_model_windows() {
        let response = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {
                            "bucketId": "gemini-weekly",
                            "displayName": "Weekly Limit Remaining",
                            "window": "weekly",
                            "resetTime": "2026-12-29T00:39:54Z",
                            "remainingFraction": 0.94688094
                        },
                        {
                            "bucketId": "gemini-5h",
                            "displayName": "Five Hour Limit Remaining",
                            "window": "5h",
                            "resetTime": "2026-12-22T13:03:31Z",
                            "remainingFraction": 0.8840977
                        }
                    ]
                },
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        {
                            "bucketId": "3p-weekly",
                            "displayName": "Weekly Limit Remaining",
                            "window": "weekly",
                            "resetTime": "2026-12-25T13:33:49Z",
                            "remainingFraction": 0.5
                        },
                        {
                            "bucketId": "3p-5h",
                            "displayName": "Five Hour Limit Remaining",
                            "window": "5h",
                            "remainingFraction": 1
                        }
                    ]
                }
            ]
        });
        let QuotaReport::Meters { windows, notes } = parse_quota_summary(&response) else {
            panic!("expected meters");
        };
        assert!(notes.is_empty());
        assert_eq!(windows.len(), 4);
        // Most used first: Claude/GPT weekly 50% -> Gemini 5h ~11.59% ->
        // Gemini weekly ~5.31% -> Claude/GPT 5h 0%.
        assert_eq!(
            windows[0].label,
            "Claude and GPT models · Weekly Limit Remaining"
        );
        assert!((windows[0].percent - 50.0).abs() < 1e-9);
        assert_eq!(
            windows[0].resets_at.as_deref(),
            Some("2026-12-25T13:33:49Z")
        );
        assert_eq!(windows[1].label, "Gemini Models · Five Hour Limit Remaining");
        assert!((windows[1].percent - (1.0 - 0.8840977) * 100.0).abs() < 1e-9);
        assert_eq!(windows[2].label, "Gemini Models · Weekly Limit Remaining");
        assert!((windows[2].percent - (1.0 - 0.94688094) * 100.0).abs() < 1e-9);
        assert_eq!(
            windows[3].label,
            "Claude and GPT models · Five Hour Limit Remaining"
        );
        assert_eq!(windows[3].percent, 0.0);
        assert_eq!(windows[3].resets_at, None);
        let usage = QuotaReport::Meters {
            windows,
            notes,
        }
        .into_usage("work", 1_700_000_000_000);
        assert_eq!(usage.status, AntigravityUsageStatus::Ok);
        assert_eq!(usage.checked_at, 1_700_000_000_000);
        assert_eq!(usage.message, None);
    }

    #[test]
    fn alternate_response_shapes_and_snake_case_fields_work() {
        let response = json!({
            "command": {
                "data": {
                    "groups": [{
                        "display_name": "Gemini Models",
                        "buckets": [{
                            "bucket_id": "gemini-5h",
                            "window": "5h",
                            "remaining_fraction": 0.25,
                            "reset_time": "2026-12-22T13:03:31+00:00"
                        }]
                    }]
                }
            }
        });
        let QuotaReport::Meters { windows, .. } = parse_quota_summary(&response) else {
            panic!("expected meters");
        };
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "Gemini Models · Five Hour Limit Remaining");
        assert!(windows[0].percent > 74.999 && windows[0].percent < 75.001);
        assert_eq!(
            windows[0].resets_at.as_deref(),
            Some("2026-12-22T13:03:31Z")
        );
    }

    #[test]
    fn direct_buckets_and_percent_fields_are_supported_but_bad_percent_is_ignored() {
        let response = json!({
            "buckets": [
                { "displayName": "Daily", "remainingPercent": 60 },
                { "displayName": "Broken", "remainingFraction": "not-a-number" }
            ]
        });
        let QuotaReport::Meters { windows, .. } = parse_quota_summary(&response) else {
            panic!("expected meters");
        };
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "Daily");
        assert_eq!(windows[0].percent, 40.0);
    }

    #[test]
    fn an_empty_or_unknown_summary_is_unavailable() {
        assert_eq!(
            parse_quota_summary(&json!({})),
            QuotaReport::NoMeters(vec![
                "Antigravity did not report any quota limits for this account.".to_string()
            ])
        );
        assert!(matches!(
            parse_quota_summary(&json!({ "groups": [] })),
            QuotaReport::NoMeters(_)
        ));
    }

    #[test]
    fn load_code_assist_reads_project_and_paid_plan() {
        let live = json!({
            "currentTier": { "id": "free-tier", "name": "Antigravity" },
            "paidTier": { "id": "g1-pro-tier", "name": "Google AI Pro" },
            "cloudaicompanionProject": "aicode-consumers"
        });
        assert_eq!(
            parse_load_code_assist(&live),
            LoadCodeAssistInfo {
                project: Some("aicode-consumers".to_string()),
                plan: Some("Google AI Pro".to_string()),
            }
        );
        assert_eq!(quota_summary_body(Some("aicode-consumers")), json!({"project":"aicode-consumers"}));
        assert_eq!(quota_summary_body(None), json!({}));
    }

    #[test]
    fn prior_validation_and_subscription_errors_map_to_readable_messages() {
        let validation = json!({
            "error": { "code": 403, "status": "PERMISSION_DENIED",
                "details": [{ "reason": "VALIDATION_REQUIRED" }] }
        });
        match http_error(403, Some(&validation)) {
            QuotaFetchError::Unavailable(message) => {
                assert_eq!(message, VERIFY_ACCOUNT_MESSAGE);
            }
            _ => panic!("expected unavailable"),
        }
        let subscription = json!({
            "error": { "code": 403, "status": "PERMISSION_DENIED",
                "details": [{ "reason": "SUBSCRIPTION_REQUIRED" }] }
        });
        match http_error(403, Some(&subscription)) {
            QuotaFetchError::Unavailable(message) => {
                assert_eq!(message, SUBSCRIPTION_REQUIRED_MESSAGE);
            }
            _ => panic!("expected unavailable"),
        }
    }
}
