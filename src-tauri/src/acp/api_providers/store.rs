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
    /// Wire name is `openai-compatible` (the frontend slug agrees); the legacy
    /// hyphenated spelling is accepted as a read alias.
    #[serde(rename = "openai-compatible", alias = "open-ai-compatible")]
    OpenAiCompatible,
    Anthropic,
}

/// The agent body a provider binds to when no explicit `agentId` is stored.
pub const DEFAULT_AGENT_ID: &str = "opencode";

impl ApiProviderKind {
    /// The name OpenCode's config uses for this dialect.
    #[must_use]
    pub fn opencode_npm(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "@ai-sdk/openai-compatible",
            Self::Anthropic => "@ai-sdk/anthropic",
        }
    }

    /// The wire name this dialect is stored and shown under.
    #[must_use]
    pub fn slug(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "openai-compatible",
            Self::Anthropic => "anthropic",
        }
    }

    /// Base URL for the official SDK behind this dialect. `@ai-sdk/anthropic`
    /// appends `/messages` to `baseURL` (its default is
    /// `https://api.anthropic.com/v1`), so a user-entered Anthropic base
    /// without the `/v1` segment (for example `https://api.minimax.cn/anthropic`)
    /// must be normalized to end in `/v1`. A base already ending in `/v1` is
    /// kept verbatim.
    #[must_use]
    pub fn sdk_base_url(self, base_url: &str) -> String {
        let base = base_url.trim().trim_end_matches('/');
        match self {
            Self::OpenAiCompatible => base.to_string(),
            Self::Anthropic if base.ends_with("/v1") => base.to_string(),
            Self::Anthropic => format!("{base}/v1"),
        }
    }

    /// The agent bodies that speak this dialect. The one table both the save
    /// validation and the view's picker read.
    #[must_use]
    pub fn compatible_agent_ids(self) -> &'static [&'static str] {
        match self {
            Self::OpenAiCompatible => &["opencode", "codex-acp", "pi-acp"],
            Self::Anthropic => &["opencode", "claude-acp", "pi-acp"],
        }
    }

    /// Whether `agent_id` can run a provider of this dialect.
    #[must_use]
    pub fn is_compatible_agent(self, agent_id: &str) -> bool {
        self.compatible_agent_ids().contains(&agent_id)
    }

    /// The body a provider of this dialect uses when none was named.
    #[must_use]
    pub fn default_agent_id(self) -> &'static str {
        DEFAULT_AGENT_ID
    }

    /// Trim and validate an optional `agentId`: absent or blank means the
    /// default (`None` on disk), anything else must be in the compatibility
    /// table for this dialect.
    pub fn normalize_agent_id(
        self,
        agent_id: Option<&str>,
    ) -> Result<Option<String>, ApiProviderError> {
        let Some(agent_id) = agent_id.map(str::trim).filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        if self.is_compatible_agent(agent_id) {
            return Ok(Some(agent_id.to_string()));
        }
        Err(ApiProviderError::Invalid(format!(
            "agent `{agent_id}` cannot run a `{}` provider; compatible agents: {}",
            self.slug(),
            self.compatible_agent_ids().join(", ")
        )))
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
    /// The compatible agent body bound to this provider; absent means the
    /// default body, `"opencode"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
}

fn enabled_by_default() -> bool {
    true
}

impl ApiProviderConfig {
    /// The body this provider runs on: the stored choice, or `"opencode"`
    /// when none was made.
    #[must_use]
    pub fn effective_agent_id(&self) -> &str {
        self.agent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(DEFAULT_AGENT_ID)
    }
}

/// A config as a reply shows it: the endpoint and whether a key is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiProviderView {
    #[serde(flatten)]
    pub config: ApiProviderConfig,
    pub has_api_key: bool,
    /// The body this provider runs on (defaults to `"opencode"`).
    pub effective_agent_id: String,
    /// Every body compatible with this provider's dialect, for the picker.
    pub compatible_agent_ids: Vec<String>,
}

impl ApiProviderView {
    /// Wrap `config` with its derived agent-body fields.
    #[must_use]
    pub fn new(config: ApiProviderConfig, has_api_key: bool) -> Self {
        let effective_agent_id = config.effective_agent_id().to_string();
        let compatible_agent_ids = config
            .kind
            .compatible_agent_ids()
            .iter()
            .map(|id| (*id).to_string())
            .collect();
        Self {
            config,
            has_api_key,
            effective_agent_id,
            compatible_agent_ids,
        }
    }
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
