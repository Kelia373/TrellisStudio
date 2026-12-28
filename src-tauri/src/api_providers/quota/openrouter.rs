use std::time::Duration;

use serde_json::Value;

use super::{as_f64, field, get_json, percent, QuotaBalance, QuotaReading, QuotaWindow};

pub const LABEL: &str = "OpenRouter";

pub(super) async fn fetch(
    client: &reqwest::Client,
    origin: &str,
    key: &str,
    timeout: Duration,
    now_ms: i64,
) -> Result<(QuotaReading, i64), String> {
    let value = get_json(client, &format!("{origin}/api/v1/key"), key, timeout).await?;
    Ok((parse(&value)?, now_ms))
}

pub fn parse(value: &Value) -> Result<QuotaReading, String> {
    let data = value.get("data").unwrap_or(value);
    let limit = as_f64(field(data, &["limit"]));
    let remaining = as_f64(field(data, &["limit_remaining", "limitRemaining"]));
    let usage = as_f64(field(data, &["usage"]));
    if limit.is_none() && remaining.is_none() && usage.is_none() {
        return Err("OpenRouter key response did not include usage or limits".to_string());
    }
    let mut windows = Vec::new();
    if let Some(total) = limit.filter(|total| *total > 0.0) {
        let used = usage.or_else(|| remaining.map(|remaining| total - remaining));
        if let Some(used_percent) = used.and_then(|used| percent(used, total)) {
            let reset_hint = data
                .get("limit_reset")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string);
            windows.push(QuotaWindow {
                label: "Credits".to_string(),
                used_percent,
                resets_at: None,
                reset_text: reset_hint,
            });
        }
    }
    let amount = remaining
        .or(match (limit, usage) {
            (Some(limit), Some(usage)) => Some(limit - usage),
            _ => None,
        })
        .unwrap_or(0.0)
        .max(0.0);
    let detail = match (usage, limit) {
        (Some(usage), Some(limit)) => Some(format!("Used ${usage:.2} of ${limit:.2} limit")),
        (Some(usage), None) => Some(format!("Used ${usage:.2}")),
        (None, Some(limit)) => Some(format!("Limit ${limit:.2}")),
        (None, None) => None,
    };
    let balance = (remaining.is_some() || limit.is_some() || usage.is_some()).then_some(QuotaBalance {
        amount,
        currency: "USD".to_string(),
        detail,
    });
    Ok(QuotaReading { windows: Some(windows), balance })
}
