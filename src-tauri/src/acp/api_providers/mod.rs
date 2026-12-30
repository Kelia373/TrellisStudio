//! API providers: an OpenAI-compatible or Anthropic endpoint, and the key that
//! reaches it, that OpenCode 2.x can run an agent's model channel through.
//!
//! Trellis is an ACP host, not an LLM client: nothing here speaks the provider's
//! HTTP API, assembles a prompt, keeps history or runs a tool loop. It stores the
//! endpoint and the model list, keeps the key in the shared [`SecretService`]
//! under `provider:<id>:api_key`, and hands both to OpenCode through an isolated
//! config overlay ([`crate::acp::opencode_overlay`]).
//!
//! The key never leaves the host: a list or save reply carries `hasApiKey`, and
//! the request body's `apiKey` is redacted in `Debug` so a log call cannot print
//! it.

mod discover;
mod health;
mod store;

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::acp::config::AgentConfig;
use crate::secrets::{SecretError, SecretScope, SecretService};
use crate::web::store::{StoreError, WebStore};

pub use discover::{
    DiscoverModelsRequest, DiscoveredModels, fetch_models, resolve_discover_target,
};
#[allow(unused_imports)]
pub use health::{
    ApiProviderHealth, CheckApiProviderHealthRequest, HEALTH_TIMEOUT, HealthTarget, check_health,
    check_health_auto_detect_with_timeout, check_health_with_timeout, preferred_kind,
    probe_target,
};
pub use store::{ApiProviderConfig, ApiProviderKind, ApiProviderView, DEFAULT_AGENT_ID};

/// The secret name every provider key uses.
pub const API_KEY_NAME: &str = "api_key";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiProviderError {
    NotFound(String),
    Disabled(String),
    KeyMissing(String),
    Invalid(String),
    Store(String),
    Vault(String),
}

impl fmt::Display for ApiProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "api_provider_not_found:{id}"),
            Self::Disabled(id) => write!(f, "API_PROVIDER_DISABLED: {id}"),
            Self::KeyMissing(id) => write!(f, "API_PROVIDER_KEY_MISSING: {id}"),
            Self::Invalid(detail) => write!(f, "invalid api provider: {detail}"),
            Self::Store(detail) => write!(f, "api provider store: {detail}"),
            Self::Vault(detail) => write!(f, "api provider key: {detail}"),
        }
    }
}

impl std::error::Error for ApiProviderError {}

impl ApiProviderError {
    /// The stable wire code a transport returns.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound(_) => "API_PROVIDER_NOT_FOUND",
            Self::Disabled(_) => "API_PROVIDER_DISABLED",
            Self::KeyMissing(_) => "API_PROVIDER_KEY_MISSING",
            Self::Invalid(_) => "API_PROVIDER_INVALID",
            Self::Store(_) => "API_PROVIDER_STORE_UNAVAILABLE",
            Self::Vault(_) => "API_PROVIDER_KEY_UNAVAILABLE",
        }
    }
}

impl From<StoreError> for ApiProviderError {
    fn from(error: StoreError) -> Self {
        Self::Store(error.to_string())
    }
}

impl From<SecretError> for ApiProviderError {
    /// The vault's own text names a scope/owner and never a value.
    fn from(error: SecretError) -> Self {
        Self::Vault(error.to_string())
    }
}

/// A provider to create or update. The provider key is write-only: leave it
/// out to keep the stored one, send an empty string to remove it.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveApiProviderRequest {
    /// Absent creates a provider with a fresh id.
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub kind: ApiProviderKind,
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    /// The compatible agent body to bind this provider to. Absent or blank
    /// means the default body, `"opencode"`.
    #[serde(default)]
    pub agent_id: Option<String>,
    /// The provider key. Leave the field out to keep the stored key; send an
    /// empty string to remove it. It is never echoed back.
    #[serde(default)]
    #[schemars(description = "The provider key. Omit it to keep the stored one; an empty string removes it.")]
    pub api_key: Option<String>,
}

