//! Tauri transports for model pools, shared provider cooldown, routing
//! decisions and per-session active bindings (Item 222).
//!
//! The capability of record is the shared [`crate::routing`] module; the web
//! routes in `web::routing_api` call the same services.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::acp::account_availability::{self, AccountAvailabilitySnapshot};
use crate::acp::AcpManager;
use crate::remote::SharedLiveData;
use crate::routing::{
    classify_failure, failure, model_pools, provider_cooldown, session_bindings,
    CreateModelPoolRequest, FailureClass, FailurePlan, ModelPool, ModelPoolSlot, ModelPools,
    ProviderCooldown, ProviderCooldownStore, RoutingError, SessionActiveBinding, SessionBindings,
    UpdateModelPoolRequest, AUTO_POOL_ID,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordFailureRequest {
    #[serde(default)]
    pub pool_id: Option<String>,
    #[serde(default)]
    pub current_account_key: Option<String>,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub retried: bool,
    /// Pre-classified class, used by callers that already read a provider code.
    #[serde(default)]
    pub class: Option<FailureClass>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordFailureOutcome {
    pub class: FailureClass,
    pub plan: FailurePlan,
}

/// Classify a turn failure, record a quota cooldown when needed, and answer
/// the circuit-breaker plan.
#[tauri::command]
pub async fn routing_record_failure(
    data: tauri::State<'_, SharedLiveData>,
    acp: tauri::State<'_, std::sync::Arc<AcpManager>>,
    relay: tauri::State<'_, std::sync::Arc<WsRelaySink>>,
    request: RecordFailureRequest,
) -> Result<RecordFailureOutcome, String> {
    let pool_id = request
        .pool_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(AUTO_POOL_ID);
    let class = request
        .class
        .unwrap_or_else(|| classify_failure(&request.message, request.code.as_deref()));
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
    let plan = failure::record_and_plan_with_accounts(
        &pools,
        &cooldown,
        pool_id,
        request.current_account_key.as_deref(),
        class,
        now,
        request.retried,
        Some(&accounts),
    )
    .map_err(|error| error.wire())?;
    if class == FailureClass::QuotaExhausted && request.current_account_key.is_some() {
        watch::publish_provider_cooldown_changed(relay.as_ref());
    }
    Ok(RecordFailureOutcome { class, plan })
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
