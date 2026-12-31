//! `/model-pools`, `/provider-cooldown`, `/routing` and `/session-bindings` —
//! the HTTP surface of [`crate::routing`] (Item 222).
//!
//! Writes are host-state writes and sit behind the same `check_local_only`
//! guard as `/bots` and `/api-providers`.

use std::collections::BTreeMap;
use std::net::SocketAddr;

use axum::{
    body::Bytes,
    extract::{ConnectInfo, State},
    Json,
};
use serde::Deserialize;

use crate::acp::account_availability::{self, AccountAvailabilitySnapshot};
pub use crate::routing::failure::{
    RecordFailureOutcome as RecordFailureResponse, RecordFailureRequest,
};
use crate::routing::{
    failure, handle_record_failure, model_pools, provider_cooldown, CreateModelPoolRequest,
    FailureClass, InitialRouteDecision, ModelPool, ModelPoolSlot, ModelPools, ProviderCooldown,
    ProviderCooldownStore, ResolveInitialRouteRequest, SessionActiveBinding, SessionBindings,
    UpdateModelPoolRequest,
};
use crate::secrets::SecretService;
use crate::web::fs_api::{check_local_only, IpcBody};
use crate::web::ws::AppState;

fn app_data(state: &AppState) -> Result<&std::path::Path, (String, &'static str)> {
    state
        .store
        .as_deref()
        .and_then(|store| store.path().parent())
        .ok_or_else(|| {
            (
                "This host has no data directory for routing".to_string(),
                "ROUTING_STORE_UNAVAILABLE",
            )
        })
}

async fn host_account_availability(state: &AppState) -> AccountAvailabilitySnapshot {
    let app_data = state
        .store
        .as_deref()
        .and_then(|store| store.path().parent())
        .map(std::path::Path::to_path_buf);
    account_availability::snapshot_for_host(
        state.acp.as_ref(),
        state.store.as_deref(),
        SecretService::global(),
        app_data.as_deref(),
    )
    .await
}

/// `GET /account-availability` — the same unified snapshot Tauri IPC exposes as
/// the desktop transport for Item 234.
pub async fn account_availability(
    State(state): State<AppState>,
) -> Json<IpcBody<AccountAvailabilitySnapshot>> {
    Json(IpcBody::ok(host_account_availability(&state).await))
}

