//! Failure classification, pre-dispatch slot resolution and the circuit
//! breaker decision (Item 222).

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};

use super::model_pools::{
    ModelPool, ModelPoolRetryPolicy, ModelPoolSlot, ModelPools, AUTO_POOL_ID,
};
use super::provider_cooldown::ProviderCooldown;
use super::session_bindings::SessionActiveBinding;
use super::RoutingError;
use crate::acp::account_availability::AccountAvailabilitySnapshot;
use crate::bots::{EngineBinding, EngineKind};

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

/// Every cooldown key that can block `key`: the key itself plus the resolved
/// real account and its legacy aliases. Any one of them being paused or in an
/// effective cooldown blocks the slot; an active / expired alias row never
/// masks a paused real account.
pub(crate) fn cooldown_keys_for(
    key: &str,
    resolved: Option<&crate::acp::account_availability::AccountAvailability>,
) -> Vec<String> {
    let mut keys = Vec::new();
    let mut push = |candidate: &str| {
        let candidate = candidate.trim();
        if !candidate.is_empty() && !keys.iter().any(|existing: &String| existing == candidate) {
            keys.push(candidate.to_string());
        }
    };
    push(key);
    if let Some(account) = resolved {
        push(&account.account_key);
        for legacy in &account.legacy_account_keys {
            push(legacy);
        }
    }
    // The legacy `agent:<configId>` aliases are derivable from the canonical
    // provider key alone. Always include them so a commit/lookup without a
    // freshly probed account snapshot still sees every paused/cooldown row
    // that can block the real account.
    if let Some((provider, _)) = key.trim().split_once(':') {
        let agent_id = match provider {
            crate::acp::account_availability::PROVIDER_CLAUDE => {
                Some(crate::acp::account_availability::CLAUDE_AGENT_ID)
            }
            crate::acp::account_availability::PROVIDER_CODEX => {
                Some(crate::acp::account_availability::CODEX_AGENT_ID)
            }
            crate::acp::account_availability::PROVIDER_ANTIGRAVITY => {
                Some(crate::acp::account_availability::ANTIGRAVITY_AGENT_ID)
            }
            crate::acp::account_availability::PROVIDER_COMMANDCODE => {
                Some(crate::acp::account_availability::COMMANDCODE_AGENT_ID)
            }
            _ => None,
        };
        if let Some(agent_id) = agent_id {
            push(&format!("agent:acp-registry:{agent_id}"));
            push(&format!("agent:{agent_id}"));
        }
    }
    keys
}

pub(crate) fn cooldown_availability_for_keys(
    keys: &[String],
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
) -> Option<SlotAvailability> {
    let mut cooling: Option<SlotAvailability> = None;
    for key in keys {
        let Some(availability) = cooldown_availability(cooldown.get(key), now_ms) else {
            continue;
        };
        if availability == SlotAvailability::Paused {
            return Some(SlotAvailability::Paused);
        }
        if cooling.is_none() {
            cooling = Some(availability);
        }
    }
    cooling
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
    let keys = cooldown_keys_for(key, resolved);
    cooldown_availability_for_keys(&keys, cooldown, now_ms).unwrap_or(SlotAvailability::Available)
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

/// The complete launch binding chosen by the unified initial-route decision.
///
/// Every initial session path (the user's main bot chat, a project-bound bot
/// chat and background dispatch) consumes this one shape, so the slot that is
/// selected, the account/model the engine receives and the binding persisted
/// for the session can never drift apart.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitialRouteDecision {
    pub pool_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
}

