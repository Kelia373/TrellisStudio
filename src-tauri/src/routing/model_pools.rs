//! Priority routing pools persisted as `<app_data>/model_pools.json`.
//!
//! `auto` is a built-in pool that is never written to disk and can never be
//! deleted or edited. Custom pools hold ordered slots; the same account may
//! appear on several slots (for example with different models).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::RoutingError;

/// File under the host app-data directory.
pub const POOLS_FILE_NAME: &str = "model_pools.json";

/// Process-wide serialization of read-modify-write cycles so two concurrent
/// pool edits cannot overwrite each other.
static POOLS_WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn pools_write_guard() -> MutexGuard<'static, ()> {
    POOLS_WRITE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
/// Built-in zero-config pool id.
pub const AUTO_POOL_ID: &str = "auto";
/// Built-in pool display name (naming law: no vendor or model names).
pub const AUTO_POOL_NAME: &str = "自动路由";

fn yes() -> bool {
    true
}

fn default_transient_retries() -> u32 {
    1
}

fn default_backoff_ms() -> u64 {
    750
}

fn default_cooldown_secs() -> u64 {
    300
}

/// One priority slot inside a custom pool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPoolSlot {
    #[serde(default)]
    pub id: String,
    pub account_id: String,
    pub agent_id: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub require_confirm: bool,
}

impl ModelPoolSlot {
    /// The key used by the shared cooldown table.
    #[must_use]
    pub fn account_key(&self) -> &str {
        self.account_id.trim()
    }

    /// Trim and validate user-provided fields, minting a slot id when absent.
    pub fn normalized(mut self) -> Result<Self, RoutingError> {
        self.account_id = self.account_id.trim().to_string();
        self.agent_id = self.agent_id.trim().to_string();
        self.model_id = self.model_id.trim().to_string();
        self.thinking_level = self
            .thinking_level
            .take()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        if self.account_id.is_empty() {
            return Err(RoutingError::invalid_input(
                "A routing slot needs an account",
            ));
        }
        if self.agent_id.is_empty() {
            return Err(RoutingError::invalid_input("A routing slot needs an agent"));
        }
        if self.model_id.is_empty() {
            return Err(RoutingError::invalid_input("A routing slot needs a model"));
        }
        if self.id.trim().is_empty() {
            self.id = format!("slot_{}", Uuid::new_v4().simple());
        } else {
            self.id = self.id.trim().to_string();
        }
        Ok(self)
    }
}

/// Retry policy for transient failures inside a pool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPoolRetryPolicy {
    #[serde(default = "default_transient_retries")]
    pub transient_retries: u32,
    #[serde(default = "default_backoff_ms")]
    pub backoff_ms: u64,
    #[serde(default = "default_cooldown_secs")]
    pub cooldown_secs: u64,
}

impl Default for ModelPoolRetryPolicy {
    fn default() -> Self {
        Self {
            transient_retries: default_transient_retries(),
            backoff_ms: default_backoff_ms(),
            cooldown_secs: default_cooldown_secs(),
        }
    }
}

/// A routing pool (built-in `auto` or a user-authored custom pool).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelPool {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub entries: Vec<ModelPoolSlot>,
    #[serde(default)]
    pub retry_policy: ModelPoolRetryPolicy,
    #[serde(default)]
    pub built_in: bool,
}

impl ModelPool {
    /// The built-in `auto` pool: no filtering, no automatic switching.
    #[must_use]
    pub fn auto() -> Self {
        Self {
            id: AUTO_POOL_ID.to_string(),
            name: AUTO_POOL_NAME.to_string(),
            entries: Vec::new(),
            retry_policy: ModelPoolRetryPolicy::default(),
            built_in: true,
        }
    }
}

/// Body for creating a custom pool. `id` may be supplied (client-minted) or
/// left absent for the host to mint one.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateModelPoolRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub entries: Vec<ModelPoolSlot>,
    #[serde(default)]
    pub retry_policy: ModelPoolRetryPolicy,
}

/// Body for updating a custom pool.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateModelPoolRequest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub entries: Vec<ModelPoolSlot>,
    #[serde(default)]
    pub retry_policy: ModelPoolRetryPolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PoolsFile {
    #[serde(default)]
    pools: Vec<ModelPool>,
}

/// File-backed model-pool store.
#[derive(Debug, Clone)]
pub struct ModelPools {
    path: PathBuf,
}

impl ModelPools {
    #[must_use]
    pub fn new(app_data: &Path) -> Self {
        Self {
            path: app_data.join(POOLS_FILE_NAME),
        }
    }

    /// Every pool, built-in `auto` first.
    pub fn list(&self) -> Result<Vec<ModelPool>, RoutingError> {
        let mut pools = vec![ModelPool::auto()];
        pools.extend(self.read_custom()?);
        Ok(pools)
    }