fn refused<T>(error: (String, &'static str)) -> Json<IpcBody<T>> {
    tracing::warn!(code = error.1, "routing request refused");
    Json(IpcBody::err(error.0, error.1))
}

fn routing_err(error: crate::routing::RoutingError) -> (String, &'static str) {
    let code = match error.code.as_str() {
        "POOL_EXHAUSTED" => "POOL_EXHAUSTED",
        "ROUTING_NOT_FOUND" => "ROUTING_NOT_FOUND",
        _ => "ROUTING_INVALID_INPUT",
    };
    (error.message, code)
}

fn parse<T>(body: &Bytes) -> Result<T, (String, &'static str)>
where
    T: serde::de::DeserializeOwned,
{
    serde_json::from_slice(body).map_err(|error| {
        tracing::warn!(error = %error, "routing request rejected a malformed body");
        (
            "Malformed routing request".to_string(),
            "ROUTING_INVALID_INPUT",
        )
    })
}

pub async fn list_pools(State(state): State<AppState>) -> Json<IpcBody<Vec<ModelPool>>> {
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    match ModelPools::new(dir).list() {
        Ok(pools) => Json(IpcBody::ok(pools)),
        Err(error) => refused(routing_err(error)),
    }
}

pub async fn create_pool(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ModelPool>> {
    if let Some(forbidden) = check_local_only::<ModelPool>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/model-pools",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: CreateModelPoolRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    match ModelPools::new(dir).create(request) {
        Ok(pool) => {
            crate::web::watch::publish_model_pools_changed(state.relay.as_ref());
            Json(IpcBody::ok(pool))
        }
        Err(error) => refused(routing_err(error)),
    }
}

pub async fn update_pool(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ModelPool>> {
    if let Some(forbidden) = check_local_only::<ModelPool>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/model-pools",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: UpdateModelPoolRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    match ModelPools::new(dir).update(request) {
        Ok(pool) => {
            crate::web::watch::publish_model_pools_changed(state.relay.as_ref());
            Json(IpcBody::ok(pool))
        }
        Err(error) => refused(routing_err(error)),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeletePoolRequest {
    pub id: String,
}

pub async fn delete_pool(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<bool>> {
    if let Some(forbidden) = check_local_only::<bool>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/model-pools",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: DeletePoolRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    match ModelPools::new(dir).delete(&request.id) {
        Ok(removed) => {
            if removed {
                crate::web::watch::publish_model_pools_changed(state.relay.as_ref());
            }
            Json(IpcBody::ok(removed))
        }
        Err(error) => refused(routing_err(error)),
    }
}

pub async fn list_cooldowns(State(state): State<AppState>) -> Json<IpcBody<Vec<ProviderCooldown>>> {
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    match ProviderCooldownStore::open(dir).and_then(|store| store.list()) {
        Ok(rows) => Json(IpcBody::ok(rows)),
        Err(error) => refused(routing_err(error)),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CooldownAccountRequest {
    pub account_key: String,
    #[serde(default)]
    pub reason: Option<String>,
}

pub async fn pause_cooldown(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ProviderCooldown>> {
    if let Some(forbidden) = check_local_only::<ProviderCooldown>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/provider-cooldown",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: CooldownAccountRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    let now = provider_cooldown::now_ms();
    match ProviderCooldownStore::open(dir)
        .and_then(|store| store.pause(&request.account_key, request.reason.as_deref(), now))
    {
        Ok(row) => {
            crate::web::watch::publish_provider_cooldown_changed(state.relay.as_ref());
            Json(IpcBody::ok(row))
        }
        Err(error) => refused(routing_err(error)),
    }
}

pub async fn resume_cooldown(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ProviderCooldown>> {
    if let Some(forbidden) = check_local_only::<ProviderCooldown>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/provider-cooldown",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: CooldownAccountRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    let now = provider_cooldown::now_ms();
    match ProviderCooldownStore::open(dir).and_then(|store| store.resume(&request.account_key, now))
    {
        Ok(row) => {
            crate::web::watch::publish_provider_cooldown_changed(state.relay.as_ref());
            Json(IpcBody::ok(row))
        }
        Err(error) => refused(routing_err(error)),
    }
}

/// `POST /provider-cooldown/resume-cooldown` — pool recovery clears only an
/// automatic cooldown; a manual pause is never lifted by this call.
pub async fn resume_pool_cooldown(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<ProviderCooldown>> {
    if let Some(forbidden) = check_local_only::<ProviderCooldown>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/provider-cooldown",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: CooldownAccountRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    let now = provider_cooldown::now_ms();
    match ProviderCooldownStore::open(dir)
        .and_then(|store| store.resume_cooldown(&request.account_key, now))
    {
        Ok(row) => {
            crate::web::watch::publish_provider_cooldown_changed(state.relay.as_ref());
            Json(IpcBody::ok(row))
        }
        Err(error) => refused(routing_err(error)),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolveSlotRequest {
    pub pool_id: String,
}

pub async fn resolve_slot(
    State(state): State<AppState>,
    body: Bytes,
) -> Json<IpcBody<ModelPoolSlot>> {
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: ResolveSlotRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    let pool = match ModelPools::new(dir).get(&request.pool_id) {
        Ok(Some(pool)) => pool,
        Ok(None) => return refused(("Unknown routing pool".to_string(), "ROUTING_NOT_FOUND")),
        Err(error) => return refused(routing_err(error)),
    };
    let now = provider_cooldown::now_ms();
    let cooldown = match ProviderCooldownStore::open(dir).and_then(|store| store.snapshot()) {
        Ok(snapshot) => snapshot,
        Err(error) => return refused(routing_err(error)),
    };
    let accounts = host_account_availability(&state).await;
    match failure::resolve_effective_slot_with_accounts(&pool, &cooldown, now, Some(&accounts)) {
        Ok(slot) => Json(IpcBody::ok(slot.clone())),
        Err(error) => refused(routing_err(error)),
    }
}

/// `POST /routing/resolve-initial` 鈥?the unified initial-route decision
/// (Item #238). Returns the complete launch binding of the first routable slot
/// (or the normalized bot binding for the built-in `auto` pool).
pub async fn resolve_initial_route(
    State(state): State<AppState>,
    body: Bytes,
) -> Json<IpcBody<InitialRouteDecision>> {
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: ResolveInitialRouteRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    match crate::routing::decide_host_initial_route(
        state.acp.as_ref(),
        state.store.as_deref(),
        SecretService::global(),
        dir,
        &request.binding,
    )
    .await
    {
        Ok(decision) => Json(IpcBody::ok(decision)),
        Err(error) => refused(routing_err(error)),
    }
}

pub async fn record_failure(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<RecordFailureResponse>> {
    if let Some(forbidden) = check_local_only::<RecordFailureResponse>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/routing",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: RecordFailureRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    let now = provider_cooldown::now_ms();
    let pools = ModelPools::new(dir);
    let store = match ProviderCooldownStore::open(dir) {
        Ok(store) => store,
        Err(error) => return refused(routing_err(error)),
    };
    let accounts = host_account_availability(&state).await;
    match handle_record_failure(&request, &pools, &store, now, Some(&accounts)) {
        Ok(outcome) => {
            if outcome.class == FailureClass::QuotaExhausted
                && request.current_account_key.is_some()
            {
                crate::web::watch::publish_provider_cooldown_changed(state.relay.as_ref());
            }
            Json(IpcBody::ok(RecordFailureResponse {
                class: outcome.class,
                plan: outcome.plan,
            }))
        }
        Err(error) => refused(routing_err(error)),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionBindingRequest {
    pub session_id: String,
    pub binding: SessionActiveBinding,
}

pub async fn get_session_binding(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<SessionBindingQuery>,
) -> Json<IpcBody<Option<SessionActiveBinding>>> {
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    match SessionBindings::new(dir).get(&query.session_id) {
        Ok(binding) => Json(IpcBody::ok(binding)),
        Err(error) => refused(routing_err(error)),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionBindingQuery {
    pub session_id: String,
}

pub async fn set_session_binding(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    body: Bytes,
) -> Json<IpcBody<SessionActiveBinding>> {
    if let Some(forbidden) = check_local_only::<SessionActiveBinding>(
        peer,
        state.allow_remote_writes,
        state.shared_live_writes_denied,
        "/session-bindings",
    ) {
        return Json(forbidden);
    }
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    let request: SessionBindingRequest = match parse(&body) {
        Ok(request) => request,
        Err(error) => return refused(error),
    };
    match SessionBindings::new(dir).set(&request.session_id, request.binding) {
        Ok(binding) => Json(IpcBody::ok(binding)),
        Err(error) => refused(routing_err(error)),
    }
}

pub async fn list_session_bindings(
    State(state): State<AppState>,
) -> Json<IpcBody<BTreeMap<String, SessionActiveBinding>>> {
    let dir = match app_data(&state) {
        Ok(dir) => dir,
        Err(error) => return refused(error),
    };
    match SessionBindings::new(dir).list() {
        Ok(bindings) => Json(IpcBody::ok(bindings)),
        Err(error) => refused(routing_err(error)),
    }
}

#[allow(dead_code)]
fn _keep_model_pools_import(_: model_pools::ModelPool) {}
