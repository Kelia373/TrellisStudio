//! Tauri transports for the API provider list.
//!
//! The capability of record is `/api-providers` (`web::api_providers_api`); these
//! commands run the same [`crate::acp::api_providers::ApiProviders`] service
//! against the desktop's store so the React renderer needs no server round-trip.
//! A reply never carries a key.

use crate::acp::api_providers::{
    ApiProviderView, ApiProviders, DeleteApiProviderRequest, SaveApiProviderRequest,
};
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
