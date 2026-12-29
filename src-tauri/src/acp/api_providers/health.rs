//! `POST /api-providers/check-health`: a cheap liveness handshake against a
//! provider endpoint, checking that the base URL and key actually connect.
//!
//! The probe is the same model-list request discovery uses:
//!
//! - OpenAI-compatible: `GET <baseUrl>/models` with `Authorization: Bearer`.
//! - Anthropic: `GET <baseUrl>/v1/models` with `x-api-key` and
//!   `anthropic-version: 2023-06-01`.
//!
//! A failure is a normal result, not an exception: 401s, unreachable hosts and
//! timeouts all produce `{ ok: false, ..., message }` so the dialog can show a
//! verdict. The key is never echoed into a reply, a message, or a log line.

use std::fmt;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::discover::{models_url, parse_models, DiscoverError};
use super::store::{self, ApiProviderConfig, ApiProviderKind};
use super::{ApiProviderError, ApiProviders};

/// A health probe longer than this is a hang, not a slow provider.
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(10);

/// How the dialog asks for a health verdict: either a saved provider
/// (`providerId`, saved key read from the vault when `apiKey` is absent) or a
/// not-yet-saved one (`kind`, `baseUrl`, `apiKey`).
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CheckApiProviderHealthRequest {
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub kind: Option<ApiProviderKind>,
    #[serde(default)]
    pub base_url: Option<String>,
    /// Used once for this handshake; never stored, never logged.
    #[serde(default)]
    pub api_key: Option<String>,
    /// Try the URL-implied protocol first and fall back to the other dialect
    /// when the first one is not the endpoint (404/405) or rejects the key.
    #[serde(default)]
    pub auto_detect: bool,
}

impl fmt::Debug for CheckApiProviderHealthRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CheckApiProviderHealthRequest")
            .field("providerId", &self.provider_id)
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("autoDetect", &self.auto_detect)
            .finish()
    }
}

/// The structured verdict a health handshake returns. Never carries the key or
/// the provider's body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiProviderHealth {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    /// Number of model ids parsed from a 2xx answer, when it was a model list.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_count: Option<usize>,
    /// The real model ids parsed from the same `/models` answer.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    /// The protocol that actually answered successfully, when detected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_kind: Option<ApiProviderKind>,
    pub message: String,
}

/// The resolved endpoint + credential a probe should use.
#[derive(Clone)]
pub struct HealthTarget {
    pub kind: ApiProviderKind,
    pub base_url: String,
    pub api_key: Option<String>,
    pub auto_detect: bool,
}

impl fmt::Debug for HealthTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HealthTarget")
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
            .field("autoDetect", &self.auto_detect)
            .finish()
    }
}

impl ApiProviders<'_> {
    /// Resolve the probe target. A saved provider's stored key is used when
    /// the request does not carry a fresh one (an edit dialog left the key
    /// field blank).
    pub fn resolve_health_target(
        &self,
        request: &CheckApiProviderHealthRequest,
    ) -> Result<HealthTarget, ApiProviderError> {
        let provider_id = request
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let stored: Option<ApiProviderConfig> = match provider_id {
            Some(id) => Some(
                self.config_of(id)?
                    .ok_or_else(|| ApiProviderError::NotFound(id.to_string()))?,
            ),
            None => None,
        };
        let base_url = request
            .base_url
            .as_deref()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .map(str::to_string)
            .or_else(|| stored.as_ref().map(|c| c.base_url.clone()))
            .ok_or_else(|| {
                ApiProviderError::Invalid("a base URL is required for a health check".into())
            })?;
        let kind = match request.kind.or_else(|| stored.as_ref().map(|c| c.kind)) {
            Some(kind) => kind,
            None if request.auto_detect => preferred_kind(&base_url),
            None => {
                return Err(ApiProviderError::Invalid(
                    "choose a provider, or send its API and base URL".into(),
                ))
            }
        };
        let sent_key = request
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string);
        let api_key = match sent_key {
            Some(key) => Some(key),
            None => match provider_id {
                Some(id) => {
                    if let Some(stored) = stored.as_ref() {
                        if !same_origin(&stored.base_url, &base_url) {
                            return Err(ApiProviderError::Invalid(
                                "the base URL origin changed; enter the API key again instead of reusing the saved key"
                                    .into(),
                            ));
                        }
                    }
                    self.api_key_of(id)?
                }
                None => None,
            },
        };
        Ok(HealthTarget {
            kind,
            base_url,
            api_key,
            auto_detect: request.auto_detect,
        })
    }

    /// Resolve and probe a provider. A missing key is a structured `ok:false`,
    /// not a transport error. A successful handshake for a saved provider with
    /// an empty model list persists the discovered ids back onto that provider.
    pub async fn check_health(
        &self,
        request: CheckApiProviderHealthRequest,
    ) -> Result<ApiProviderHealth, ApiProviderError> {
        let target = self.resolve_health_target(&request)?;
        let health = probe_target(&target).await;
        self.persist_discovered_models(&request, &health)?;
        Ok(health)
    }

    /// Save the handshake's discovered model ids back to the provider when the
    /// request names a stored provider whose persisted model list is still
    /// empty. A non-empty list is never overwritten.
    pub fn persist_discovered_models(
        &self,
        request: &CheckApiProviderHealthRequest,
        health: &ApiProviderHealth,
    ) -> Result<bool, ApiProviderError> {
        if !health.ok || health.models.is_empty() {
            return Ok(false);
        }
        let Some(id) = request
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return Ok(false);
        };
        let Some(mut config) = self.config_of(id)? else {
            return Ok(false);
        };
        if !config.models.is_empty() {
            return Ok(false);
        }
        config.models = health.models.clone();
        if config.default_model.is_none() {
            config.default_model = config.models.first().cloned();
        }
        store::upsert(self.store, config)?;
        log::info!(
            "[api-providers] persisted {} discovered model(s) for provider {id}",
            health.models.len()
        );
        Ok(true)
    }
}