    /// One pool by id; `auto` always resolves.
    pub fn get(&self, id: &str) -> Result<Option<ModelPool>, RoutingError> {
        if id == AUTO_POOL_ID {
            return Ok(Some(ModelPool::auto()));
        }
        Ok(self.read_custom()?.into_iter().find(|pool| pool.id == id))
    }

    /// Add a custom pool, minting an id when absent.
    pub fn create(&self, request: CreateModelPoolRequest) -> Result<ModelPool, RoutingError> {
        let _guard = pools_write_guard();
        let mut pools = self.read_custom()?;
        let id = request
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("pool_{}", Uuid::new_v4().simple()));
        if id == AUTO_POOL_ID {
            return Err(RoutingError::invalid_input(
                "`auto` is built in and cannot be replaced",
            ));
        }
        if pools.iter().any(|pool| pool.id == id) {
            return Err(RoutingError::invalid_input(format!(
                "A routing pool with id {id:?} already exists"
            )));
        }
        let pool = validate_pool(ModelPool {
            id,
            name: request.name,
            entries: request.entries,
            retry_policy: request.retry_policy,
            built_in: false,
        })?;
        pools.push(pool.clone());
        self.write_custom(&pools)?;
        Ok(pool)
    }

    /// Replace the name, slots and retry policy of an existing custom pool.
    pub fn update(&self, request: UpdateModelPoolRequest) -> Result<ModelPool, RoutingError> {
        if request.id == AUTO_POOL_ID {
            return Err(RoutingError::invalid_input(
                "`auto` is built in and cannot be edited",
            ));
        }
        let _guard = pools_write_guard();
        let mut pools = self.read_custom()?;
        let index = pools
            .iter()
            .position(|pool| pool.id == request.id)
            .ok_or_else(|| {
                RoutingError::not_found(format!("Unknown routing pool {:?}", request.id))
            })?;
        let pool = validate_pool(ModelPool {
            id: request.id,
            name: request.name,
            entries: request.entries,
            retry_policy: request.retry_policy,
            built_in: false,
        })?;
        pools[index] = pool.clone();
        self.write_custom(&pools)?;
        Ok(pool)
    }

    /// Delete a custom pool. The built-in `auto` pool is never deletable.
    pub fn delete(&self, id: &str) -> Result<bool, RoutingError> {
        if id == AUTO_POOL_ID {
            return Err(RoutingError::invalid_input(
                "`auto` is built in and cannot be deleted",
            ));
        }
        let _guard = pools_write_guard();
        let mut pools = self.read_custom()?;
        let before = pools.len();
        pools.retain(|pool| pool.id != id);
        if pools.len() == before {
            return Ok(false);
        }
        self.write_custom(&pools)?;
        Ok(true)
    }

    fn read_custom(&self) -> Result<Vec<ModelPool>, RoutingError> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(RoutingError::invalid_input(format!(
                    "Could not read routing pools: {error}"
                )))
            }
        };
        let file: PoolsFile = serde_json::from_slice(&bytes).map_err(|error| {
            RoutingError::invalid_input(format!("Routing pools file is not valid JSON: {error}"))
        })?;
        Ok(file
            .pools
            .into_iter()
            .filter(|pool| pool.id != AUTO_POOL_ID)
            .map(|mut pool| {
                pool.built_in = false;
                pool
            })
            .collect())
    }

    fn write_custom(&self, pools: &[ModelPool]) -> Result<(), RoutingError> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                RoutingError::invalid_input(format!(
                    "Could not create routing pool folder: {error}"
                ))
            })?;
        }
        let bytes = serde_json::to_vec_pretty(&PoolsFile {
            pools: pools.to_vec(),
        })
        .map_err(|error| {
            RoutingError::invalid_input(format!("Could not encode routing pools: {error}"))
        })?;
        crate::acp::atomic_file::replace(&self.path, &bytes).map_err(|error| {
            RoutingError::invalid_input(format!("Could not save routing pools: {error}"))
        })
    }
}

fn validate_pool(mut pool: ModelPool) -> Result<ModelPool, RoutingError> {
    pool.name = pool.name.trim().to_string();
    if pool.name.is_empty() {
        return Err(RoutingError::invalid_input("A routing pool needs a name"));
    }
    pool.built_in = false;
    let mut seen_ids = std::collections::BTreeSet::new();
    let mut entries = Vec::with_capacity(pool.entries.len());
    for slot in pool.entries {
        let slot = slot.normalized()?;
        if !seen_ids.insert(slot.id.clone()) {
            return Err(RoutingError::invalid_input(format!(
                "Duplicate slot id {:?}",
                slot.id
            )));
        }
        entries.push(slot);
    }
    pool.entries = entries;
    pool.retry_policy.transient_retries = pool.retry_policy.transient_retries.min(3);
    pool.retry_policy.backoff_ms = pool.retry_policy.backoff_ms.min(10_000);
    pool.retry_policy.cooldown_secs = pool.retry_policy.cooldown_secs.clamp(5, 86_400);
    Ok(pool)
}

#[cfg(test)]
#[path = "model_pools_tests.rs"]
mod tests;
