use std::time::Duration;

use serde_json::Value;

use super::{as_f64, field, get_json, QuotaBalance, QuotaReading};

pub const LABEL: &str = "DeepSeek";

pub(super) async fn fetch(
    client: &reqwest::Client,
    origin: &str,
    key: &str,
    timeout: Duration,
    now_ms: i64,
) -> Result<(QuotaReading, i64), String> {
    let value = get_json(client, &format!("{origin}/user/balance"), key, timeout).await?;
    Ok((parse(&value)?, now_ms))
}

pub fn parse(value: &Value) -> Result<QuotaReading, String> {
    let info = value
        .get("balance_infos")
        .and_then(Value::as_array)
        .and_then(|infos| infos.first())
        .unwrap_or(value);
    let amount = as_f64(field(
        info,
        &["total_balance", "totalBalance", "balance"],
    ))
    .or_else(|| as_f64(field(value, &["total_balance", "totalBalance", "balance"])))
    .ok_or_else(|| "DeepSeek balance response did not include total_balance".to_string())?;
    let currency = field(info, &["currency"])
        .and_then(Value::as_str)
        .or_else(|| field(value, &["currency"]).and_then(Value::as_str))
        .map(str::trim)
        .filter(|currency| !currency.is_empty())
        .unwrap_or("CNY")
        .to_string();
    Ok(QuotaReading {
        windows: None,
        balance: Some(QuotaBalance {
            amount,
            currency,
            detail: None,
        }),
    })
}
