//! Tauri transports for the API provider list.
//!
//! The capability of record is `/api-providers` (`web::api_providers_api`); these
//! commands run the same [`crate::acp::api_providers::ApiProviders`] service
//! against the desktop's store so the React renderer needs no server round-trip.
//! A reply never carries a key.

use crate::acp::api_providers::{
    ApiProviderHealth, ApiProviderView, ApiProviders, CheckApiProviderHealthRequest,
    DeleteApiProviderRequest, DiscoverModelsRequest, DiscoveredModels, SaveApiProviderRequest,
};
use crate::api_providers::quota::{ApiProviderQuota, FetchApiProviderQuotaRequest};
use crate::acp::opencode_overlay::{ChannelError, ChannelOptions};
use crate::secrets::SecretService;
use crate::web::api_providers_api::{ChannelReadiness, VerifyApiProviderRequest};

fn providers(data: &crate::remote::SharedLiveData) -> ApiProviders<'_> {
    ApiProviders::new(data.store.as_ref(), SecretService::global())
}

/// Every provider, with `hasApiKey`.
#[tauri::command]
pub async fn api_providers_list(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
) -> Result<Vec<ApiProviderView>, String> {
    providers(&data).list().map_err(|error| error.to_string())
}

/// Save (create or update) a provider.
#[tauri::command]
pub async fn api_providers_save(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: SaveApiProviderRequest,
) -> Result<ApiProviderView, String> {
    providers(&data)
        .save(request)
        .map_err(|error| error.to_string())
}

/// Remove a provider and its key.
#[tauri::command]
pub async fn api_providers_delete(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: DeleteApiProviderRequest,
) -> Result<(), String> {
    providers(&data)
        .delete(&request.id)
        .map_err(|error| error.to_string())
}

/// Whether this host can start the OpenCode channel for the provider right now.
/// The overlay is built and dropped at once: the check writes nothing lasting.
#[tauri::command]
pub async fn api_providers_verify(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: VerifyApiProviderRequest,
) -> Result<ChannelReadiness, String> {
    let providers = providers(&data);
    let provider = providers
        .config_of(&request.provider_id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("api_provider_not_found:{}", request.provider_id))?;
    let has_api_key = providers
        .api_key_of(&provider.id)
        .map_err(|error| error.to_string())?
        .is_some();
    let version = crate::acp::opencode_version::installed_v2_version();
    let started = match &version {
        Some(version) => crate::acp::opencode_overlay::start(
            &std::env::temp_dir(),
            crate::acp::opencode_overlay::user_config_dir().as_deref(),
            &providers,
            &provider.id,
            version,
            ChannelOptions::default(),
        ),
        None => Err(ChannelError::Version("not installed".to_string())),
    };
    Ok(ChannelReadiness {
        ready: started.is_ok(),
        opencode2: version.is_some(),
        has_api_key,
        code: started.err().map(|error| error.code().to_string()),
    })
}

/// Run a lightweight API liveness handshake: `{ kind, baseUrl, apiKey?,
/// providerId? }`. An edit dialog that leaves the key blank uses the saved
/// vault key for `providerId`; the reply never carries a key.
#[tauri::command]
pub async fn api_providers_check_health(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: CheckApiProviderHealthRequest,
) -> Result<ApiProviderHealth, String> {
    let providers = providers(&data);
    let target = providers
        .resolve_health_target(&request)
        .map_err(|error| error.to_string())?;
    let health = crate::acp::api_providers::check_health(
        target.kind,
        &target.base_url,
        target.api_key.as_deref().unwrap_or(""),
    )
    .await;
    if let Err(error) = providers.persist_discovered_models(&request, &health) {
        log::warn!(
            "[api-providers] could not persist discovered models after health check: {}",
            error.code()
        );
    }
    Ok(health)
}

/// Ask a provider which models it serves: `{ providerId }` (key from the
/// vault) or `{ kind, baseUrl, apiKey }` for one being added.
#[tauri::command]
pub async fn api_providers_discover_models(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: DiscoverModelsRequest,
) -> Result<DiscoveredModels, String> {
    let (kind, base_url, key) = match request.provider_id.as_deref() {
        Some(id) => {
            let id = id.trim().to_string();
            let providers = providers(&data);
            let config = providers
                .config_of(&id)
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("api_provider_not_found:{id}"))?;
            let key = providers
                .api_key_of(&id)
                .map_err(|error| error.to_string())?
                .ok_or_else(|| format!("api_provider_key_missing:{id}"))?;
            (config.kind, config.base_url, key)
        }
        None => {
            let kind = request
                .kind
                .ok_or_else(|| "API_PROVIDER_BASE_URL_REQUIRED: choose a provider or an API".to_string())?;
            let base_url = request
                .base_url
                .filter(|url| !url.trim().is_empty())
                .ok_or_else(|| "API_PROVIDER_BASE_URL_REQUIRED: a base URL is required".to_string())?;
            let key = request
                .api_key
                .filter(|key| !key.is_empty())
                .ok_or_else(|| "API_PROVIDER_KEY_MISSING: send a key to discover models".to_string())?;
            (kind, base_url, key)
        }
    };
    let models = crate::acp::api_providers::fetch_models(kind, &base_url, &key)
        .await
        .map_err(|error| format!("{}: {error}", error.code()))?;
    Ok(DiscoveredModels { models })
}

/// Read the provider's plan windows or account balance using its stored vault
/// key. The reply is a structured quota model and never carries the key.
#[tauri::command]
pub async fn api_providers_fetch_quota(
    data: tauri::State<'_, crate::remote::SharedLiveData>,
    request: FetchApiProviderQuotaRequest,
) -> Result<ApiProviderQuota, String> {
    let providers = providers(&data);
    crate::api_providers::quota::fetch_provider_quota(&providers, &request.provider_id)
        .await
        .map_err(|error| error.to_string())
}
