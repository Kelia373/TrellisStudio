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
    ApiProviderError, ApiProviderHealth, ApiProviderView, ApiProviders,
    CheckApiProviderHealthRequest, DeleteApiProviderRequest, DiscoverError,
    DiscoverModelsRequest, DiscoveredModels, SaveApiProviderRequest,
};
use crate::api_providers::quota::{ApiProviderQuota, FetchApiProviderQuotaRequest};
use crate::acp::opencode_overlay::{self, ChannelError, ChannelOptions};
use crate::secrets::SecretService;
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

/// What the panel's Test action reports: whether this host can start the
/// channel for the provider right now, and why not when it cannot.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, schemars::JsonSchema)]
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

#[derive(serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VerifyApiProviderRequest {
    pub provider_id: String,
}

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


/// `POST /api-providers/verify` — body `{"providerId": "..."}` → whether this
/// host can start the channel: an OpenCode 2.x install, a stored key, and an
/// overlay it can actually write. The overlay is built and dropped at once, so
/// the check leaves no config behind.
pub async fn verify(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ChannelReadiness>> {
    if let Some(forbidden) = check_local_only::<ChannelReadiness>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api-providers/verify",
    ) {
        return Json(forbidden);
    }
    let request: VerifyApiProviderRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "API provider verify rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed API provider request",
                "API_PROVIDER_INVALID",
            ));
        }
    };
    let version = crate::acp::opencode_version::installed_v2_version();
    let outcome = with_providers(&state, |providers| {
        let provider = providers
            .config_of(&request.provider_id)?
            .ok_or_else(|| ApiProviderError::NotFound(request.provider_id.clone()))?;
        let has_api_key = providers.api_key_of(&provider.id)?.is_some();
        let started = match &version {
            Some(version) => {
                let base = opencode_overlay::user_config_dir();
                opencode_overlay::start(
                    &std::env::temp_dir(),
                    base.as_deref(),
                    providers,
                    &provider.id,
                    version,
                    ChannelOptions::default(),
                )
            }
            None => Err(ChannelError::Version("not installed".to_string())),
        };
        if let Ok(overlay) = &started {
            // What a real start would add to the agent's environment. The
            // directory goes in the log, never the config that holds the key.
            let (variable, directory) = overlay.env();
            tracing::debug!(%variable, %directory, "API provider channel overlay verified");
        }
        Ok(ChannelReadiness {
            ready: started.is_ok(),
            opencode2: version.is_some(),
            has_api_key,
            code: started.err().map(|error| error.code().to_string()),
        })
    });
    match outcome {
        Ok(readiness) => Json(IpcBody::ok(readiness)),
        Err(error) => refused(error),
    }
}

/// `POST /api-providers/check-health` — body `{ kind, baseUrl, apiKey?,
/// providerId? }` → `{ ok, latencyMs, statusCode?, modelCount?, message }`.
///
/// A lightweight liveness handshake: GET models with the dialect's headers and
/// a 10s timeout (system proxy). A 401, network error or timeout is a normal
/// `ok:false` verdict. The body can hold a key: its `Debug` redacts it and
/// nothing here logs the body or response.
pub async fn check_health(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ApiProviderHealth>> {
    if let Some(forbidden) = check_local_only::<ApiProviderHealth>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api-providers/check-health",
    ) {
        return Json(forbidden);
    }
    let request: CheckApiProviderHealthRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "API provider health check rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed API provider health request",
                "API_PROVIDER_INVALID",
            ));
        }
    };
    let target = with_providers(&state, |providers| providers.resolve_health_target(&request));
    let target = match target {
        Ok(target) => target,
        Err(error) => return refused(error),
    };
    let health = crate::acp::api_providers::check_health(
        target.kind,
        &target.base_url,
        target.api_key.as_deref().unwrap_or(""),
    )
    .await;
    if let Err(error) = with_providers(&state, |providers| {
        providers.persist_discovered_models(&request, &health)
    }) {
        tracing::warn!(
            code = error.1,
            "could not persist discovered provider models after health check"
        );
    }
    tracing::info!(
        kind = target.kind.slug(),
        ok = health.ok,
        status = health.status_code,
        "API provider health check finished"
    );
    Json(IpcBody::ok(health))
}