/// Probe with the production 10-second timeout.
pub async fn check_health(kind: ApiProviderKind, base_url: &str, key: &str) -> ApiProviderHealth {
    check_health_with_timeout(kind, base_url, key, HEALTH_TIMEOUT).await
}

/// Probe a resolved target, honoring its auto-detect flag.
pub async fn probe_target(target: &HealthTarget) -> ApiProviderHealth {
    let key = target.api_key.as_deref().unwrap_or("");
    if target.auto_detect {
        check_health_auto_detect_with_timeout(&target.base_url, key, HEALTH_TIMEOUT).await
    } else {
        check_health(target.kind, &target.base_url, key).await
    }
}

/// The protocol a base URL most likely speaks: Anthropic for `/anthropic`
/// paths and `api.anthropic.com`, OpenAI-compatible for everything else.
#[must_use]
pub fn preferred_kind(base_url: &str) -> ApiProviderKind {
    let lower = base_url.trim().to_ascii_lowercase();
    if lower.contains("/anthropic") || lower.contains("api.anthropic.com") {
        ApiProviderKind::Anthropic
    } else {
        ApiProviderKind::OpenAiCompatible
    }
}

/// Auto-detect the protocol: probe the URL-implied dialect first; when the
/// host answers but rejects that dialect, try the other one before giving up.
pub async fn check_health_auto_detect_with_timeout(
    base_url: &str,
    key: &str,
    timeout: Duration,
) -> ApiProviderHealth {
    let first = preferred_kind(base_url);
    let first_result = check_health_with_timeout(first, base_url, key, timeout).await;
    // A transport failure proves the host is unreachable, so trying the other
    // dialect cannot help. A reachable-but-unconfirmed answer (for example a
    // 200 HTML page) is not confirmation of this protocol: try the other one.
    let first_confirmed = first_result.detected_kind.is_some();
    if first_confirmed || first_result.status_code.is_none() {
        return first_result;
    }
    let second = match first {
        ApiProviderKind::Anthropic => ApiProviderKind::OpenAiCompatible,
        ApiProviderKind::OpenAiCompatible => ApiProviderKind::Anthropic,
    };
    let second_result = check_health_with_timeout(second, base_url, key, timeout).await;
    if second_result.detected_kind.is_some() || (second_result.ok && !first_result.ok) {
        second_result
    } else {
        first_result
    }
}

fn failed_health(status_code: Option<u16>, latency_ms: u64, message: String) -> ApiProviderHealth {
    ApiProviderHealth {
        ok: false,
        latency_ms,
        status_code,
        model_count: None,
        models: Vec::new(),
        detected_kind: None,
        message,
    }
}

