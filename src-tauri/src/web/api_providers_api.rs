//! `/api-providers` — the API provider list the experimental OpenCode channel
//! runs on.
//!
//! A reply carries the endpoint, the models and whether a key is stored; never
//! the key itself. Writes are host-state writes and sit behind the same
//! `check_local_only` guard as `/secrets/*`, so a remote client cannot add an
//! endpoint the host would then call.

use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, State},
    Json,
};
use crate::acp::api_providers::{
    ApiProviderError, ApiProviderView, ApiProviders, DeleteApiProviderRequest,
    SaveApiProviderRequest,
};
use crate::secrets::SecretService;
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

/// Run `work` against the host's store, or answer with the missing-store code.
fn with_providers<T>(
    state: &AppState,
    work: impl FnOnce(&ApiProviders<'_>) -> Result<T, ApiProviderError>,
) -> Result<T, (String, &'static str)> {
    let Some(store) = state.store.as_deref() else {
        return Err((
            "This host has no store for API providers".to_string(),
            "API_PROVIDER_STORE_UNAVAILABLE",
        ));
    };
    work(&ApiProviders::new(store, SecretService::global()))
        .map_err(|error| (error.to_string(), error.code()))
}

fn refused<T>(error: (String, &'static str)) -> Json<IpcBody<T>> {
    tracing::warn!(code = error.1, "API provider request refused");
    Json(IpcBody::err(error.0, error.1))
}

/// `GET /api-providers` → every provider, with `hasApiKey`.
pub async fn list(State(state): State<AppState>) -> Json<IpcBody<Vec<ApiProviderView>>> {
    match with_providers(&state, |providers| providers.list()) {
        Ok(views) => Json(IpcBody::ok(views)),
        Err(error) => refused(error),
    }
}

/// `POST /api-providers` — body `SaveApiProviderRequest` → the saved provider.
pub async fn save(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ApiProviderView>> {
    if let Some(forbidden) = check_local_only::<ApiProviderView>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api-providers",
    ) {
        return Json(forbidden);
    }
    let request: SaveApiProviderRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            // The body can hold a key: log the parse failure, never the bytes.
            tracing::warn!(error = %error, "API provider save rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed API provider request",
                "API_PROVIDER_INVALID",
            ));
        }
    };
    match with_providers(&state, |providers| providers.save(request)) {
        Ok(view) => Json(IpcBody::ok(view)),
        Err(error) => refused(error),
    }
}

/// `POST /api-providers/delete` — body `{ "id": "..." }` → `{}`.
pub async fn delete(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<()>> {
    if let Some(forbidden) = check_local_only::<()>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api-providers/delete",
    ) {
        return Json(forbidden);
    }
    let request: DeleteApiProviderRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "API provider delete rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed API provider request",
                "API_PROVIDER_INVALID",
            ));
        }
    };
    match with_providers(&state, |providers| providers.delete(&request.id)) {
        Ok(()) => Json(IpcBody::ok(())),
        Err(error) => refused(error),
    }
}