/// `POST /api-providers/discover-models` — body `{ providerId }` or
/// `{ kind, baseUrl, apiKey }` → `{ models }`.
///
/// The key is used for this request and dropped: the body's `Debug` redacts
/// it, and nothing here logs the body or the response headers.
pub async fn discover_models(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<DiscoveredModels>> {
    if let Some(forbidden) = check_local_only::<DiscoveredModels>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api-providers/discover-models",
    ) {
        return Json(forbidden);
    }
    let request: DiscoverModelsRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            // The body can hold a key: log the parse failure, never the bytes.
            tracing::warn!(error = %error, "model discovery rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed model discovery request",
                "API_PROVIDER_INVALID",
            ));
        }
    };

    let (kind, base_url, key) = match request.provider_id.as_deref() {
        Some(id) => {
            let id = id.trim().to_string();
            let resolved = with_providers(&state, |providers| {
                let config = providers
                    .config_of(&id)?
                    .ok_or_else(|| ApiProviderError::NotFound(id.clone()))?;
                let key = providers
                    .api_key_of(&id)?
                    .ok_or_else(|| ApiProviderError::Invalid(format!("{id} has no key yet")))?;
                Ok((config.kind, config.base_url, key))
            });
            match resolved {
                Ok(values) => values,
                Err((detail, code)) => return Json(IpcBody::err(detail, code)),
            }
        }
        None => {
            let Some(kind) = request.kind else {
                let error = DiscoverError::MissingBaseUrl;
                return Json(IpcBody::err(error.to_string(), error.code()));
            };
            let Some(base_url) = request.base_url.filter(|url| !url.trim().is_empty()) else {
                let error = DiscoverError::MissingBaseUrl;
                return Json(IpcBody::err(error.to_string(), error.code()));
            };
            let Some(key) = request.api_key.filter(|key| !key.is_empty()) else {
                let error = DiscoverError::KeyMissing("(unsaved)".to_string());
                return Json(IpcBody::err(error.to_string(), error.code()));
            };
            (kind, base_url, key)
        }
    };

    match crate::acp::api_providers::fetch_models(kind, &base_url, &key).await {
        Ok(models) => Json(IpcBody::ok(DiscoveredModels { models })),
        Err(error) => {
            tracing::warn!(code = error.code(), "model discovery failed");
            Json(IpcBody::err(error.to_string(), error.code()))
        }
    }
}

/// `POST /api-providers/quota` — body `{ "providerId": "..." }` — the stored
/// provider's plan windows or balance. Uses the vault key on the host and
/// never echoes it. The reply carries the structured quota model (including
/// `status: "unsupported"` for an unknown base URL or `"error"` for a failed
/// read).
pub async fn quota(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ApiProviderQuota>> {
    if let Some(forbidden) = check_local_only::<ApiProviderQuota>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/api-providers/quota",
    ) {
        return Json(forbidden);
    }
    let request: FetchApiProviderQuotaRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(error = %error, "API provider quota rejected a malformed body");
            return Json(IpcBody::err(
                "Malformed API provider quota request",
                "API_PROVIDER_INVALID",
            ));
        }
    };
    let id = request.provider_id.trim().to_string();
    let resolved = with_providers(&state, |providers| {
        let config = providers
            .config_of(&id)?
            .ok_or_else(|| ApiProviderError::NotFound(id.clone()))?;
        let key = providers.api_key_of(&id)?.unwrap_or_default();
        Ok((config.base_url, key))
    });
    let (base_url, key) = match resolved {
        Ok(values) => values,
        Err(error) => return refused(error),
    };
    let quota = crate::api_providers::quota::fetch_quota(&base_url, &key).await;
    tracing::info!(
        provider_id = %crate::logging::redact_session_id(&id),
        status = ?quota.status,
        "API provider quota fetch finished"
    );
    Json(IpcBody::ok(quota))
}
