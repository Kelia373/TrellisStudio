//! Failure classification, pre-dispatch slot resolution and the circuit
//! breaker decision (Item 222).

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};

use super::model_pools::{ModelPool, ModelPoolRetryPolicy, ModelPoolSlot, AUTO_POOL_ID};
use super::provider_cooldown::ProviderCooldown;
use super::RoutingError;
use crate::acp::account_availability::AccountAvailabilitySnapshot;

/// Logical-turn transient retry budget (turn id -> retries already used).
/// The host is the single owner of the retry budget: renderer callers send
/// the logical turn id with every failure report and simply follow the plan.
static TRANSIENT_RETRIES_USED: LazyLock<Mutex<HashMap<String, u32>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Forget the retry budget for one logical turn (cancel/delete or a finished
/// turn).
pub fn reset_turn_retry_budget(turn_id: &str) {
    if let Ok(mut map) = TRANSIENT_RETRIES_USED.lock() {
        map.remove(turn_id);
    }
}

/// Test-only: clear every logical turn's retry budget.
pub fn reset_all_turn_retry_budgets() {
    if let Ok(mut map) = TRANSIENT_RETRIES_USED.lock() {
        map.clear();
    }
}

fn take_transient_retry_budget(turn_id: &str, limit: u32) -> bool {
    let Ok(mut map) = TRANSIENT_RETRIES_USED.lock() else {
        return false;
    };
    let entry = map.entry(turn_id.to_string()).or_insert(0);
    if *entry >= limit {
        return false;
    }
    *entry += 1;
    true
}

/// How a turn failure should be treated by the circuit breaker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    /// Temporary network / 5xx hiccup: retry once on the same channel.
    Transient,
    /// 429 / quota / plan / weekly limit: cool the account and switch slot.
    QuotaExhausted,
    /// Anything else: surface the error, leave routing untouched.
    Fatal,
}

/// Classify a provider/gateway failure message and optional error code.
#[must_use]
pub fn classify_failure(message: &str, code: Option<&str>) -> FailureClass {
    let lower = message.to_ascii_lowercase();
    let code_lower = code.unwrap_or_default().to_ascii_lowercase();

    if code_lower.contains("provider_quota_exceeded")
        || code_lower.contains("provider_session_limit")
    {
        return FailureClass::QuotaExhausted;
    }
    if code_lower.contains("provider_request_rejected") {
        return FailureClass::Fatal;
    }

    const QUOTA_WORDS: [&str; 21] = [
        "429",
        "too many requests",
        "rate limit",
        "rate-limit",
        "ratelimit",
        "quota",
        "usage limit",
        "plan limit",
        "weekly limit",
        "weekly pool",
        "insufficient credit",
        "credit balance",
        "insufficient balance",
        "billing",
        "套餐",
        "额度",
        "配额",
        "周池",
        "上限",
        "余额不足",
        "限流",
    ];
    if QUOTA_WORDS.iter().any(|word| lower.contains(word)) {
        return FailureClass::QuotaExhausted;
    }

    const TRANSIENT_WORDS: [&str; 18] = [
        "timeout",
        "timed out",
        "temporarily unavailable",
        "overloaded",
        "overload",
        "connection reset",
        "connection refused",
        "connection closed",
        "connection error",
        "network",
        "econnreset",
        "econnrefused",
        "etimedout",
        "socket hang up",
        "service unavailable",
        "bad gateway",
        "gateway timeout",
        " 500",
    ];
    if TRANSIENT_WORDS.iter().any(|word| lower.contains(word)) {
        return FailureClass::Transient;
    }
    for status in ["500", "502", "503", "504"] {
        if contains_status(&lower, status) {
            return FailureClass::Transient;
        }
    }
    FailureClass::Fatal
}

fn contains_status(lower: &str, status: &str) -> bool {
    let mut from = 0;
    while let Some(found) = lower[from..].find(status) {
        let start = from + found;
        let end = start + status.len();
        let before_ok = start == 0
            || lower[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_ascii_alphanumeric());
        let after_ok = lower[end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        if before_ok && after_ok {
            return true;
        }
        from = end;
    }
    false
}

/// Availability of one slot at a point in time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum SlotAvailability {
    Available,
    Disabled,
    Paused,
    Cooldown { until_ts: i64 },
    /// The account's credentials, enablement or sign-in state make it
    /// non-schedulable (Item 234). `reason` is user-readable.
    Unavailable { reason: String },
}