/// The one request body that carries a key, so the one `Debug` that must not
/// print it: a `?`/`%` log call on this struct is a credential leak otherwise.
impl fmt::Debug for SaveApiProviderRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SaveApiProviderRequest")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("kind", &self.kind)
            .field("baseUrl", &self.base_url)
            .field("models", &self.models.len())
            .field("defaultModel", &self.default_model)
            .field("enabled", &self.enabled)
            .field("agentId", &self.agent_id)
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteApiProviderRequest {
    pub id: String,
}

/// What the panel's verify / test action reports: whether this host can start
/// the channel for the provider right now, and why not when it cannot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChannelReadiness {
    pub ready: bool,
    /// This host has an OpenCode 2.x binary.
    pub opencode2: bool,
    pub has_api_key: bool,
    /// The stable code when `ready` is false.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

/// The shared verify request both Tauri and web transports accept.
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VerifyApiProviderRequest {
    pub provider_id: String,
}

impl ApiProviderView {
    /// Whether this provider is eligible to start a session: enabled and
    /// backed by a stored key. The one rule shared by the OpenCode overlay,
    /// Bot launch, routing availability and the renderer projection.
    #[must_use]
    pub fn is_schedulable(&self) -> bool {
        self.config.enabled && self.has_api_key
    }
}

