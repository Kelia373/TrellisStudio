//! Tauri transports for model pools, shared provider cooldown, routing
//! decisions and per-session active bindings (Item 222).
//!
//! The capability of record is the shared [`crate::routing`] module; the web
//! routes in `web::routing_api` call the same services.

use std::collections::BTreeMap;

use crate::acp::account_availability::{self, AccountAvailabilitySnapshot};
use crate::acp::AcpManager;
use crate::remote::SharedLiveData;
use crate::routing::{
    failure, handle_record_failure, model_pools, provider_cooldown, session_bindings,
    CreateModelPoolRequest, FailureClass, InitialRouteDecision, ModelPool, ModelPoolSlot,
    ModelPools, ProviderCooldown, ProviderCooldownStore, RecordFailureOutcome,
    RecordFailureRequest, ResolveInitialRouteRequest, RoutingError, SessionActiveBinding,
    SessionBindings, UpdateModelPoolRequest,
};
use crate::secrets::SecretService;
use crate::web::sink::WsRelaySink;
use crate::web::watch;

fn app_data(data: &SharedLiveData) -> &std::path::Path {
    &data.data_dir
}

/// The unified account availability snapshot (Item 234). Tauri IPC exposes the
/// same capability as `GET /account-availability`.
#[tauri::command]
pub async fn account_availability_snapshot(
    data: tauri::State<'_, SharedLiveData>,
    acp: tauri::State<'_, std::sync::Arc<AcpManager>>,
) -> Result<AccountAvailabilitySnapshot, String> {
    Ok(account_availability::snapshot_for_host(
        acp.as_ref(),
        Some(data.store.as_ref()),
        SecretService::global(),
        Some(app_data(&data)),
    )
    .await)
}

/// `model_pools_list` — built-in `auto` first, then user pools.
#[tauri::command]
pub async fn model_pools_list(
    data: tauri::State<'_, SharedLiveData>,
) -> Result<Vec<ModelPool>, String> {
    ModelPools::new(app_data(&data))
        .list()
        .map_err(|error| error.wire())
}

#[tauri::command]
pub async fn model_pools_create(
    data: tauri::State<'_, SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    request: CreateModelPoolRequest,
) -> Result<ModelPool, String> {
    let pool = ModelPools::new(app_data(&data))
        .create(request)
        .map_err(|error| error.wire())?;
    watch::publish_model_pools_changed(relay.as_ref());
    Ok(pool)
}

#[tauri::command]
pub async fn model_pools_update(
    data: tauri::State<'_, SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    request: UpdateModelPoolRequest,
) -> Result<ModelPool, String> {
    let pool = ModelPools::new(app_data(&data))
        .update(request)
        .map_err(|error| error.wire())?;
    watch::publish_model_pools_changed(relay.as_ref());
    Ok(pool)
}

#[tauri::command]
pub async fn model_pools_delete(
    data: tauri::State<'_, SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    pool_id: String,
) -> Result<bool, String> {
    let removed = ModelPools::new(app_data(&data))
        .delete(&pool_id)
        .map_err(|error| error.wire())?;
    if removed {
        watch::publish_model_pools_changed(relay.as_ref());
    }
    Ok(removed)
}

#[tauri::command]
pub async fn provider_cooldown_list(
    data: tauri::State<'_, SharedLiveData>,
) -> Result<Vec<ProviderCooldown>, String> {
    ProviderCooldownStore::open(app_data(&data))
        .and_then(|store| store.list())
        .map_err(|error| error.wire())
}

#[tauri::command]
pub async fn provider_cooldown_pause(
    data: tauri::State<'_, SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    account_key: String,
    reason: Option<String>,
) -> Result<ProviderCooldown, String> {
    let now = provider_cooldown::now_ms();
    let row = ProviderCooldownStore::open(app_data(&data))
        .and_then(|store| store.pause(&account_key, reason.as_deref(), now))
        .map_err(|error| error.wire())?;
    watch::publish_provider_cooldown_changed(relay.as_ref());
    Ok(row)
}

#[tauri::command]
pub async fn provider_cooldown_resume(
    data: tauri::State<'_, SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    account_key: String,
) -> Result<ProviderCooldown, String> {
    let now = provider_cooldown::now_ms();
    let row = ProviderCooldownStore::open(app_data(&data))
        .and_then(|store| store.resume(&account_key, now))
        .map_err(|error| error.wire())?;
    watch::publish_provider_cooldown_changed(relay.as_ref());
    Ok(row)
}