impl SlotAvailability {
    #[must_use]
    pub fn is_available(&self) -> bool {
        matches!(self, Self::Available)
    }

    /// The user-readable reason a slot is not available, if any.
    #[must_use]
    pub fn unavailable_reason(&self) -> Option<&str> {
        match self {
            Self::Unavailable { reason } => Some(reason),
            Self::Disabled => Some("slot is disabled"),
            Self::Paused => Some("account is paused"),
            Self::Cooldown { .. } => Some("account is cooling down"),
            Self::Available => None,
        }
    }
}

fn cooldown_availability(
    cooldown: Option<&ProviderCooldown>,
    now_ms: i64,
) -> Option<SlotAvailability> {
    match cooldown {
        None => None,
        Some(row) if row.is_available(now_ms) => None,
        Some(row) => Some(match row.status {
            super::provider_cooldown::CooldownStatus::Paused => SlotAvailability::Paused,
            super::provider_cooldown::CooldownStatus::Cooldown => SlotAvailability::Cooldown {
                until_ts: row.until_ts.unwrap_or(i64::MAX),
            },
            super::provider_cooldown::CooldownStatus::Active => SlotAvailability::Available,
        }),
    }
}

/// Availability of `slot` against the shared cooldown snapshot plus the
/// account availability snapshot. Signed-out, missing-key and disabled
/// accounts are `Unavailable` and never routable.
#[must_use]
pub fn slot_availability_with_accounts(
    slot: &ModelPoolSlot,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> SlotAvailability {
    if !slot.enabled {
        return SlotAvailability::Disabled;
    }
    let key = slot.account_key();
    let resolved = accounts.and_then(|snapshot| snapshot.resolve_for_slot(key));
    if let Some(snapshot) = accounts {
        if let Some(reason) = snapshot.slot_unavailable_reason(key) {
            return SlotAvailability::Unavailable { reason };
        }
    }
    let row = cooldown
        .get(key)
        .or_else(|| resolved.and_then(|account| cooldown.get(&account.account_key)));
    cooldown_availability(row, now_ms).unwrap_or(SlotAvailability::Available)
}

/// Availability of `slot` against the shared cooldown snapshot.
#[must_use]
pub fn slot_availability(
    slot: &ModelPoolSlot,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
) -> SlotAvailability {
    slot_availability_with_accounts(slot, cooldown, now_ms, None)
}

/// The first enabled, routable slot of a pool, in priority order, using the
/// account availability snapshot.
pub fn resolve_effective_slot_with_accounts<'a>(
    pool: &'a ModelPool,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Result<&'a ModelPoolSlot, RoutingError> {
    if pool.id == AUTO_POOL_ID {
        return Err(RoutingError::invalid_input(
            "The auto pool does not resolve to a fixed slot; the session's own model is used",
        ));
    }
    pool.entries
        .iter()
        .find(|slot| {
            slot_availability_with_accounts(slot, cooldown, now_ms, accounts).is_available()
        })
        .ok_or_else(|| RoutingError::pool_exhausted(&pool.id))
}

/// The first enabled, routable slot of a pool, in priority order.
pub fn resolve_effective_slot<'a>(
    pool: &'a ModelPool,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
) -> Result<&'a ModelPoolSlot, RoutingError> {
    resolve_effective_slot_with_accounts(pool, cooldown, now_ms, None)
}

