//! Model pools, shared provider cooldown and routing decisions (Item 222).
//!
//! This module is Tauri-free so the desktop shell, `troupe-server` and unit
//! tests share one implementation:
//!
//! - [`model_pools`] persists user-authored priority pools plus the built-in
//!   `auto` pool;
//! - [`provider_cooldown`] keeps the global SQLite cooldown/pause table;
//! - [`failure`] classifies provider failures and decides whether to retry,
//!   switch slot, ask for confirmation, or report exhaustion;
//! - [`session_bindings`] stores each session's own active binding so editing
//!   a Bot's defaults never breaks existing chats (Item 221).

pub mod failure;
pub mod model_pools;
pub mod provider_cooldown;
pub mod session_bindings;

pub use failure::{
    classify_failure, decide_host_initial_route, decide_initial_route, handle_record_failure,
    plan_after_failure, plan_after_failure_with_accounts, plan_after_failure_with_budget,
    record_and_plan_for_turn, reset_all_turn_retry_budgets, reset_turn_retry_budget,
    resolve_effective_slot, resolve_effective_slot_with_accounts, slot_availability,
    slot_availability_with_accounts, FailureClass, FailurePlan, InitialRouteDecision,
    RecordFailureOutcome, RecordFailureRequest, ResolveInitialRouteRequest, SlotAvailability,
};
pub use model_pools::{
    CreateModelPoolRequest, ModelPool, ModelPoolRetryPolicy, ModelPoolSlot, ModelPools,
    UpdateModelPoolRequest, AUTO_POOL_ID, AUTO_POOL_NAME,
};
pub use provider_cooldown::{CooldownStatus, ProviderCooldown, ProviderCooldownStore};
pub use session_bindings::{SessionActiveBinding, SessionBindings};

use serde::{Deserialize, Serialize};

/// Structured routing error shared by IPC and WS/HTTP transports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pool_id: Option<String>,
}

impl RoutingError {
    #[must_use]
    pub fn pool_exhausted(pool_id: &str) -> Self {
        Self {
            code: "POOL_EXHAUSTED".to_string(),
            message: format!(
                "Every slot in routing pool {pool_id:?} is paused, cooling down or disabled"
            ),
            pool_id: Some(pool_id.to_string()),
        }
    }

    #[must_use]
    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self {
            code: "ROUTING_INVALID_INPUT".to_string(),
            message: message.into(),
            pool_id: None,
        }
    }

    #[must_use]
    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            code: "ROUTING_NOT_FOUND".to_string(),
            message: message.into(),
            pool_id: None,
        }
    }

    /// Stable string error for `Result<T, String>` Tauri commands: the code is
    /// kept as a prefix so the renderer can recover the structured code.
    #[must_use]
    pub fn wire(&self) -> String {
        format!("{}: {}", self.code, self.message)
    }
}

impl std::fmt::Display for RoutingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RoutingError {}

/// Split a prefixed wire error back into `(code, message)`.
#[must_use]
pub fn split_wire_error(error: &str) -> (Option<String>, String) {
    if let Some((code, rest)) = error.split_once(": ") {
        if !code.is_empty()
            && code
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        {
            return (Some(code.to_string()), rest.to_string());
        }
    }
    (None, error.to_string())
}
