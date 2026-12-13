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
mod store;

use std::fmt;

use serde::Deserialize;

use crate::secrets::{SecretError, SecretScope, SecretService};
use crate::web::store::{StoreError, WebStore};

pub use discover::{DiscoverError, DiscoverModelsRequest, DiscoveredModels, fetch_models};
pub use store::{ApiProviderConfig, ApiProviderKind, ApiProviderView};

/// The secret name every provider key uses.
pub const API_KEY_NAME: &str = "api_key";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiProviderError {
    NotFound(String),
    Invalid(String),
    Store(String),
    Vault(String),
}

impl fmt::Display for ApiProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "api_provider_not_found:{id}"),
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
            .field("apiKey", &self.api_key.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeleteApiProviderRequest {
    pub id: String,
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
            views.push(ApiProviderView { config, has_api_key });
        }
        Ok(views)
    }

    /// One provider's stored config, for the overlay. Never a key.
    pub fn config_of(&self, id: &str) -> Result<Option<ApiProviderConfig>, ApiProviderError> {
        Ok(store::read(self.store)?
            .into_iter()
            .find(|config| config.id == id))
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
        let requested_id = request
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        // An update names a provider that must exist: a stale panel would
        // otherwise resurrect one that was deleted in the meantime.
        if let Some(id) = &requested_id {
            if self.config_of(id)?.is_none() {
                return Err(ApiProviderError::NotFound(id.clone()));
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
        Ok(ApiProviderView { config, has_api_key })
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
}

#[cfg(test)]
mod discover_tests;
#[cfg(test)]
mod tests;