impl InitialRouteDecision {
    /// Build the decision for a specific custom-pool slot (for example the
    /// target of a `FailurePlan::Switch`).
    #[must_use]
    pub fn from_slot(pool_id: &str, slot: &ModelPoolSlot) -> Self {
        let account_key = Some(slot.account_key().to_string());
        Self {
            pool_id: pool_id.to_string(),
            slot_id: Some(slot.id.clone()),
            provider_id: account_key
                .as_deref()
                .and_then(|key| key.strip_prefix("provider:"))
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string),
            account_key,
            agent_id: Some(slot.agent_id.clone()),
            model_id: Some(slot.model_id.clone()),
            thinking_level: slot.thinking_level.clone(),
        }
    }

    /// Project this decision onto the session's authoritative binding snapshot.
    #[must_use]
    pub fn to_session_binding(&self) -> SessionActiveBinding {
        SessionActiveBinding {
            account_id: self.account_key.clone(),
            agent_id: self.agent_id.clone().unwrap_or_default(),
            model_id: self.model_id.clone(),
            thinking_level: self.thinking_level.clone(),
            pool_id: (self.pool_id != AUTO_POOL_ID).then(|| self.pool_id.clone()),
        }
    }

    /// Replace a legacy / alias account key with the snapshot's canonical real
    /// account key so decisions, launch records and persisted bindings all pin
    /// the same real account.
    pub fn canonicalize_account_key(&mut self, accounts: &AccountAvailabilitySnapshot) {
        let Some(canonical) = self
            .account_key
            .as_deref()
            .and_then(|key| accounts.canonical_account_key(key))
        else {
            return;
        };
        if self.provider_id.is_none() {
            self.provider_id = provider_from_account_key(Some(&canonical));
        }
        self.account_key = Some(canonical);
    }

    /// Apply this decision to a compiled bot package (cloned for one session).
    pub fn apply_to_bot_package(&self, bot: &mut crate::bots::SessionPackage) {
        let binding = &mut bot.engine_binding;
        if let Some(provider_id) = self
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            binding.kind = EngineKind::OpenCodeApi;
            binding.provider_id = Some(provider_id.to_string());
        } else {
            binding.kind = EngineKind::Acp;
            binding.provider_id = None;
        }
        binding.agent_id = self.agent_id.clone();
        binding.account_id = self.account_key.clone();
        binding.model = self.model_id.clone();
        binding.thought_level = self.thinking_level.clone();
        binding.pool_id = (self.pool_id != AUTO_POOL_ID).then(|| self.pool_id.clone());
    }
}

fn provider_from_account_key(account_key: Option<&str>) -> Option<String> {
    account_key
        .map(str::trim)
        .and_then(|key| key.strip_prefix("provider:"))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// Resolve the effective ACP agent body for a provider-backed binding from the
/// account availability snapshot (registered providers carry their resolved
/// `agent_id`, defaulting to `opencode`).
fn provider_effective_agent_from_accounts(
    provider_id: &str,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Option<String> {
    let snapshot = accounts?;
    let key = format!("provider:{}", provider_id.trim());
    snapshot
        .accounts
        .iter()
        .find(|account| account.account_key == key || (account.provider == "api" && account.account_id == provider_id.trim()))
        .map(|account| account.agent_id.trim().to_string())
        .filter(|agent| !agent.is_empty())
}

/// Availability of a direct-bound `auto` account: the same global cooldown /
/// manual-pause check a routing slot undergoes (credential availability stays
/// the provider launcher's gate, preserving legacy direct bindings).
fn auto_account_availability(
    account_key: Option<&str>,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Option<SlotAvailability> {
    let key = account_key?.trim();
    if key.is_empty() {
        return None;
    }
    let resolved = accounts.and_then(|snapshot| snapshot.resolve_for_slot(key));
    let keys = cooldown_keys_for(key, resolved);
    cooldown_availability_for_keys(&keys, cooldown, now_ms)
}

/// Decide the complete launch binding for a new session from a bot's
/// `EngineBinding` and the live routing/account state.
///
/// - custom pool: the first enabled, routable slot (cooldown + account
///   availability) wins and supplies every launch field;
/// - built-in `auto`: the bot's own binding is normalized into the same shape.
pub fn decide_initial_route(
    engine_binding: &EngineBinding,
    pools: &ModelPools,
    cooldown: &HashMap<String, ProviderCooldown>,
    now_ms: i64,
    accounts: Option<&AccountAvailabilitySnapshot>,
) -> Result<InitialRouteDecision, RoutingError> {
    let pool_id = engine_binding.effective_pool_id();
    if pool_id == AUTO_POOL_ID {
        // Resolve the real, canonical account key at this single routing entry.
        // An unspecified account or a legacy `agent:<configId>` alias must pin
        // the provider's current real account here, never pass an alias into
        // process reuse / launch metadata / persisted bindings.
        let account_key = if let Some(explicit) = engine_binding
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(
                accounts
                    .and_then(|snapshot| snapshot.canonical_account_key(explicit))
                    .unwrap_or_else(|| explicit.to_string()),
            )
        } else if let Some(provider_id) = engine_binding
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            let raw = format!("provider:{provider_id}");
            Some(
                accounts
                    .and_then(|snapshot| snapshot.canonical_account_key(&raw))
                    .unwrap_or(raw),
            )
        } else {
            engine_binding
                .agent_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .and_then(|agent_id| {
                    accounts
                        .and_then(|snapshot| snapshot.resolve_agent_account(agent_id))
                        .map(|account| account.account_key.clone())
                })
        };
        let provider_id = engine_binding
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| provider_from_account_key(account_key.as_deref()));
        if let Some(availability) =
            auto_account_availability(account_key.as_deref(), cooldown, now_ms, accounts)
        {
            if !availability.is_available() {
                let reason = availability
                    .unavailable_reason()
                    .unwrap_or("account is not available");
                return Err(RoutingError::invalid_input(format!(
                    "Account {} cannot be routed in auto: {reason}",
                    account_key.as_deref().unwrap_or_default()
                )));
            }
        }
        let explicit_agent = engine_binding
            .agent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let agent_id = explicit_agent.or_else(|| {
            provider_id
                .as_deref()
                .and_then(|id| provider_effective_agent_from_accounts(id, accounts))
        });
        return Ok(InitialRouteDecision {
            pool_id: AUTO_POOL_ID.to_string(),
            slot_id: None,
            account_key,
            agent_id,
            provider_id,
            model_id: engine_binding
                .model
                .as_deref()
                .map(str::trim)
                .filter(|model| !model.is_empty())
                .map(str::to_string),
            thinking_level: engine_binding
                .thought_level
                .as_deref()
                .map(str::trim)
                .filter(|level| !level.is_empty())
                .map(str::to_string),
        });
    }
    let pool = pools
        .get(pool_id)?
        .ok_or_else(|| RoutingError::not_found(format!("Unknown routing pool {pool_id:?}")))?;
    let slot = resolve_effective_slot_with_accounts(&pool, cooldown, now_ms, accounts)?;
    let mut decision = InitialRouteDecision::from_slot(&pool.id, slot);
    if let Some(snapshot) = accounts {
        decision.canonicalize_account_key(snapshot);
    }
    Ok(decision)
}

