mod deepseek;
mod generic;
mod minimax;
mod moonshot;
mod openrouter;
mod siliconflow;

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const QUOTA_TIMEOUT: Duration = Duration::from_secs(10);
/// Generic relay probes use a short timeout so an unknown endpoint never makes
/// the quota panel wait the full plan-adapter budget.
pub(super) const GENERIC_TIMEOUT: Duration = Duration::from_secs(4);

/// Status of one quota read. `unsupported` means the base URL is not one of
/// the known plan/balance providers and no network request was made.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum QuotaStatus {
    Ok,
    Unsupported,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum QuotaKind {
    Windows,
    Balance,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub label: String,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBalance {
    pub amount: f64,
    pub currency: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Unified quota model returned by `api_providers_fetch_quota` and
/// `POST /api-providers/quota`. Never carries an API key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiProviderQuota {
    pub status: QuotaStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<QuotaKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<QuotaWindow>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<QuotaBalance>,
    pub checked_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FetchApiProviderQuotaRequest {
    pub provider_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Adapter {
    MiniMax,
    DeepSeek,
    OpenRouter,
    Moonshot,
    SiliconFlow,
}

impl Adapter {
    fn for_host(host: &str) -> Option<Self> {
        let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
        match host.as_str() {
            "api.minimax.cn" | "api.minimaxi.com" | "api.minimax.io" | "www.minimaxi.com" => {
                Some(Self::MiniMax)
            }
            "api.deepseek.com" => Some(Self::DeepSeek),
            "openrouter.ai" => Some(Self::OpenRouter),
            "api.moonshot.cn" | "api.moonshot.ai" => Some(Self::Moonshot),
            "api.siliconflow.cn" => Some(Self::SiliconFlow),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::MiniMax => minimax::LABEL,
            Self::DeepSeek => deepseek::LABEL,
            Self::OpenRouter => openrouter::LABEL,
            Self::Moonshot => moonshot::LABEL,
            Self::SiliconFlow => siliconflow::LABEL,
        }
    }
}

#[derive(Debug, Default)]
pub(super) struct QuotaReading {
    pub windows: Option<Vec<QuotaWindow>>,
    pub balance: Option<QuotaBalance>,
}

impl QuotaReading {
    fn kind(&self) -> Option<QuotaKind> {
        if self.windows.as_ref().is_some_and(|windows| !windows.is_empty()) {
            Some(QuotaKind::Windows)
        } else if self.balance.is_some() {
            Some(QuotaKind::Balance)
        } else {
            None
        }
    }

    fn into_quota(self, label: &str, checked_at: i64) -> ApiProviderQuota {
        ApiProviderQuota {
            status: QuotaStatus::Ok,
            provider_label: Some(label.to_string()),
            kind: self.kind(),
            windows: self.windows.filter(|windows| !windows.is_empty()),
            balance: self.balance,
            checked_at,
            message: None,
        }
    }
}

/// Resolve a saved provider and fetch its plan/balance from the appropriate
/// endpoint. A provider with no stored key answers with a structured error,
/// never a transport failure.
pub async fn fetch_provider_quota(
    providers: &crate::acp::api_providers::ApiProviders<'_>,
    provider_id: &str,
) -> Result<ApiProviderQuota, crate::acp::api_providers::ApiProviderError> {
    let id = provider_id.trim();
    let config = providers
        .config_of(id)?
        .ok_or_else(|| crate::acp::api_providers::ApiProviderError::NotFound(id.to_string()))?;
    let key = providers.api_key_of(id)?.unwrap_or_default();
    Ok(fetch_quota(&config.base_url, &key).await)
}

/// Production 10s timeout; unsupported base URLs short-circuit before any
/// network work.
pub async fn fetch_quota(base_url: &str, key: &str) -> ApiProviderQuota {
    fetch_quota_with_timeout(base_url, key, QUOTA_TIMEOUT).await
}

pub async fn fetch_quota_with_timeout(
    base_url: &str,
    key: &str,
    timeout: Duration,
) -> ApiProviderQuota {
    let started = Instant::now();
    let now_ms = chrono::Utc::now().timestamp_millis();
    let elapsed = || {
        let elapsed = started.elapsed();
        now_ms + i64::try_from(elapsed.as_millis()).unwrap_or(0)
    };
    let parsed = match reqwest::Url::parse(base_url.trim()) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url,
        _ => {
            log::debug!("[quota] unsupported base URL shape (not http/https)");
            return unsupported_quota(now_ms);
        }
    };
    let Some(host) = parsed.host_str() else {
        log::debug!("[quota] unsupported base URL shape (missing host)");
        return unsupported_quota(now_ms);
    };
    if is_known_unsupported_quota_host(host) {
        // Alibaba Cloud Bailian / DashScope Token Plan has no public quota
        // endpoint wired here; answer unsupported with clear copy instead of
        // probing generic endpoints and surfacing a misleading failure.
        log::debug!("[quota] host={host} has no supported quota API");
        return unsupported_quota_with_message(now_ms, "该服务暂不支持自动查额度");
    }
    let mut origin = format!("{}://{}", parsed.scheme(), host);
    if let Some(port) = parsed.port() {
        origin.push_str(&format!(":{port}"));
    }
    let key = key.trim();
    let Some(adapter) = Adapter::for_host(host) else {
        // Any unknown endpoint may still be a relay exposing the common
        // OpenAI billing or `/user/balance` shapes. Probe silently with a
        // short timeout; every miss/404 is `unsupported`, never an error.
        if key.is_empty() {
            log::debug!("[quota] generic endpoint probe skipped: no api key");
            return unsupported_quota(now_ms);
        }
        let generic_timeout = timeout.min(GENERIC_TIMEOUT);
        let client = match quota_client(generic_timeout) {
            Ok(client) => client,
            Err(error) => {
                log::warn!(
                    "[quota] generic endpoint client unavailable message={}",
                    redact_key(&error, key)
                );
                return unsupported_quota(now_ms);
            }
        };
        return match generic::fetch(&client, &origin, key, generic_timeout, now_ms).await {
            Some((reading, at)) => {
                log::info!("[quota] generic endpoint matched status=ok");
                reading.into_quota("API account", at)
            }
            None => {
                log::debug!("[quota] generic endpoint probe unmatched");
                unsupported_quota(now_ms)
            }
        };
    };
    let label = adapter.label();
    if key.is_empty() {
        log::warn!("[quota] provider={label} missing api key");
        return error_quota(label, now_ms, "No API key is available for this provider.");
    }
    let client = match quota_client(timeout) {
        Ok(client) => client,
        Err(error) => {
            let message = redact_key(&error, key);
            log::warn!("[quota] provider={label} client unavailable message={message}");
            return error_quota(label, now_ms, &message);
        }
    };
    let result = match adapter {
        Adapter::MiniMax => {
            minimax::fetch(&client, &origin, key, timeout, now_ms).await
        }
        Adapter::DeepSeek => {
            deepseek::fetch(&client, &origin, key, timeout, now_ms).await
        }
        Adapter::OpenRouter => {
            openrouter::fetch(&client, &origin, key, timeout, now_ms).await
        }
        Adapter::Moonshot => {
            moonshot::fetch(&client, &origin, key, timeout, now_ms).await
        }
        Adapter::SiliconFlow => {
            siliconflow::fetch(&client, &origin, key, timeout, now_ms).await
        }
    };
    match result {
        Ok((reading, at)) => {
            let quota = reading.into_quota(label, at);
            log::info!(
                "[quota] provider={label} status=ok kind={:?} windows={} balance={} elapsed_ms={}",
                quota.kind,
                quota.windows.as_ref().map_or(0, Vec::len),
                quota.balance.is_some(),
                started.elapsed().as_millis()
            );
            quota
        }
        Err(error) => {
            let message = redact_key(&error, key);
            log::warn!(
                "[quota] provider={label} status=error message={message} elapsed_ms={}",
                started.elapsed().as_millis()
            );
            error_quota(label, elapsed(), &message)
        }
    }
}

fn is_known_unsupported_quota_host(host: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    host == "dashscope.aliyuncs.com"
        || host == "dashscope-intl.aliyuncs.com"
        || host == "bailian.aliyuncs.com"
        || host == "maas.aliyuncs.com"
        || host.starts_with("dashscope.")
        || host.starts_with("bailian.")
        || host.ends_with(".maas.aliyuncs.com")
        || host.ends_with(".dashscope.aliyuncs.com")
        || host.ends_with(".bailian.aliyuncs.com")
}

fn unsupported_quota(checked_at: i64) -> ApiProviderQuota {
    ApiProviderQuota {
        status: QuotaStatus::Unsupported,
        provider_label: None,
        kind: None,
        windows: None,
        balance: None,
        checked_at,
        message: None,
    }
}

fn unsupported_quota_with_message(checked_at: i64, message: &str) -> ApiProviderQuota {
    ApiProviderQuota {
        status: QuotaStatus::Unsupported,
        provider_label: None,
        kind: None,
        windows: None,
        balance: None,
        checked_at,
        message: Some(message.to_string()),
    }
}

fn error_quota(label: &str, checked_at: i64, message: &str) -> ApiProviderQuota {
    ApiProviderQuota {
        status: QuotaStatus::Error,
        provider_label: Some(label.to_string()),
        kind: None,
        windows: None,
        balance: None,
        checked_at,
        message: Some(message.to_string()),
    }
}

pub(super) fn redact_key(message: &str, key: &str) -> String {
    if key.is_empty() || !message.contains(key) {
        return message.to_string();
    }
    message.replace(key, "[redacted]")
}

pub(super) fn quota_client(timeout: Duration) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout);
    #[cfg(test)]
    {
        builder = builder.no_proxy();
    }
    #[cfg(not(test))]
    {
        if !has_env_proxy() {
            if let Some(proxy) = crate::process_util::read_windows_system_proxy() {
                let url = proxy
                    .https
                    .as_deref()
                    .or(proxy.http.as_deref())
                    .or(proxy.all.as_deref());
                if let Some(url) = url
                    .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
                {
                    if let Ok(proxy) = reqwest::Proxy::all(url) {
                        builder = builder.proxy(proxy);
                    }
                }
            }
        }
    }
    builder
        .build()
        .map_err(|error| format!("Could not prepare the quota connection: {error}"))
}

