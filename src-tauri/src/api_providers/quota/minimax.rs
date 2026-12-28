use std::time::Duration;

use serde_json::Value;

use super::{
    as_f64, as_i64, field, get_json, normalize_timestamp, percent, redact_key, reset_text,
    QuotaReading, QuotaWindow,
};

pub const LABEL: &str = "MiniMax Coding Plan";

const PRIMARY_PATH: &str = "/v1/token_plan/remains";
const FALLBACK_PATH: &str = "/v1/api/openplatform/coding_plan/remains";

pub(super) async fn fetch(
    client: &reqwest::Client,
    origin: &str,
    key: &str,
    timeout: Duration,
    now_ms: i64,
) -> Result<(QuotaReading, i64), String> {
    let candidates = candidate_urls(origin);
    let mut failures = Vec::new();
    let mut diagnostic_value: Option<Value> = None;
    for url in &candidates {
        let value = match get_json(client, url, key, timeout).await {
            Ok(value) => value,
            Err(error) => {
                let error = redact_key(&error, key);
                log::debug!(
                    "[quota] minimax candidate path={} http_error={error}",
                    candidate_path(url)
                );
                failures.push(format!("{}: {error}", candidate_path(url)));
                continue;
            }
        };
        diagnostic_value = Some(value.clone());
        match parse(&value, now_ms) {
            Ok(reading) => {
                log::debug!(
                    "[quota] minimax candidate path={} status=ok windows={}",
                    candidate_path(url),
                    reading.windows.as_ref().map_or(0, Vec::len)
                );
                return Ok((reading, now_ms));
            }
            Err(error) => {
                let error = redact_key(&error, key);
                log::debug!(
                    "[quota] minimax candidate path={} parse_error={error}",
                    candidate_path(url)
                );
                failures.push(format!("{}: {error}", candidate_path(url)));
            }
        }
    }
    let (keys, base_code, base_msg) = diagnostic_value
        .as_ref()
        .map(diagnostic_summary)
        .unwrap_or_else(|| (Vec::new(), None, None));
    let keys = redact_key(&keys.join(","), key);
    let base_code = redact_key(base_code.as_deref().unwrap_or("none"), key);
    let base_msg = redact_key(&truncate_field(base_msg.as_deref().unwrap_or("none"), 160), key);
    log::warn!(
        "[quota] minimax failed candidates={} top_level_keys=[{}] base_resp.status_code={} base_resp.status_msg={}",
        candidates.len(),
        keys,
        base_code,
        base_msg
    );
    Err(format!("MiniMax quota failed ({})", failures.join("; ")))
}

/// Candidate order kept for diagnostics: the public mainland host route first
/// for official domestic origins, then the origin's token-plan and openplatform
/// routes. Non-official origins (relays/test gateways) never send the key to
/// `www.minimaxi.com`.
pub(super) fn candidate_urls(origin: &str) -> Vec<String> {
    let public = fallback_url(origin);
    let origin_fallback = format!("{origin}{FALLBACK_PATH}");
    let mut urls = Vec::new();
    if public != origin_fallback {
        urls.push(public);
    }
    urls.push(format!("{origin}{PRIMARY_PATH}"));
    urls.push(origin_fallback);
    urls
}

fn candidate_path(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .map(|url| url.path().to_string())
        .unwrap_or_else(|| "quota route".to_string())
}

fn diagnostic_summary(value: &Value) -> (Vec<String>, Option<String>, Option<String>) {
    let Some(object) = value.as_object() else {
        return (Vec::new(), None, None);
    };
    let keys = object.keys().take(40).cloned().collect::<Vec<_>>();
    let base = object
        .get("base_resp")
        .and_then(Value::as_object)
        .or_else(|| {
            object
                .get("data")
                .and_then(|data| data.get("base_resp"))
                .and_then(Value::as_object)
        });
    let scalar = |name: &str| {
        base.and_then(|base| base.get(name)).map(|value| match value {
            Value::String(text) => text.clone(),
            Value::Number(number) => number.to_string(),
            Value::Bool(flag) => flag.to_string(),
            Value::Null => "null".to_string(),
            _ => "non-scalar".to_string(),
        })
    };
    (
        keys,
        scalar("status_code").or_else(|| scalar("statusCode")),
        scalar("status_msg").or_else(|| scalar("statusMsg")),
    )
}

fn truncate_field(value: &str, max_chars: usize) -> String {
    let cleaned = value.replace(['\r', '\n'], " ");
    if cleaned.chars().count() <= max_chars {
        cleaned
    } else {
        let mut out = cleaned.chars().take(max_chars).collect::<String>();
        out.push('…');
        out
    }
}

/// MiniMax's primary hosts fall back to the public `www.minimaxi.com` route;
/// other hosts (including local test gateways) keep the same origin.
pub(super) fn fallback_url(origin: &str) -> String {
    let host = reqwest::Url::parse(origin)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()));
    match host.as_deref() {
        Some("api.minimax.cn" | "api.minimaxi.com") => {
            format!("https://www.minimaxi.com{FALLBACK_PATH}")
        }
        _ => format!("{origin}{FALLBACK_PATH}"),
    }
}