/// Clear ONLY an automatic cooldown (pool recovery). A manual pause stays
/// paused; same contract as `POST /provider-cooldown/resume-cooldown`.
#[tauri::command]
pub async fn provider_cooldown_resume_cooldown(
    data: tauri::State<'_, SharedLiveData>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    account_key: String,
) -> Result<ProviderCooldown, String> {
    let now = provider_cooldown::now_ms();
    let row = ProviderCooldownStore::open(app_data(&data))
        .and_then(|store| store.resume_cooldown(&account_key, now))
        .map_err(|error| error.wire())?;
    watch::publish_provider_cooldown_changed(relay.as_ref());
    Ok(row)
}

/// Resolve the first usable slot of a pool. A fully blocked custom pool
/// answers `POOL_EXHAUSTED: ...` so the renderer can offer its escape actions.
#[tauri::command]
pub async fn routing_resolve_slot(
    data: tauri::State<'_, SharedLiveData>,
    acp: tauri::State<'_, std::sync::Arc<AcpManager>>,
    pool_id: String,
) -> Result<ModelPoolSlot, String> {
    let now = provider_cooldown::now_ms();
    let pool = ModelPools::new(app_data(&data))
        .get(&pool_id)
        .map_err(|error| error.wire())?
        .ok_or_else(|| {
            RoutingError::not_found(format!("Unknown routing pool {pool_id:?}")).wire()
        })?;
    let cooldown = ProviderCooldownStore::open(app_data(&data))
        .and_then(|store| store.snapshot())
        .map_err(|error| error.wire())?;
    let accounts = account_availability::snapshot_for_host(
        acp.as_ref(),
        Some(data.store.as_ref()),
        SecretService::global(),
        Some(app_data(&data)),
    )
    .await;
    failure::resolve_effective_slot_with_accounts(&pool, &cooldown, now, Some(&accounts))
        .cloned()
        .map_err(|error| error.wire())
}

/// Unified initial-route decision (Item #238): resolves the complete launch
/// binding for a new session from the shared pools, cooldown table and account
/// availability snapshot. Same DTO and service as `POST /routing/resolve-initial`.
#[tauri::command]
pub async fn routing_resolve_initial(
    data: tauri::State<'_, SharedLiveData>,
    acp: tauri::State<'_, std::sync::Arc<AcpManager>>,
    request: ResolveInitialRouteRequest,
) -> Result<InitialRouteDecision, String> {
    failure::decide_host_initial_route(
        acp.as_ref(),
        Some(data.store.as_ref()),
        SecretService::global(),
        app_data(&data),
        &request.binding,
    )
    .await
    .map_err(|error| error.wire())
}

/// Classify a turn failure, record a quota cooldown when needed, and answer
/// the circuit-breaker plan. The request/outcome DTOs are shared with the web
/// transport (no duplicate contract).
#[tauri::command]
pub async fn routing_record_failure(
    data: tauri::State<'_, SharedLiveData>,
    acp: tauri::State<'_, std::sync::Arc<AcpManager>>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    request: RecordFailureRequest,
) -> Result<RecordFailureOutcome, String> {
    let now = provider_cooldown::now_ms();
    let pools = ModelPools::new(app_data(&data));
    let cooldown = ProviderCooldownStore::open(app_data(&data)).map_err(|error| error.wire())?;
    let accounts = account_availability::snapshot_for_host(
        acp.as_ref(),
        Some(data.store.as_ref()),
        SecretService::global(),
        Some(app_data(&data)),
    )
    .await;
    let outcome = handle_record_failure(&request, &pools, &cooldown, now, Some(&accounts))
        .map_err(|error| error.wire())?;
    if outcome.class == FailureClass::QuotaExhausted && request.current_account_key.is_some() {
        watch::publish_provider_cooldown_changed(relay.as_ref());
    }
    Ok(outcome)
}

#[tauri::command]
pub async fn session_bindings_get(
    data: tauri::State<'_, SharedLiveData>,
    session_id: String,
) -> Result<Option<SessionActiveBinding>, String> {
    SessionBindings::new(app_data(&data))
        .get(&session_id)
        .map_err(|error| error.wire())
}

#[tauri::command]
pub async fn session_bindings_set(
    data: tauri::State<'_, SharedLiveData>,
    session_id: String,
    binding: SessionActiveBinding,
) -> Result<SessionActiveBinding, String> {
    SessionBindings::new(app_data(&data))
        .set(&session_id, binding)
        .map_err(|error| error.wire())
}

#[tauri::command]
pub async fn session_bindings_list(
    data: tauri::State<'_, SharedLiveData>,
) -> Result<BTreeMap<String, SessionActiveBinding>, String> {
    SessionBindings::new(app_data(&data))
        .list()
        .map_err(|error| error.wire())
}

#[allow(dead_code)]
fn _assert_exports(
    pool: &model_pools::ModelPool,
    cd: &provider_cooldown::ProviderCooldown,
) -> bool {
    pool.id == cd.account_key
        && session_bindings::SESSION_BINDINGS_FILE == "session_active_bindings.json"
}
