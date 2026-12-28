//! Silent balance fallback for API relays not matched by a named adapter.
//!
//! A generic OpenAI-compatible relay may expose either the OpenAI billing
//! pair (`/v1/dashboard/billing/subscription` + `/usage`) or the DeepSeek-like
//! `/user/balance`. Probe them with a short total budget; any 404, timeout,
//! malformed body or missing amount is simply `None` (the caller answers
//! `unsupported`, never a red error).

use std::time::{Duration, Instant};

use serde_json::Value;

use super::{as_f64, field, get_json, QuotaBalance, QuotaReading};

const SUBSCRIPTION_PATH: &str = "/v1/dashboard/billing/subscription";
const USAGE_PATH: &str = "/v1/dashboard/billing/usage";
const BALANCE_PATH: &str = "/user/balance";

async fn bounded_get(
    client: &reqwest::Client,
    url: &str,
    key: &str,
    deadline: Instant,
) -> Option<Value> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    get_json(client, url, key, remaining).await.ok()
}

pub(super) async fn fetch(
    client: &reqwest::Client,
    origin: &str,
    key: &str,
    timeout: Duration,
    now_ms: i64,
) -> Option<(QuotaReading, i64)> {
    let deadline = Instant::now() + timeout;
    if let Some(value) = bounded_get(
        client,
        &format!("{origin}{SUBSCRIPTION_PATH}"),
        key,
        deadline,
    )
    .await
    {
        if let Some(reading) = parse_subscription_direct(&value) {
            return Some((reading, now_ms));
        }
        if let Some((limit, currency)) = subscription_limit(&value) {
            let used = match bounded_get(client, &format!("{origin}{USAGE_PATH}"), key, deadline).await
            {
                Some(usage) => parse_usage(&usage).or_else(|| parse_usage(&value)),
                None => parse_usage(&value),
            };
            let remaining = (limit - used.unwrap_or(0.0)).max(0.0);
            let detail = used.map(|used| match (currency.as_str(), used) {
                ("USD", used) => format!("Used ${used:.2} of ${limit:.2} limit"),
                (_, used) => format!("Used {used:.2} of {limit:.2} limit"),
            });
            return Some((
                QuotaReading {
                    windows: None,
                    balance: Some(QuotaBalance {
                        amount: remaining,
                        currency,
                        detail,
                    }),
                },
                now_ms,
            ));
        }
    }
    if let Some(value) =
        bounded_get(client, &format!("{origin}{BALANCE_PATH}"), key, deadline).await
    {
        if let Some(reading) = parse_user_balance(&value) {
            return Some((reading, now_ms));
        }
    }
    None
}

fn scope(value: &Value) -> &Value {
    value
        .get("data")
        .filter(|data| data.is_object())
        .unwrap_or(value)
}

const BALANCE_KEYS: [&str; 8] = [
    "total_balance",
    "totalBalance",
    "balance",
    "available_balance",
    "availableBalance",
    "remaining",
    "limit_remaining",
    "remaining_balance",
];

fn parse_subscription_direct(value: &Value) -> Option<QuotaReading> {
    let data = scope(value);
    let amount = as_f64(field(data, &BALANCE_KEYS))
        .or_else(|| as_f64(field(value, &BALANCE_KEYS)))?;
    let currency = field(data, &["currency", "currencyCode", "currency_code"])
        .or_else(|| field(value, &["currency", "currencyCode", "currency_code"]))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|currency| !currency.is_empty())
        .unwrap_or("USD")
        .to_string();
    Some(QuotaReading {
        windows: None,
        balance: Some(QuotaBalance {
            amount,
            currency,
            detail: None,
        }),
    })
}

fn subscription_limit(value: &Value) -> Option<(f64, String)> {
    let data = scope(value);
    let limit = field(
        data,
        &[
            "hard_limit_usd",
            "hardLimitUsd",
            "soft_limit_usd",
            "softLimitUsd",
            "system_hard_limit_usd",
            "hard_limit",
            "soft_limit",
            "limit",
        ],
    )
    .and_then(Value::as_f64)
    .or_else(|| {
        field(
            value,
            &[
                "hard_limit_usd",
                "hardLimitUsd",
                "soft_limit_usd",
                "system_hard_limit_usd",
                "hard_limit",
                "soft_limit",
                "limit",
            ],
        )
        .and_then(Value::as_f64)
    })?;
    if !limit.is_finite() || limit < 0.0 {
        return None;
    }
    let currency = field(data, &["currency", "currencyCode"])
        .or_else(|| field(value, &["currency", "currencyCode"]))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|currency| !currency.is_empty())
        .unwrap_or("USD")
        .to_string();
    Some((limit, currency))
}

fn parse_usage(value: &Value) -> Option<f64> {
    let data = scope(value);
    let dollars = as_f64(field(
        data,
        &["total_usage_usd", "totalUsageUsd", "usage_usd", "usageUsd"],
    ))
    .or_else(|| {
        as_f64(field(
            value,
            &["total_usage_usd", "totalUsageUsd", "usage_usd", "usageUsd"],
        ))
    });
    if let Some(dollars) = dollars {
        return dollars.is_finite().then_some(dollars.max(0.0));
    }
    let cents = as_f64(field(data, &["total_usage", "totalUsage"]))
        .or_else(|| as_f64(field(value, &["total_usage", "totalUsage"])))?;
    cents.is_finite().then_some((cents / 100.0).max(0.0))
}

fn parse_user_balance(value: &Value) -> Option<QuotaReading> {
    let data = scope(value);
    let info = value
        .get("balance_infos")
        .or_else(|| data.get("balance_infos"))
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .unwrap_or(data);
    let amount = as_f64(field(info, &BALANCE_KEYS))
        .or_else(|| as_f64(field(data, &BALANCE_KEYS)))
        .or_else(|| as_f64(field(value, &BALANCE_KEYS)))?;
    let currency = field(info, &["currency", "currencyCode", "currency_code"])
        .or_else(|| field(data, &["currency", "currencyCode", "currency_code"]))
        .or_else(|| field(value, &["currency", "currencyCode", "currency_code"]))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|currency| !currency.is_empty())
        .unwrap_or("USD")
        .to_string();
    Some(QuotaReading {
        windows: None,
        balance: Some(QuotaBalance {
            amount,
            currency,
            detail: None,
        }),
    })
}