/// A percent field may be a number (`12.5`) or a quoted percent (`"0%"`).
fn percentage(value: Option<&Value>) -> Option<f64> {
    let raw = match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text
            .trim()
            .trim_end_matches('%')
            .trim()
            .parse::<f64>()
            .ok(),
        _ => None,
    }?;
    raw.is_finite().then_some(raw.clamp(0.0, 100.0))
}

pub fn parse(value: &Value, now_ms: i64) -> Result<QuotaReading, String> {
    let entries = value
        .get("model_remains")
        .and_then(Value::as_array)
        .or_else(|| {
            value
                .get("data")
                .and_then(|data| data.get("model_remains"))
                .and_then(Value::as_array)
        })
        .ok_or_else(|| "MiniMax quota response did not include model_remains".to_string())?;
    let interval_percent_keys = [
        "current_interval_used_percent",
        "interval_used_percent",
        "current_interval_used_percentage",
    ];
    let weekly_percent_keys = [
        "current_weekly_used_percent",
        "current_week_used_percent",
        "week_used_percent",
        "current_weekly_used_percentage",
    ];
    let interval_remaining_percent_keys = [
        "current_interval_remaining_percent",
        "interval_remaining_percent",
    ];
    let weekly_remaining_percent_keys = [
        "current_weekly_remaining_percent",
        "week_remaining_percent",
    ];
    let entry = entries
        .iter()
        .find(|entry| {
            entry_fields(entry, &["current_interval_total_count", "interval_total_count"])
                .is_some()
                || entry_fields(entry, &["current_week_total_count", "week_total_count"]).is_some()
                || entry_fields(entry, &interval_percent_keys).is_some()
                || entry_fields(entry, &weekly_percent_keys).is_some()
                || entry_fields(entry, &interval_remaining_percent_keys).is_some()
                || entry_fields(entry, &weekly_remaining_percent_keys).is_some()
        })
        .or_else(|| entries.first())
        .ok_or_else(|| "MiniMax quota response had no model entries".to_string())?;

    let mut windows = Vec::new();
    if let Some(window) = build_window(
        entry,
        "5-hour",
        &interval_percent_keys,
        &interval_remaining_percent_keys,
        &["current_interval_total_count", "interval_total_count"],
        &["current_interval_usage_count", "interval_usage_count"],
        &[
            "current_interval_remaining_count",
            "current_interval_remain_count",
        ],
        &["end_time", "interval_end_time"],
        &["remains_time", "remaining_time"],
        now_ms,
    ) {
        windows.push(window);
    }
    if let Some(window) = build_window(
        entry,
        "Weekly",
        &weekly_percent_keys,
        &weekly_remaining_percent_keys,
        &["current_week_total_count", "week_total_count"],
        &["current_week_usage_count", "week_usage_count"],
        &["current_week_remaining_count", "current_week_remain_count"],
        &["weekly_end_time", "week_end_time"],
        &["weekly_remains_time", "weekly_remaining_time"],
        now_ms,
    ) {
        windows.push(window);
    }
    if windows.is_empty() {
        return Err("MiniMax quota response did not include usage counts".to_string());
    }
    Ok(QuotaReading {
        windows: Some(windows),
        balance: None,
    })
}

fn entry_fields<'a>(entry: &'a Value, names: &[&str]) -> Option<&'a Value> {
    field(entry, names).filter(|value| !value.is_null())
}

#[allow(clippy::too_many_arguments)]
fn build_window(
    entry: &Value,
    label: &str,
    percent_keys: &[&str],
    remaining_percent_keys: &[&str],
    total_keys: &[&str],
    usage_keys: &[&str],
    remaining_keys: &[&str],
    end_keys: &[&str],
    remains_keys: &[&str],
    now_ms: i64,
) -> Option<QuotaWindow> {
    let used_percent = match percentage(entry_fields(entry, percent_keys)) {
        Some(explicit) => explicit,
        None => match percentage(entry_fields(entry, remaining_percent_keys)) {
            Some(remaining) => (100.0 - remaining).clamp(0.0, 100.0),
            None => {
                let total = as_f64(entry_fields(entry, total_keys))?;
                let usage = as_f64(entry_fields(entry, usage_keys));
                let remaining = as_f64(entry_fields(entry, remaining_keys));
                let used = remaining.map(|remaining| total - remaining).or(usage)?;
                percent(used, total)?
            }
        },
    };
    let resets_at = as_i64(entry_fields(entry, end_keys))
        .map(normalize_timestamp)
        .filter(|timestamp| *timestamp > 0);
    let remains_ms = as_i64(entry_fields(entry, remains_keys)).map(|raw| {
        // The MiniMax remains_time field is milliseconds on current hosts;
        // tolerate a seconds-shaped value from older gateways.
        if (0..=7 * 24 * 3600).contains(&raw) {
            raw.saturating_mul(1000)
        } else {
            raw
        }
    });
    let countdown = if resets_at.is_some_and(|resets_at| resets_at > now_ms) {
        resets_at.map(|resets_at| resets_at - now_ms)
    } else {
        None
    }
    .or(remains_ms);
    Some(QuotaWindow {
        label: label.to_string(),
        used_percent,
        resets_at,
        reset_text: reset_text(countdown),
    })
}