/// What the circuit breaker wants the caller to do after a failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "action")]
pub enum FailurePlan {
    /// Back off and retry the same channel once.
    RetrySame { backoff_ms: u64, reason: String },
    /// Cool the account down; switch to the next usable slot automatically.
    Switch {
        slot: ModelPoolSlot,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cooled_account_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Cool the account down; ask the user before switching to this slot.
    ConfirmSwitch {
        slot: ModelPoolSlot,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cooled_account_key: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// No routable slot remains (or `auto` does not auto-switch).
    Exhausted {
        pool_id: String,
        cooled_account_key: Option<String>,
    },
    /// Leave routing untouched and surface the error.
    ReportOnly { cooled_account_key: Option<String> },
}

/// Retry policy for a pool (`auto` or a deleted pool uses the built-in
/// default policy).
#[must_use]
fn retry_policy_for(pool: Option<&ModelPool>) -> ModelPoolRetryPolicy {
    pool.map_or_else(ModelPoolRetryPolicy::default, |pool| {
        pool.retry_policy.clone()
    })
}

/// Decide what to do after a failure.
///
/// `current_account_key` is the account that failed (used to skip the current
/// slot even before its cooldown row is written). `retries_used` is how many
/// same-channel transient retries this logical turn already consumed; the
/// pool's `retry_policy.transient_retries` is the exact budget. `pool` is
/// `None` for the `auto` pool or a deleted pool: `auto` never auto-switches.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn plan_after_failure_with_budget(
    pool_id: &str,
    pool: Option<&ModelPool>,
    current_account_key: Option<&str>,
    class: FailureClass,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    retries_used: u32,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> FailurePlan {
    match class {
        FailureClass::Fatal => FailurePlan::ReportOnly {
            cooled_account_key: None,
        },
        FailureClass::Transient => {
            let policy = retry_policy_for(pool);
            if retries_used < policy.transient_retries {
                FailurePlan::RetrySame {
                    backoff_ms: policy.backoff_ms,
                    reason: format!(
                        "Temporary network or server error; retrying the same channel (attempt {}/{})",
                        retries_used + 1,
                        policy.transient_retries
                    ),
                }
            } else {
                FailurePlan::ReportOnly {
                    cooled_account_key: None,
                }
            }
        }
        FailureClass::QuotaExhausted => {
            let cooled = current_account_key.map(str::to_string);
            if pool_id == AUTO_POOL_ID {
                return FailurePlan::Exhausted {
                    pool_id: pool_id.to_string(),
                    cooled_account_key: cooled,
                };
            }
            let Some(pool) = pool else {
                return FailurePlan::Exhausted {
                    pool_id: pool_id.to_string(),
                    cooled_account_key: cooled,
                };
            };
            let next = pool.entries.iter().find(|slot| {
                // Skip the failing account even before its cooldown row lands.
                if current_account_key.is_some_and(|key| slot.account_key() == key) {
                    return false;
                }
                slot_availability_with_accounts(slot, cooldown, now_ms, accounts).is_available()
            });
            match next {
                Some(slot) if slot.require_confirm => FailurePlan::ConfirmSwitch {
                    slot: slot.clone(),
                    cooled_account_key: cooled,
                    reason: Some("Quota exhausted on the current account".to_string()),
                },
                Some(slot) => FailurePlan::Switch {
                    slot: slot.clone(),
                    cooled_account_key: cooled,
                    reason: Some("Quota exhausted on the current account".to_string()),
                },
                None => FailurePlan::Exhausted {
                    pool_id: pool.id.clone(),
                    cooled_account_key: cooled,
                },
            }
        }
    }
}

/// Legacy boolean wrapper: `retried == false` means zero retries consumed,
/// `retried == true` means one retry consumed. Honors the pool's configured
/// `transient_retries` budget.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn plan_after_failure_with_accounts(
    pool_id: &str,
    pool: Option<&ModelPool>,
    current_account_key: Option<&str>,
    class: FailureClass,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    retried: bool,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> FailurePlan {
    plan_after_failure_with_budget(
        pool_id,
        pool,
        current_account_key,
        class,
        cooldown,
        now_ms,
        u32::from(retried),
        accounts,
    )
}

/// Decide what to do after a failure, without account availability filtering
/// (legacy callers / unit tests).
#[must_use]
pub fn plan_after_failure(
    pool_id: &str,
    pool: Option<&ModelPool>,
    current_account_key: Option<&str>,
    class: FailureClass,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    retried: bool,
) -> FailurePlan {
    plan_after_failure_with_accounts(
        pool_id,
        pool,
        current_account_key,
        class,
        cooldown,
        now_ms,
        retried,
        None,
    )
}

/// Compute the cooldown expiry for a pool (`now + cooldown_secs * 1000`).
#[must_use]
pub fn cooldown_until(pool: Option<&ModelPool>, now_ms: i64) -> i64 {
    let secs = pool.map_or(300, |pool| pool.retry_policy.cooldown_secs);
    now_ms.saturating_add(i64::try_from(secs.saturating_mul(1000)).unwrap_or(i64::MAX))
}

/// Record a quota failure in the store and plan the next move, using the
/// account availability snapshot for the next-slot decision and the logical
/// `turn_id` to enforce the pool's `transient_retries` budget.
#[allow(clippy::too_many_arguments)]
pub fn record_and_plan_for_turn(
    pools: &super::model_pools::ModelPools,
    cooldown_store: &super::provider_cooldown::ProviderCooldownStore,
    pool_id: &str,
    current_account_key: Option<&str>,
    class: FailureClass,
    now_ms: i64,
    turn_id: Option<&str>,
    retried: bool,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Result<FailurePlan, RoutingError> {
    let pool = if pool_id == AUTO_POOL_ID {
        None
    } else {
        pools.get(pool_id)?
    };
    if class == FailureClass::QuotaExhausted {
        if let Some(key) = current_account_key.filter(|key| !key.trim().is_empty()) {
            cooldown_store.record_limit(
                key,
                "Quota or rate limit exhausted",
                cooldown_until(pool.as_ref(), now_ms),
                now_ms,
            )?;
        }
    }
    let snapshot = cooldown_store.snapshot()?;
    let retries_used = match (
        class,
        turn_id.map(str::trim).filter(|id| !id.is_empty()),
    ) {
        (FailureClass::Transient, Some(turn)) => {
            let limit = retry_policy_for(pool.as_ref()).transient_retries;
            if take_transient_retry_budget(turn, limit) {
                0
            } else {
                limit
            }
        }
        _ => u32::from(retried),
    };
    Ok(plan_after_failure_with_budget(
        pool_id,
        pool.as_ref(),
        current_account_key,
        class,
        &snapshot,
        now_ms,
        retries_used,
        accounts,
    ))
}

/// Record a quota failure in the store and plan the next move, using the
/// account availability snapshot for the next-slot decision.
#[allow(clippy::too_many_arguments)]
pub fn record_and_plan_with_accounts(
    pools: &super::model_pools::ModelPools,
    cooldown_store: &super::provider_cooldown::ProviderCooldownStore,
    pool_id: &str,
    current_account_key: Option<&str>,
    class: FailureClass,
    now_ms: i64,
    retried: bool,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Result<FailurePlan, RoutingError> {
    record_and_plan_for_turn(
        pools,
        cooldown_store,
        pool_id,
        current_account_key,
        class,
        now_ms,
        None,
        retried,
        accounts,
    )
}

/// Record a quota failure in the store and plan the next move.
pub fn record_and_plan(
    pools: &super::model_pools::ModelPools,
    cooldown_store: &super::provider_cooldown::ProviderCooldownStore,
    pool_id: &str,
    current_account_key: Option<&str>,
    class: FailureClass,
    now_ms: i64,
    retried: bool,
) -> Result<FailurePlan, RoutingError> {
    record_and_plan_with_accounts(
        pools,
        cooldown_store,
        pool_id,
        current_account_key,
        class,
        now_ms,
        retried,
        None,
    )
}

/// Shared business DTO for recording a turn failure over every transport
/// (Tauri IPC and `/routing/record-failure`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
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
    /// Logical turn id; the host tracks the transient retry budget per turn.
    #[serde(default)]
    pub turn_id: Option<String>,
}

/// Shared business DTO returned by every failure-report transport.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RecordFailureOutcome {
    pub class: FailureClass,
    pub plan: FailurePlan,
}

/// Classify, record any quota cooldown, enforce the logical turn's transient
/// retry budget, and answer the circuit-breaker plan.
pub fn handle_record_failure(
    request: &RecordFailureRequest,
    pools: &super::model_pools::ModelPools,
    cooldown_store: &super::provider_cooldown::ProviderCooldownStore,
    now_ms: i64,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Result<RecordFailureOutcome, RoutingError> {
    let pool_id = request
        .pool_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(AUTO_POOL_ID);
    let class = request
        .class
        .unwrap_or_else(|| classify_failure(&request.message, request.code.as_deref()));
    if class != FailureClass::Transient {
        if let Some(turn) = request.turn_id.as_deref().map(str::trim) {
            reset_turn_retry_budget(turn);
        }
    }
    let plan = record_and_plan_for_turn(
        pools,
        cooldown_store,
        pool_id,
        request.current_account_key.as_deref(),
        class,
        now_ms,
        request.turn_id.as_deref(),
        request.retried,
        accounts,
    )?;
    Ok(RecordFailureOutcome { class, plan })
}

#[cfg(test)]
#[path = "failure_tests.rs"]
mod tests;