/// How a provider reaches the agent body it is bound to. `opencode` keeps the
/// existing config-overlay path; the other bodies receive env entries directly.
#[derive(Clone, PartialEq, Eq)]
pub enum ProviderRuntimeEnv {
    /// `opencode`: the provider is merged into OpenCode's isolated config
    /// through [`crate::acp::opencode_overlay`]; no env entry is added here.
    OpenCodeOverlay,
    /// `(variable name, value)` entries for the agent process.
    Env(Vec<(&'static str, String)>),
}

impl ProviderRuntimeEnv {
    /// Whether the caller should use the existing OpenCode overlay path.
    #[must_use]
    pub fn is_opencode_overlay(&self) -> bool {
        matches!(self, Self::OpenCodeOverlay)
    }

    /// The env entries to inject, empty for [`Self::OpenCodeOverlay`].
    #[must_use]
    pub fn vars(&self) -> &[(&'static str, String)] {
        match self {
            Self::OpenCodeOverlay => &[],
            Self::Env(vars) => vars,
        }
    }
}

/// Never print a key in a log line.
impl fmt::Debug for ProviderRuntimeEnv {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::OpenCodeOverlay => f.write_str("OpenCodeOverlay"),
            Self::Env(vars) => {
                let shown: Vec<String> = vars
                    .iter()
                    .map(|(name, value)| {
                        let value = if name.ends_with("_API_KEY") {
                            "<redacted>"
                        } else {
                            value.as_str()
                        };
                        format!("{name}={value}")
                    })
                    .collect();
                f.debug_tuple("Env").field(&shown).finish()
            }
        }
    }
}

/// The config id a provider-bound non-OpenCode agent process runs under. It is
/// deliberately not a catalog id (`acp-registry:*`), so the managed Claude and
/// Codex OAuth-account launch preparation never claims the process, and a
/// different provider id keeps its own live process.
#[must_use]
pub fn provider_agent_config_id(config: &ApiProviderConfig) -> String {
    format!("provider:{}:{}", config.id, config.effective_agent_id())
}

/// Apply the provider's runtime environment to a non-OpenCode ACP launch and
/// scope its identity to the provider.
///
/// - `opencode` is unchanged: it keeps the OpenCode overlay path.
/// - `codex-acp` / `claude-acp` / `pi-acp` receive the protocol's base URL and
///   key, plus the host strip markers that keep inherited OAuth tokens of the
///   user's default account out of this provider-bound child.
///
/// The launch env carries a key: never log the returned config or env.
pub fn apply_provider_runtime_env(
    config: &ApiProviderConfig,
    api_key: &str,
    launch: &mut AgentConfig,
) -> Result<ProviderRuntimeEnv, ApiProviderError> {
    let runtime = provider_runtime_env(config, api_key)?;
    if runtime.is_opencode_overlay() {
        return Ok(runtime);
    }
    for (name, value) in runtime.vars() {
        launch
            .env
            .insert((*name).to_string(), value.clone());
    }
    launch.config_id = Some(provider_agent_config_id(config));
    match config.effective_agent_id() {
        "claude-acp" => {
            launch.env.remove("CLAUDE_CONFIG_DIR");
            launch.env.remove("ANTHROPIC_AUTH_TOKEN");
            launch.env.remove("CLAUDE_CODE_OAUTH_TOKEN");
            launch.env.insert(
                crate::acp::claude_agent::STRIP_CLAUDE_CREDENTIALS.to_string(),
                "api-key".to_string(),
            );
        }
        "codex-acp" => {
            launch
                .env
                .remove(crate::acp::codex_agent::CODEX_HOME_ENV);
            launch.env.remove("CODEX_ACCESS_TOKEN");
            launch.env.insert(
                crate::acp::codex_agent::STRIP_CODEX_API_CREDENTIALS.to_string(),
                "api-key".to_string(),
            );
        }
        _ => {}
    }
    Ok(runtime)
}

/// The runtime wiring for `config` on its bound agent body. Pure: no store or
/// vault access, no logging, and a key never leaves through `Debug`.
///
/// - `opencode` → [`ProviderRuntimeEnv::OpenCodeOverlay`] (unchanged overlay path)
/// - `codex-acp` + OpenAI-compatible → `OPENAI_API_KEY`, `OPENAI_BASE_URL`
/// - `claude-acp` + Anthropic → `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`
/// - `pi-acp` → the pair for the provider's dialect
pub fn provider_runtime_env(
    config: &ApiProviderConfig,
    api_key: &str,
) -> Result<ProviderRuntimeEnv, ApiProviderError> {
    let agent_id = config.effective_agent_id();
    if !config.kind.is_compatible_agent(agent_id) {
        return Err(ApiProviderError::Invalid(format!(
            "agent `{agent_id}` cannot run a `{}` provider; compatible agents: {}",
            config.kind.slug(),
            config.kind.compatible_agent_ids().join(", ")
        )));
    }
    if api_key.is_empty() {
        return Err(ApiProviderError::Invalid(format!(
            "provider `{}` has no API key",
            config.id
        )));
    }
    let vars = match (agent_id, config.kind) {
        (DEFAULT_AGENT_ID, _) => return Ok(ProviderRuntimeEnv::OpenCodeOverlay),
        ("codex-acp", ApiProviderKind::OpenAiCompatible)
        | ("pi-acp", ApiProviderKind::OpenAiCompatible) => vec![
            ("OPENAI_API_KEY", api_key.to_string()),
            ("OPENAI_BASE_URL", config.base_url.clone()),
        ],
        ("claude-acp", ApiProviderKind::Anthropic)
        | ("pi-acp", ApiProviderKind::Anthropic) => vec![
            ("ANTHROPIC_API_KEY", api_key.to_string()),
            ("ANTHROPIC_BASE_URL", config.base_url.clone()),
        ],
        _ => {
            return Err(ApiProviderError::Invalid(format!(
                "agent `{agent_id}` cannot run a `{}` provider; compatible agents: {}",
                config.kind.slug(),
                config.kind.compatible_agent_ids().join(", ")
            )))
        }
    };
    Ok(ProviderRuntimeEnv::Env(vars))
}

/// The providers, persisted in the host store and keyed in the shared vault.
pub struct ApiProviders<'a> {
    store: &'a WebStore,
    vault: SecretService,
}

