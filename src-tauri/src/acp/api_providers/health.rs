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

use super::discover::{models_url, parse_models};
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
}

impl fmt::Debug for CheckApiProviderHealthRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CheckApiProviderHealthRequest")
            .field("providerId", &self.provider_id)
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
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
    pub message: String,
}

/// The resolved endpoint + credential a probe should use.
#[derive(Clone)]
pub struct HealthTarget {
    pub kind: ApiProviderKind,
    pub base_url: String,
    pub api_key: Option<String>,
}

impl fmt::Debug for HealthTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HealthTarget")
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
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
        let kind = match request.kind.or_else(|| stored.as_ref().map(|c| c.kind)) {
            Some(kind) => kind,
            None => {
                return Err(ApiProviderError::Invalid(
                    "choose a provider, or send its API and base URL".into(),
                ))
            }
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
        let sent_key = request
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string);
        let api_key = match sent_key {
            Some(key) => Some(key),
            None => match provider_id {
                Some(id) => self.api_key_of(id)?,
                None => None,
            },
        };
        Ok(HealthTarget {
            kind,
            base_url,
            api_key,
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
        let health = check_health(
            target.kind,
            &target.base_url,
            target.api_key.as_deref().unwrap_or(""),
        )
        .await;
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
pub async fn check_health(
    kind: ApiProviderKind,
    base_url: &str,
    key: &str,
) -> ApiProviderHealth {
    check_health_with_timeout(kind, base_url, key, HEALTH_TIMEOUT).await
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
        return ApiProviderHealth {
            ok: false,
            latency_ms: 0,
            status_code: None,
            model_count: None,
            models: Vec::new(),
            message: "No API key is available for this health check.".to_string(),
        };
    }
    let url = match models_url(kind, base_url) {
        Ok(url) => url,
        Err(error) => {
            return ApiProviderHealth {
                ok: false,
                latency_ms: elapsed(),
                status_code: None,
                model_count: None,
                models: Vec::new(),
                message: redact_key(&error.to_string(), key),
            }
        }
    };
    let client = match health_client(timeout) {
        Ok(client) => client,
        Err(message) => {
            return ApiProviderHealth {
                ok: false,
                latency_ms: elapsed(),
                status_code: None,
                model_count: None,
                models: Vec::new(),
                message: redact_key(&message, key),
            }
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
            let timed_out = error.is_timeout();
            let detail = error.without_url().to_string();
            let message = if timed_out {
                format!("Health check timed out after {timeout:?}: {detail}")
            } else {
                format!("Could not reach the provider: {detail}")
            };
            return ApiProviderHealth {
                ok: false,
                latency_ms: elapsed(),
                status_code: None,
                model_count: None,
                models: Vec::new(),
                message: redact_key(&message, key),
            };
        }
    };
    let status = response.status();
    let status_code = Some(status.as_u16());
    let latency_ms = elapsed();
    if !status.is_success() {
        return ApiProviderHealth {
            ok: false,
            latency_ms,
            status_code,
            model_count: None,
            models: Vec::new(),
            message: redact_key(
                format!(
                    "Provider answered with HTTP {} {}. Check the base URL and API key.",
                    status.as_u16(),
                    status.canonical_reason().unwrap_or("")
                )
                .trim(),
                key,
            ),
        };
    }
    let models = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|value| parse_models(&value).ok());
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
        message: redact_key(&message, key),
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
