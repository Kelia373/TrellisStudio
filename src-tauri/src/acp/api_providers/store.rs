//! The provider list on disk: `shared/lww/acp/api-providers`, in the renderer's
//! `{ _version, data }` envelope, written only by the host.
//!
//! The list holds no credential. A key lives in the shared vault under
//! `provider:<id>:api_key`; this file names the endpoint and the models.

use serde::{Deserialize, Serialize};

use super::ApiProviderError;
use crate::web::store::{unix_ms, WebStore};

/// Host store key of the API provider list.
pub const STORE_KEY: &str = "shared/lww/acp/api-providers";

/// `_version` of the renderer's stored-value envelope.
const STORED_VALUE_VERSION: u64 = 1;

/// The endpoint's dialect. OpenCode takes both; neither is proxied here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ApiProviderKind {
    OpenAiCompatible,
    Anthropic,
}

impl ApiProviderKind {
    /// The name OpenCode's config uses for this dialect.
    #[must_use]
    pub fn opencode_npm(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "@ai-sdk/openai-compatible",
            Self::Anthropic => "@ai-sdk/anthropic",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiProviderConfig {
    pub id: String,
    pub name: String,
    pub kind: ApiProviderKind,
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default = "enabled_by_default")]
    pub enabled: bool,
}

fn enabled_by_default() -> bool {
    true
}

/// A config as a reply shows it: the endpoint and whether a key is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiProviderView {
    #[serde(flatten)]
    pub config: ApiProviderConfig,
    pub has_api_key: bool,
}

/// The stored list; a missing or unreadable envelope is empty.
pub(super) fn read(store: &WebStore) -> Result<Vec<ApiProviderConfig>, ApiProviderError> {
    let Some(value) = store.peek(STORE_KEY)? else {
        return Ok(Vec::new());
    };
    Ok(value
        .get("data")
        .and_then(|data| serde_json::from_value::<Vec<ApiProviderConfig>>(data.clone()).ok())
        .unwrap_or_default())
}

/// Add `config`, or replace the entry with its id, under one lock.
pub(super) fn upsert(
    store: &WebStore,
    config: ApiProviderConfig,
) -> Result<(), ApiProviderError> {
    store.update_as_host(STORE_KEY, unix_ms(), |current| {
        let mut list: Vec<ApiProviderConfig> = current
            .and_then(|value| value.get("data"))
            .and_then(|data| serde_json::from_value(data.clone()).ok())
            .unwrap_or_default();
        match list.iter().position(|kept| kept.id == config.id) {
            Some(index) => list[index] = config.clone(),
            None => list.push(config.clone()),
        }
        envelope(list)
    })?;
    Ok(())
}

/// Drop the entry with `id`; whether it was there.
pub(super) fn remove(store: &WebStore, id: &str) -> Result<bool, ApiProviderError> {
    let mut removed = false;
    store.update_as_host(STORE_KEY, unix_ms(), |_current| {
        let mut list = read_from(_current);
        let before = list.len();
        list.retain(|kept| kept.id != id);
        removed = list.len() != before;
        envelope(list)
    })?;
    Ok(removed)
}

fn read_from(current: Option<&serde_json::Value>) -> Vec<ApiProviderConfig> {
    current
        .and_then(|value| value.get("data"))
        .and_then(|data| serde_json::from_value(data.clone()).ok())
        .unwrap_or_default()
}

fn envelope(list: Vec<ApiProviderConfig>) -> serde_json::Value {
    serde_json::json!({ "_version": STORED_VALUE_VERSION, "data": list })
}
