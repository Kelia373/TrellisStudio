//! Per-session active bindings, decoupled from `bot.json` (Item 221).
//!
//! Editing a Bot's default routing only affects new sessions and dispatch.
//! Every existing session keeps its own `{ accountId, agentId, modelId,
//! thinkingLevel, poolId }` snapshot here so it can always resume or hot-switch.

use std::collections::BTreeMap;
#[cfg(test)]
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::RoutingError;

/// File under the host app-data directory.
pub const SESSION_BINDINGS_FILE: &str = "session_active_bindings.json";

/// Process-wide serialization of read-modify-write cycles. `SessionBindings`
/// values are constructed per call, so the guard cannot live on the value: one
/// shared lock keeps two concurrent `set`/`delete` calls from overwriting each
/// other's read-modify-write.
static BINDINGS_WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn bindings_write_guard() -> MutexGuard<'static, ()> {
    BINDINGS_WRITE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
static FAIL_NEXT_BINDING_WRITE_FOR: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Test seam: make the next session-binding write for `session_id` fail
/// before touching disk, modeling a host binding persistence failure for
/// rollback coverage. Scoped by session id so parallel tests never overwrite or
/// consume another test's armed failure.
#[cfg(test)]
pub(crate) fn fail_next_write_for_test(session_id: &str) {
    FAIL_NEXT_BINDING_WRITE_FOR
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(session_id.to_string());
}

/// The model channel a session is actually running on.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionActiveBinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default)]
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool_id: Option<String>,
}

impl SessionActiveBinding {
    /// The effective pool id: absent means the built-in `auto` pool.
    #[must_use]
    pub fn effective_pool_id(&self) -> &str {
        self.pool_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(super::model_pools::AUTO_POOL_ID)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct BindingsFile {
    #[serde(default)]
    bindings: BTreeMap<String, SessionActiveBinding>,
}

/// File-backed per-session active binding store.
#[derive(Debug, Clone)]
pub struct SessionBindings {
    path: PathBuf,
}

impl SessionBindings {
    #[must_use]
    pub fn new(app_data: &Path) -> Self {
        Self {
            path: app_data.join(SESSION_BINDINGS_FILE),
        }
    }

    pub fn get(&self, session_id: &str) -> Result<Option<SessionActiveBinding>, RoutingError> {
        Ok(self.read()?.remove(session_id))
    }

    pub fn list(&self) -> Result<BTreeMap<String, SessionActiveBinding>, RoutingError> {
        self.read()
    }

    pub fn set(
        &self,
        session_id: &str,
        binding: SessionActiveBinding,
    ) -> Result<SessionActiveBinding, RoutingError> {
        let id = session_id.trim();
        if id.is_empty() {
            return Err(RoutingError::invalid_input("sessionId is required"));
        }
        #[cfg(test)]
        {
            let mut targets = FAIL_NEXT_BINDING_WRITE_FOR
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if targets.remove(id) {
                return Err(RoutingError::invalid_input(
                    "Could not save session bindings: injected write failure",
                ));
            }
        }
        let _guard = bindings_write_guard();
        let mut bindings = self.read()?;
        let mut binding = binding;
        binding.account_id = binding
            .account_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        binding.agent_id = binding.agent_id.trim().to_string();
        binding.model_id = binding
            .model_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        binding.thinking_level = binding
            .thinking_level
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        binding.pool_id = binding
            .pool_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        if binding.agent_id.is_empty() {
            return Err(RoutingError::invalid_input("agentId is required"));
        }
        bindings.insert(id.to_string(), binding.clone());
        self.write(&bindings)?;
        Ok(binding)
    }

    pub fn delete(&self, session_id: &str) -> Result<bool, RoutingError> {
        let id = session_id.trim();
        if id.is_empty() {
            return Ok(false);
        }
        let _guard = bindings_write_guard();
        let mut bindings = self.read()?;
        if bindings.remove(id).is_none() {
            return Ok(false);
        }
        self.write(&bindings)?;
        Ok(true)
    }

    fn read(&self) -> Result<BTreeMap<String, SessionActiveBinding>, RoutingError> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(BTreeMap::new())
            }
            Err(error) => {
                return Err(RoutingError::invalid_input(format!(
                    "Could not read session bindings: {error}"
                )))
            }
        };
        let file: BindingsFile = serde_json::from_slice(&bytes).map_err(|error| {
            RoutingError::invalid_input(format!("Session bindings file is not valid JSON: {error}"))
        })?;
        Ok(file.bindings)
    }

    fn write(&self, bindings: &BTreeMap<String, SessionActiveBinding>) -> Result<(), RoutingError> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                RoutingError::invalid_input(format!(
                    "Could not create session bindings folder: {error}"
                ))
            })?;
        }
        let bytes = serde_json::to_vec_pretty(&BindingsFile {
            bindings: bindings.clone(),
        })
        .map_err(|error| {
            RoutingError::invalid_input(format!("Could not encode session bindings: {error}"))
        })?;
        crate::acp::atomic_file::replace(&self.path, &bytes).map_err(|error| {
            RoutingError::invalid_input(format!("Could not save session bindings: {error}"))
        })
    }
}

#[cfg(test)]
#[path = "session_bindings_tests.rs"]
mod tests;
