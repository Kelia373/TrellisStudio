use std::time::Duration;

use serde_json::Value;

use super::{as_f64, field, get_json, QuotaBalance, QuotaReading};

pub const LABEL: &str = "Moonshot";

pub(super) async fn fetch(
    client: &reqwest::Client,
    origin: &str,
    key: &str,
    timeout: Duration,
    now_ms: i64,
) -> Result<(QuotaReading, i64), String> {
    let value = get_json(
        client,
        &format!("{origin}/v1/users/me/balance"),
        key,
        timeout,
    )
    .await?;
    Ok((parse(&value)?, now_ms))
}

pub fn parse(value: &Value) -> Result<QuotaReading, String> {
    let data = value.get("data").unwrap_or(value);
    let amount = as_f64(field(data, &["available_balance", "availableBalance"]))
        .or_else(|| {
            as_f64(field(
                value,
                &["available_balance", "availableBalance"],
            ))
        })
        .ok_or_else(|| "Moonshot balance response did not include available_balance".to_string())?;
    let currency = field(data, &["currency"])
        .or_else(|| field(value, &["currency"]))
        .and_then(Value::as_str)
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
