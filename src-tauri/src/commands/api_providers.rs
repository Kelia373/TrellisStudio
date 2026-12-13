//! Tauri transports for the API provider list.
//!
//! The capability of record is `/api-providers` (`web::api_providers_api`); these
//! commands run the same [`crate::acp::api_providers::ApiProviders`] service
//! against the desktop's store so the React renderer needs no server round-trip.
//! A reply never carries a key.

use crate::acp::api_providers::{
    ApiProviderView, ApiProviders, DeleteApiProviderRequest, SaveApiProviderRequest,
};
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