/// Probe with an explicit timeout (the tests use a short one).
pub async fn check_health_with_timeout(
    kind: ApiProviderKind,
    base_url: &str,
    key: &str,
    timeout: Duration,
) -> ApiProviderHealth {
    let started = Instant::now();
    let elapsed = || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let key = key.trim();
    if key.is_empty() {
        return failed_health(
            None,
            0,
            "No API key is available for this health check.".to_string(),
        );
    }
    let url = match models_url(kind, base_url) {
        Ok(url) => url,
        Err(error) => {
            return failed_health(None, elapsed(), redact_key(&error.to_string(), key));
        }
    };
    let client = match health_client(timeout) {
        Ok(client) => client,
        Err(message) => {
            return failed_health(None, elapsed(), redact_key(&message, key));
        }
    };
    let request = match kind {
        ApiProviderKind::OpenAiCompatible => client.get(&url).bearer_auth(key),
        ApiProviderKind::Anthropic => client
            .get(&url)
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01"),
    };
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            return failed_health(
                None,
                elapsed(),
                redact_key(&transport_message(error, timeout), key),
            );
        }
    };
    let status = response.status();
    let status_code = Some(status.as_u16());
    if !status.is_success() {
        if matches!(status.as_u16(), 404 | 405) {
            return probe_messages_fallback(
                kind,
                base_url,
                key,
                &client,
                started,
                timeout,
                status.as_u16(),
            )
            .await;
        }
        return failed_health(
            status_code,
            elapsed(),
            redact_key(&status_message(status), key),
        );
    }
    let latency_ms = elapsed();
    let body = response.text().await.ok();
    let value = body
        .as_deref()
        .and_then(|text| serde_json::from_str::<Value>(text).ok());
    let confirmed = value
        .as_ref()
        .is_some_and(|value| recognized_protocol_body(kind, value));
    if !confirmed {
        let message = format!(
            "Endpoint reachable (HTTP {}), but the response was not a recognized {} JSON payload; protocol not confirmed.",
            status.as_u16(),
            kind.slug()
        );
        return ApiProviderHealth {
            ok: true,
            latency_ms,
            status_code,
            model_count: None,
            models: Vec::new(),
            detected_kind: None,
            message: redact_key(&message, key),
        };
    }
    let models = value.as_ref().and_then(|value| parse_models(value).ok());
    let model_count = models.as_ref().map(Vec::len);
    let models = models.unwrap_or_default();
    let message = match model_count {
        Some(count) => format!(
            "Connection succeeded (HTTP {}, {count} model{}).",
            status.as_u16(),
            if count == 1 { "" } else { "s" }
        ),
        None => format!("Connection succeeded (HTTP {}).", status.as_u16()),
    };
    ApiProviderHealth {
        ok: true,
        latency_ms,
        status_code,
        model_count,
        models,
        detected_kind: Some(kind),
        message: redact_key(&message, key),
    }
}

/// Whether a JSON body looks like the declared dialect's wire protocol rather
/// than an arbitrary 200 HTML/text response. Only a recognized body confirms
/// the protocol and may trigger an automatic protocol switch.
fn recognized_protocol_body(kind: ApiProviderKind, value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    let has_error = object
        .get("error")
        .is_some_and(|error| error.is_object() || error.is_string());
    let has_list = |key: &str| object.get(key).is_some_and(Value::is_array);
    match kind {
        ApiProviderKind::OpenAiCompatible => {
            has_list("data")
                || has_list("models")
                || has_list("choices")
                || has_error
                || object
                    .get("object")
                    .and_then(Value::as_str)
                    .is_some_and(|object| {
                        object.starts_with("list") || object.starts_with("chat.completion")
                    })
        }
        ApiProviderKind::Anthropic => {
            object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| matches!(kind, "error" | "message" | "model" | "list"))
                || has_list("data")
                || has_list("models")
                || has_error
                || (has_list("content") && object.get("role").is_some())
        }
    }
}

fn status_message(status: reqwest::StatusCode) -> String {
    format!(
        "Provider answered with HTTP {} {}. Check the base URL and API key.",
        status.as_u16(),
        status.canonical_reason().unwrap_or("")
    )
    .trim()
    .to_string()
}

fn transport_message(error: reqwest::Error, timeout: Duration) -> String {
    let timed_out = error.is_timeout();
    let detail = error.without_url().to_string();
    if timed_out {
        format!("Health check timed out after {timeout:?}: {detail}")
    } else {
        format!("Could not reach the provider: {detail}")
    }
}

/// The message endpoint used when a provider does not expose a model list.
fn messages_url(kind: ApiProviderKind, base_url: &str) -> Result<String, DiscoverError> {
    let base = base_url.trim().trim_end_matches('/');
    if !(base.starts_with("https://") || base.starts_with("http://")) {
        return Err(DiscoverError::BadUrl(
            "a base URL starts with http:// or https://".to_string(),
        ));
    }
    Ok(match kind {
        ApiProviderKind::OpenAiCompatible => format!("{base}/chat/completions"),
        ApiProviderKind::Anthropic if base.ends_with("/v1") => format!("{base}/messages"),
        ApiProviderKind::Anthropic => format!("{base}/v1/messages"),
    })
}

