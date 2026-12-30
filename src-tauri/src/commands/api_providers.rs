//! Tauri transports for the API provider list.
//!
//! The capability of record is `/api-providers` (`web::api_providers_api`); these
//! commands run the same [`crate::acp::api_providers::ApiProviders`] service
//! against the desktop's store so the React renderer needs no server round-trip.
//! A reply never carries a key.

use crate::acp::api_providers::{
    ApiProviderHealth, ApiProviderView, ApiProviders, ChannelReadiness,
    CheckApiProviderHealthRequest, DeleteApiProviderRequest, DiscoverModelsRequest,
    DiscoveredModels, SaveApiProviderRequest, VerifyApiProviderRequest, fetch_models,
    resolve_discover_target,
};
use crate::api_providers::quota::{ApiProviderQuota, FetchApiProviderQuotaRequest};
use crate::secrets::SecretService;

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
    providers(&data)
        .verify_channel(&request.provider_id)
        .map_err(|error| error.to_string())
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
    let health = crate::acp::api_providers::probe_target(&target).await;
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
    let providers = providers(&data);
    let target = resolve_discover_target(Some(&providers), &request)
        .map_err(|error| format!("{}: {error}", error.code()))?;
    let models = fetch_models(target.kind, &target.base_url, &target.api_key)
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