#[cfg(not(test))]
fn has_env_proxy() -> bool {
    std::env::vars_os().any(|(key, value)| {
        let key = key.to_string_lossy();
        let value = value.to_string_lossy();
        (key.eq_ignore_ascii_case("HTTP_PROXY")
            || key.eq_ignore_ascii_case("HTTPS_PROXY")
            || key.eq_ignore_ascii_case("ALL_PROXY"))
            && !value.trim().is_empty()
    })
}

pub(super) async fn get_json(
    client: &reqwest::Client,
    url: &str,
    key: &str,
    timeout: Duration,
) -> Result<Value, String> {
    let response = client
        .get(url)
        .bearer_auth(key)
        .timeout(timeout)
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                format!("Quota request timed out: {}", error.without_url())
            } else {
                format!("Could not reach the provider: {}", error.without_url())
            }
        })?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "Provider answered with HTTP {} {}",
            status.as_u16(),
            status.canonical_reason().unwrap_or("").trim()
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|_| "Provider answered with an unreadable quota payload".to_string())
}

pub(super) fn as_f64(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

pub(super) fn as_i64(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64().or_else(|| {
            number
                .as_f64()
                .filter(|value| value.is_finite())
                .map(|value| value.round() as i64)
        }),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    }
}

pub(super) fn normalize_timestamp(value: i64) -> i64 {
    // Tolerate seconds from older endpoints; current timestamps are ms.
    if value > 0 && value < 10_000_000_000 {
        value.saturating_mul(1000)
    } else {
        value
    }
}

pub(super) fn reset_text(value_ms: Option<i64>) -> Option<String> {
    let value_ms = value_ms?.max(0);
    if value_ms == 0 {
        return None;
    }
    let total_minutes = value_ms / 60_000;
    if total_minutes <= 0 {
        return Some("<1m".to_string());
    }
    let days = total_minutes / (24 * 60);
    let hours = (total_minutes % (24 * 60)) / 60;
    let minutes = total_minutes % 60;
    let mut parts = Vec::new();
    if days > 0 {
        parts.push(format!("{days}d"));
    }
    if hours > 0 {
        parts.push(format!("{hours}h"));
    }
    if minutes > 0 && days == 0 {
        parts.push(format!("{minutes}m"));
    }
    Some(parts.join(" "))
}

pub(super) fn percent(used: f64, total: f64) -> Option<f64> {
    if !used.is_finite() || !total.is_finite() || total <= 0.0 {
        return None;
    }
    Some(((used / total) * 100.0).clamp(0.0, 100.0))
}

pub(super) fn field<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| value.get(*name))
}

#[cfg(test)]
mod tests;
