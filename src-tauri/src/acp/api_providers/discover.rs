//! `POST /api-providers/discover-models`: ask a provider which models it
//! serves, so the panel does not make the user type model ids from memory.
//!
//! Two dialects, two shapes of the same call:
//!
//! - OpenAI-compatible: `GET <baseUrl>/models` with `Authorization: Bearer`.
//! - Anthropic: `GET <baseUrl>/v1/models` with `x-api-key` and
//!   `anthropic-version: 2023-06-01`.
//!
//! Both answer `{ "data": [ { "id": "…" }, … ] }`; a proxy sometimes answers
//! `{ "models": [ … ] }` instead, so both are read. The key is used and then
//! dropped: it is never logged, and the request body's `Debug` redacts it.

use std::fmt;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::store::ApiProviderKind;

/// A model list request longer than this is a hang, not a slow provider.
pub const DISCOVER_TIMEOUT: Duration = Duration::from_secs(10);

/// Ask a provider for the models it serves.
///
/// Names cover both the saved-provider shape (`providerId`, key from the
/// vault) and the not-yet-saved shape (`kind`, `baseUrl`, `apiKey`).
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverModelsRequest {
    #[serde(default)]
    pub provider_id: Option<String>,
    /// Required with `baseUrl` when `providerId` is absent.
    #[serde(default)]
    pub kind: Option<ApiProviderKind>,
    #[serde(default)]
    pub base_url: Option<String>,
    /// Used once and never stored; redacted in `Debug`.
    #[serde(default)]
    pub api_key: Option<String>,
}

/// The one request body here that may carry a key.
impl fmt::Debug for DiscoverModelsRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiscoverModelsRequest")
            .field("providerId", &self.provider_id)
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
pub struct DiscoveredModels {
    pub models: Vec<String>,
}

/// Why a model list could not be read. The code is the wire code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoverError {
    /// The request named a provider that is not saved on this host.
    NotFound(String),
    /// The request named neither a provider nor a dialect + base URL.
    MissingBaseUrl,
    /// The named provider has no stored key and none was sent.
    KeyMissing(String),
    /// A URL that cannot be one of the two dialects' endpoints.
    BadUrl(String),
    /// The provider answered with a status this host reports as-is.
    Status(u16),
    /// The provider answered, but not with a model list.
    Unreadable,
    /// The request itself failed (DNS, TLS, timeout).
    Request(String),
}

impl DiscoverError {
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "API_PROVIDER_NOT_FOUND",
            Self::MissingBaseUrl => "API_PROVIDER_BASE_URL_REQUIRED",
            Self::KeyMissing(_) => "API_PROVIDER_KEY_MISSING",
            Self::BadUrl(_) => "API_PROVIDER_BAD_URL",
            Self::Status(_) => "API_PROVIDER_DISCOVER_STATUS",
            Self::Unreadable => "API_PROVIDER_DISCOVER_UNREADABLE",
            Self::Request(_) => "API_PROVIDER_DISCOVER_FAILED",
        }
    }
}

impl fmt::Display for DiscoverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "API provider {id} was not found"),
            Self::MissingBaseUrl => {
                write!(f, "choose a provider, or send its API and base URL")
            }
            Self::KeyMissing(id) => {
                write!(f, "provider {id} has no key yet; save one before discovering")
            }
            Self::BadUrl(detail) => write!(f, "the base URL cannot be used: {detail}"),
            Self::Status(status) => write!(f, "the provider answered with status {status}"),
            Self::Unreadable => write!(f, "the provider did not answer with a model list"),
            Self::Request(detail) => write!(f, "the request failed: {detail}"),
        }
    }
}

impl std::error::Error for DiscoverError {}

/// The endpoint, dialect and key to probe for a discovery request. The key is
/// redacted from `Debug` so it can never leak through a log line.
pub struct DiscoverTarget {
    pub kind: ApiProviderKind,
    pub base_url: String,
    pub api_key: String,
}

impl fmt::Debug for DiscoverTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiscoverTarget")
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("apiKey", &"<redacted>")
            .finish()
    }
}