impl<'a> ApiProviders<'a> {
    #[must_use]
    pub fn new(store: &'a WebStore, vault: SecretService) -> Self {
        Self { store, vault }
    }

    /// Every provider with its configured/not flag. Never a key.
    pub fn list(&self) -> Result<Vec<ApiProviderView>, ApiProviderError> {
        let mut views = Vec::new();
        for config in store::read(self.store)? {
            let has_api_key = self
                .vault
                .contains(SecretScope::Provider, &config.id, API_KEY_NAME)?;
            views.push(ApiProviderView::new(config, has_api_key));
        }
        Ok(views)
    }

    /// One provider's stored config, for the overlay. Never a key.
    pub fn config_of(&self, id: &str) -> Result<Option<ApiProviderConfig>, ApiProviderError> {
        Ok(store::read(self.store)?
            .into_iter()
            .find(|config| config.id == id))
    }

    /// The single Bot-launch eligibility gate: the provider must exist, be
    /// enabled, and carry a stored API key. Used by `ensure_bot_agent` so a
    /// disabled or keyless provider can never start a bot runtime.
    pub fn schedulable_config(&self, id: &str) -> Result<ApiProviderConfig, ApiProviderError> {
        let config = self
            .config_of(id)?
            .ok_or_else(|| ApiProviderError::NotFound(id.to_string()))?;
        if !config.enabled {
            return Err(ApiProviderError::Disabled(id.to_string()));
        }
        if self.api_key_of(id)?.is_none() {
            return Err(ApiProviderError::KeyMissing(id.to_string()));
        }
        Ok(config)
    }

    /// The key an overlay writes into its isolated OpenCode config. Host-side
    /// only: never serialized into a reply.
    pub fn api_key_of(&self, id: &str) -> Result<Option<String>, ApiProviderError> {
        Ok(self.vault.resolve(SecretScope::Provider, id, API_KEY_NAME)?)
    }

    /// Create or update a provider, then store its key when the request carries
    /// one. The config is written first: a key for an id that was refused would
    /// be an orphan.
    pub fn save(
        &self,
        request: SaveApiProviderRequest,
    ) -> Result<ApiProviderView, ApiProviderError> {
        let name = request.name.trim();
        if name.is_empty() {
            return Err(ApiProviderError::Invalid("a provider needs a name".into()));
        }
        let base_url = request.base_url.trim();
        if !(base_url.starts_with("https://") || base_url.starts_with("http://")) {
            return Err(ApiProviderError::Invalid(
                "the base URL must start with http:// or https://".into(),
            ));
        }
        let models: Vec<String> = request
            .models
            .iter()
            .map(|model| model.trim().to_string())
            .filter(|model| !model.is_empty())
            .collect();
        let default_model = request
            .default_model
            .as_deref()
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(str::to_string);
        if let Some(model) = &default_model {
            if !models.contains(model) {
                return Err(ApiProviderError::Invalid(
                    "the default model is not in the provider's model list".into(),
                ));
            }
        }
        let agent_id = request
            .kind
            .normalize_agent_id(request.agent_id.as_deref())?;
        let requested_id = request
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        // An update names a provider that must exist: a stale panel would
        // otherwise resurrect one that was deleted in the meantime.
        let existing = match &requested_id {
            Some(id) => Some(
                self.config_of(id)?
                    .ok_or_else(|| ApiProviderError::NotFound(id.clone()))?,
            ),
            None => None,
        };
        // A stored key is scoped to the origin it was saved for. An update that
        // moves to another origin without sending a key (or explicitly clearing
        // it) would otherwise silently carry the old credential cross-origin.
        if let (Some(existing), Some(id)) = (existing.as_ref(), requested_id.as_deref()) {
            let keeps_stored_key = request.api_key.is_none();
            if keeps_stored_key
                && !health::same_origin(&existing.base_url, base_url)
                && self.vault.contains(SecretScope::Provider, id, API_KEY_NAME)?
            {
                return Err(ApiProviderError::Invalid(
                    "the base URL origin changed; enter a new API key or explicitly remove the saved key"
                        .into(),
                ));
            }
        }
        let id = requested_id.unwrap_or_else(|| format!("apip-{}", uuid::Uuid::new_v4()));
        let config = ApiProviderConfig {
            id: id.clone(),
            name: name.to_string(),
            kind: request.kind,
            base_url: base_url.to_string(),
            models,
            default_model,
            enabled: request.enabled.unwrap_or(true),
            agent_id,
        };
        store::upsert(self.store, config.clone())?;

        if let Some(key) = request.api_key.as_deref() {
            if key.is_empty() {
                self.vault.delete(SecretScope::Provider, &id, API_KEY_NAME)?;
            } else {
                self.vault.set(SecretScope::Provider, &id, API_KEY_NAME, key)?;
            }
        }
        let has_api_key = self
            .vault
            .contains(SecretScope::Provider, &id, API_KEY_NAME)?;
        log::info!("[api-providers] saved provider {id} ({:?})", config.kind);
        Ok(ApiProviderView::new(config, has_api_key))
    }