/// When `GET .../models` answers 404/405, some Anthropic-compatible (and a few
/// OpenAI-compatible) services still implement the message endpoint. Probe it
/// with one tiny request so a missing model list is not reported as a missing
/// endpoint. Auth failures stay failures; 2xx / 400 / 422 mean the endpoint
/// exists and the key passed authentication.
async fn probe_messages_fallback(
    kind: ApiProviderKind,
    base_url: &str,
    key: &str,
    client: &reqwest::Client,
    started: Instant,
    timeout: Duration,
    models_status: u16,
) -> ApiProviderHealth {
    let elapsed = || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let url = match messages_url(kind, base_url) {
        Ok(url) => url,
        Err(error) => {
            return failed_health(
                None,
                elapsed(),
                redact_key(
                    &format!(
                        "The model-list endpoint answered HTTP {models_status}, and the message endpoint URL is invalid: {error}"
                    ),
                    key,
                ),
            );
        }
    };
    let body = match kind {
        ApiProviderKind::Anthropic => serde_json::json!({
            "model": "claude-3-5-haiku-latest",
            "max_tokens": 1,
            "messages": [{ "role": "user", "content": "ping" }]
        }),
        ApiProviderKind::OpenAiCompatible => serde_json::json!({
            "model": "gpt-4o-mini",
            "max_tokens": 1,
            "messages": [{ "role": "user", "content": "ping" }]
        }),
    };
    let request = match kind {
        ApiProviderKind::OpenAiCompatible => client.post(&url).bearer_auth(key).json(&body),
        ApiProviderKind::Anthropic => client
            .post(&url)
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01")
            .json(&body),
    };
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            return failed_health(
                None,
                elapsed(),
                redact_key(&transport_message(error, timeout), key),
            );
        }
    };
    let status = response.status();
    let code = status.as_u16();
    if status.is_success() || matches!(code, 400 | 422) {
        let body = response.text().await.ok();
        let value = body
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text).ok());
        let confirmed = value
            .as_ref()
            .is_some_and(|value| recognized_protocol_body(kind, value));
        let reason = status.canonical_reason().unwrap_or("");
        let detail = if reason.is_empty() {
            format!("HTTP {code}")
        } else {
            format!("HTTP {code} {reason}")
        };
        if !confirmed {
            return ApiProviderHealth {
                ok: true,
                latency_ms: elapsed(),
                status_code: Some(code),
                model_count: None,
                models: Vec::new(),
                detected_kind: None,
                message: redact_key(
                    &format!(
                        "Endpoint reachable ({detail}), but the response was not a recognized {} JSON payload; protocol not confirmed.",
                        kind.slug()
                    ),
                    key,
                ),
            };
        }
        return ApiProviderHealth {
            ok: true,
            latency_ms: elapsed(),
            status_code: Some(code),
            model_count: None,
            models: Vec::new(),
            detected_kind: Some(kind),
            message: redact_key(
                &format!(
                    "Endpoint reachable ({detail}), but this service does not expose a model list; enter the model ID manually."
                ),
                key,
            ),
        };
    }
    let message = match code {
        401 => format!(
            "Authentication failed (HTTP 401 {}). Check the API key.",
            status.canonical_reason().unwrap_or("Unauthorized")
        ),
        403 => format!(
            "Access denied (HTTP 403 {}). This key lacks permission for this endpoint.",
            status.canonical_reason().unwrap_or("Forbidden")
        ),
        404 => format!(
            "Endpoint not found (HTTP 404 {}). Check the base URL and protocol.",
            status.canonical_reason().unwrap_or("Not Found")
        ),
        _ => status_message(status),
    };
    failed_health(Some(code), elapsed(), redact_key(&message, key))
}

/// Whether two base URLs share the same origin (scheme + host + port). A
/// stored key belongs to the origin it was saved for and must never be sent
/// cross-origin just because the provider id stayed the same.
pub(super) fn same_origin(a: &str, b: &str) -> bool {
    let origin = |value: &str| {
        url::Url::parse(value.trim()).ok().map(|url| {
            (
                url.scheme().to_ascii_lowercase(),
                url.host_str().map(str::to_ascii_lowercase),
                url.port_or_known_default(),
            )
        })
    };
    match (origin(a), origin(b)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Never let the key reach a message even if an upstream error echoed it.
fn redact_key(message: &str, key: &str) -> String {
    if key.is_empty() || !message.contains(key) {
        return message.to_string();
    }
    message.replace(key, "[redacted]")
}

fn health_client(timeout: Duration) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout);
    #[cfg(test)]
    {
        // Local listeners in tests must not be intercepted by ambient proxies.
        builder = builder.no_proxy();
    }
    #[cfg(not(test))]
    {
        // Explicit proxy environment variables keep winning (reqwest reads
        // them by default); when none are set and the Windows system proxy is
        // on, attach its HTTP(S) endpoint like the other host HTTP clients.
        if !has_env_proxy() {
            if let Some(proxy) = crate::process_util::read_windows_system_proxy() {
                let url = proxy
                    .https
                    .as_deref()
                    .or(proxy.http.as_deref())
                    .or(proxy.all.as_deref());
                if let Some(url) =
                    url.filter(|url| url.starts_with("http://") || url.starts_with("https://"))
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
        .map_err(|error| format!("Could not prepare the health-check connection: {error}"))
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