/// The single resolution every transport uses for `discover-models`: a saved
/// `providerId` reads its config and vault key; an unsaved draft carries
/// `kind`, `baseUrl` and `apiKey` directly. Tauri commands and `/api-providers`
/// both call this so their validation and wire codes cannot drift.
pub fn resolve_discover_target(
    providers: Option<&super::ApiProviders<'_>>,
    request: &DiscoverModelsRequest,
) -> Result<DiscoverTarget, DiscoverError> {
    if let Some(id) = request
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        let Some(providers) = providers else {
            return Err(DiscoverError::NotFound(id.to_string()));
        };
        let config = providers
            .config_of(id)
            .map_err(|_| DiscoverError::NotFound(id.to_string()))?
            .ok_or_else(|| DiscoverError::NotFound(id.to_string()))?;
        let api_key = providers
            .api_key_of(id)
            .map_err(|_| DiscoverError::KeyMissing(id.to_string()))?
            .ok_or_else(|| DiscoverError::KeyMissing(id.to_string()))?;
        return Ok(DiscoverTarget {
            kind: config.kind,
            base_url: config.base_url,
            api_key,
        });
    }
    let Some(kind) = request.kind else {
        return Err(DiscoverError::MissingBaseUrl);
    };
    let Some(base_url) = request
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(str::to_string)
    else {
        return Err(DiscoverError::MissingBaseUrl);
    };
    let Some(api_key) = request
        .api_key
        .as_deref()
        .filter(|key| !key.is_empty())
        .map(str::to_string)
    else {
        return Err(DiscoverError::KeyMissing("(unsaved)".to_string()));
    };
    Ok(DiscoverTarget {
        kind,
        base_url,
        api_key,
    })
}

/// The endpoint for `kind`, from the base URL a user typed.
pub fn models_url(kind: ApiProviderKind, base_url: &str) -> Result<String, DiscoverError> {
    let base = base_url.trim().trim_end_matches('/');
    if !(base.starts_with("https://") || base.starts_with("http://")) {
        return Err(DiscoverError::BadUrl(
            "a base URL starts with http:// or https://".to_string(),
        ));
    }
    Ok(match kind {
        ApiProviderKind::OpenAiCompatible => format!("{base}/models"),
        // The documented path is `<base>/v1/models`; a base that already ends
        // in `/v1` (a common proxy form) must not become `/v1/v1/models`.
        ApiProviderKind::Anthropic => {
            if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            }
        }
    })
}

/// The model ids in a provider's answer, deduplicated and sorted.
///
/// Reads `data[].id` (both dialects) and `models[].id`/`models[]` strings (a
/// proxy's shorthand). Anything else is a model list this host cannot use.
pub fn parse_models(value: &Value) -> Result<Vec<String>, DiscoverError> {
    let mut ids: Vec<String> = Vec::new();
    if let Some(entries) = value.get("data").and_then(Value::as_array) {
        collect_entries(entries, &mut ids);
    }
    if let Some(entries) = value.get("models").and_then(Value::as_array) {
        collect_entries(entries, &mut ids);
    }
    if ids.is_empty() {
        return Err(DiscoverError::Unreadable);
    }
    ids.sort();
    ids.dedup();
    Ok(ids)
}

fn collect_entries(entries: &[Value], ids: &mut Vec<String>) {
    for entry in entries {
        let id = match entry {
            Value::String(id) => Some(id.as_str()),
            other => other
                .get("id")
                .and_then(Value::as_str)
                .or_else(|| other.get("name").and_then(Value::as_str)),
        };
        if let Some(id) = id.map(str::trim).filter(|id| !id.is_empty()) {
            ids.push(id.to_string());
        }
    }
}

/// Ask the provider. `key` is used for this request only.
pub async fn fetch_models(
    kind: ApiProviderKind,
    base_url: &str,
    key: &str,
) -> Result<Vec<String>, DiscoverError> {
    let url = models_url(kind, base_url)?;
    let client = reqwest::Client::builder()
        .timeout(DISCOVER_TIMEOUT)
        .build()
        .map_err(|error| DiscoverError::Request(error.to_string()))?;
    let request = match kind {
        ApiProviderKind::OpenAiCompatible => client.get(&url).bearer_auth(key),
        ApiProviderKind::Anthropic => client
            .get(&url)
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01"),
    };
    let response = request
        .send()
        .await
        .map_err(|error| DiscoverError::Request(error.to_string()))?;
    let status = response.status();
    if !status.is_success() {
        return Err(DiscoverError::Status(status.as_u16()));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| DiscoverError::Unreadable)?;
    parse_models(&value)
}