    /// Remove a provider and its key. A missing provider is not an error, so a
    /// second delete (or a retry) settles the same way.
    pub fn delete(&self, id: &str) -> Result<(), ApiProviderError> {
        let removed = store::remove(self.store, id)?;
        // The key is removed even when the config is already gone: an orphaned
        // key would be unreachable, and the id names nothing else.
        self.vault.delete(SecretScope::Provider, id, API_KEY_NAME)?;
        if !removed {
            log::info!("[api-providers] delete of an unknown provider {id}");
        }
        Ok(())
    }

    /// Whether this host can start the OpenCode channel for `provider_id`
    /// right now. Shared by the desktop command and `/api-providers/verify` so
    /// both transports enforce the same `enabled && has_api_key` eligibility.
    /// The throwaway overlay is built and dropped at once.
    pub fn verify_channel(&self, provider_id: &str) -> Result<ChannelReadiness, ApiProviderError> {
        let provider = self
            .config_of(provider_id)?
            .ok_or_else(|| ApiProviderError::NotFound(provider_id.to_string()))?;
        let has_api_key = self.api_key_of(&provider.id)?.is_some();
        let version = crate::acp::opencode_version::installed_v2_version();
        if !provider.enabled {
            return Ok(ChannelReadiness {
                ready: false,
                opencode2: version.is_some(),
                has_api_key,
                code: Some("API_PROVIDER_DISABLED".to_string()),
            });
        }
        if !has_api_key {
            return Ok(ChannelReadiness {
                ready: false,
                opencode2: version.is_some(),
                has_api_key,
                code: Some("API_PROVIDER_KEY_MISSING".to_string()),
            });
        }
        let started = match &version {
            Some(version) => crate::acp::opencode_overlay::start(
                &std::env::temp_dir(),
                crate::acp::opencode_overlay::user_config_dir().as_deref(),
                self,
                &provider.id,
                version,
                crate::acp::opencode_overlay::ChannelOptions::default(),
            ),
            None => Err(crate::acp::opencode_overlay::ChannelError::Version(
                "not installed".to_string(),
            )),
        };
        if let Ok(overlay) = &started {
            let (variable, directory) = overlay.env();
            log::debug!(
                "[api-providers] channel verified for provider {}: {variable}={directory}",
                crate::logging::redact_session_id(&provider.id)
            );
        }
        Ok(ChannelReadiness {
            ready: started.is_ok(),
            opencode2: version.is_some(),
            has_api_key,
            code: started.err().map(|error| error.code().to_string()),
        })
    }
}

#[cfg(test)]
mod discover_tests;
#[cfg(test)]
mod health_tests;
#[cfg(test)]
mod tests;