/// Shared request DTO for the initial-route decision over every transport.
#[derive(Debug, Clone, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolveInitialRouteRequest {
    pub binding: EngineBinding,
}

/// Build the initial-route decision from the live host sources (real account
/// availability snapshot + shared SQLite cooldown snapshot + real pools store).
pub async fn decide_host_initial_route(
    acp: &crate::acp::AcpManager,
    store: Option<&crate::web::store::WebStore>,
    vault: crate::secrets::SecretService,
    app_data: &std::path::Path,
    binding: &EngineBinding,
) -> Result<InitialRouteDecision, RoutingError> {
    let pools = ModelPools::new(app_data);
    let accounts = crate::acp::account_availability::snapshot_for_host(
        acp,
        store,
        vault.clone(),
        Some(app_data),
    )
    .await;
    // Read the cooldown table AFTER the asynchronous account probes: a pause
    // written while the snapshot was being built must not be masked by a
    // stale pre-probe snapshot.
    let cooldown = super::provider_cooldown::ProviderCooldownStore::open(app_data)
        .and_then(|store| store.snapshot())?;
    let mut decision = decide_initial_route(
        binding,
        &pools,
        &cooldown,
        super::provider_cooldown::now_ms(),
        Some(&accounts),
    )?;
    // A direct OpenCode API provider binding may carry `agentId: null` (the
    // selector's legal shape). Resolve the provider's effective agent body from
    // the provider store first, then the account snapshot, so every persisted
    // session binding has a real `agentId`.
    if decision
        .agent_id
        .as_deref()
        .map(str::trim)
        .is_none_or(str::is_empty)
    {
        let provider_id = decision
            .provider_id
            .clone()
            .or_else(|| provider_from_account_key(decision.account_key.as_deref()))
            .or_else(|| {
                binding
                    .provider_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
            });
        if let Some(provider_id) = provider_id {
            let from_store = store.and_then(|store| {
                crate::acp::api_providers::ApiProviders::new(store, vault.clone())
                    .config_of(&provider_id)
                    .ok()
                    .flatten()
                    .map(|config| config.effective_agent_id().to_string())
            });
            let resolved = from_store
                .filter(|id| !id.trim().is_empty())
                .or_else(|| provider_effective_agent_from_accounts(&provider_id, Some(&accounts)));
            decision.agent_id = resolved;
        }
    }
    Ok(decision)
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
            let canonical_slot = |slot: &ModelPoolSlot| {
                let mut slot = slot.clone();
                if let Some(canonical) = accounts
                    .and_then(|snapshot| snapshot.canonical_account_key(slot.account_key()))
                {
                    slot.account_id = canonical;
                }
                slot
            };
            match next {
                Some(slot) if slot.require_confirm => FailurePlan::ConfirmSwitch {
                    slot: canonical_slot(slot),
                    cooled_account_key: cooled,
                    reason: Some("Quota exhausted on the current account".to_string()),
                },
                Some(slot) => FailurePlan::Switch {
                    slot: canonical_slot(slot),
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
    // Keep one cooldown row per real account: a legacy `agent:<configId>`
    // alias is normalized through the host account snapshot before it is
    // written or compared with the pool's canonical slots.
    let current_account_key = current_account_key
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(|key| {
            accounts
                .and_then(|snapshot| snapshot.canonical_account_key(key))
                .unwrap_or_else(|| key.to_string())
        });
    if class == FailureClass::QuotaExhausted {
        if let Some(key) = current_account_key.as_deref() {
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
        current_account_key.as_deref(),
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
