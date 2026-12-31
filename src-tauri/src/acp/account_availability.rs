//! One backend source of truth for account availability (Item 234).
//!
//! Every scheduler and selector decision about "can this account be used?"
//! reads a snapshot built here from the real credential stores:
//!
//! - Claude Code, Codex, Antigravity and Command Code account snapshots
//!   (each already probes its real CLI / token / encrypted credential state);
//! - saved API providers and their vault keys (`ApiProviders::list`);
//! - the shared SQLite provider cooldown table.
//!
//! The snapshot separates the real account id from any agent-config id and
//! keeps the legacy `agent:<configId>` slot keys as aliases on the accounts
//! they came from, so old routing pools keep resolving while new slots use the
//! real account key (`claude:<id>`, `codex:<id>`, `antigravity:<id>`,
//! `commandcode:<id>`, `provider:<id>`).

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::acp::api_providers::{ApiProviderView, ApiProviders};
use crate::acp::AcpManager;
use crate::routing::provider_cooldown::now_ms;
use crate::routing::{ProviderCooldown, ProviderCooldownStore};
use crate::secrets::SecretService;
use crate::web::store::WebStore;

/// Provider ids used in the snapshot.
pub const PROVIDER_CLAUDE: &str = "claude";
pub const PROVIDER_CODEX: &str = "codex";
pub const PROVIDER_ANTIGRAVITY: &str = "antigravity";
pub const PROVIDER_COMMANDCODE: &str = "commandcode";
pub const PROVIDER_API: &str = "api";

/// Prefix of an API provider's routing-pool account key.
pub const PROVIDER_KEY_PREFIX: &str = "provider:";

/// Canonical agent ids for the OAuth providers.
pub const CLAUDE_AGENT_ID: &str = "claude-acp";
pub const CODEX_AGENT_ID: &str = "codex-acp";
pub const ANTIGRAVITY_AGENT_ID: &str = "antigravity-acp";
pub const COMMANDCODE_AGENT_ID: &str = "command-code-acp";

/// Credential / enablement state of one account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    SignedIn,
    SignedOut,
    Unknown,
    MissingCredentials,
    Disabled,
}

/// The cooldown view embedded in an account snapshot entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountCooldown {
    pub status: crate::routing::CooldownStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ts: Option<i64>,
    pub updated_at: i64,
}

impl From<&ProviderCooldown> for AccountCooldown {
    fn from(row: &ProviderCooldown) -> Self {
        Self {
            status: row.status,
            reason: row.reason.clone(),
            until_ts: row.until_ts,
            updated_at: row.updated_at,
        }
    }
}

/// One account's availability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountAvailability {
    /// Stable routing-pool / cooldown key: `<provider>:<real account id>` or
    /// `provider:<api provider id>`.
    pub account_key: String,
    /// The real account id (or API provider id), decoupled from agent configs.
    pub account_id: String,
    /// Vendor id (`claude`, `codex`, `antigravity`, `commandcode`, `api`).
    pub provider: String,
    /// Canonical agent id this account can start.
    pub agent_id: String,
    pub display_name: String,
    pub status: AccountStatus,
    /// Whether this is the provider's current default / effective account.
    pub is_default: bool,
    /// The provider's current effective account id, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_account_id: Option<String>,
    /// Credentials are valid enough to create a session.
    pub can_create_session: bool,
    /// The account can be routed to right now (credentials plus cooldown).
    pub can_route: bool,
    /// Models exposed by this account (API providers only; OAuth models come
    /// from the agent's advertised catalog).
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown: Option<AccountCooldown>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    /// Legacy routing slot keys that resolve to this account (`agent:<id>`).
    #[serde(default)]
    pub legacy_account_keys: Vec<String>,
}

impl AccountAvailability {
    /// Whether a routing pool may pick this account right now.
    #[must_use]
    pub fn is_schedulable(&self) -> bool {
        self.can_create_session && self.can_route
    }
}

/// The complete account availability snapshot every surface consumes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountAvailabilitySnapshot {
    pub generated_at: i64,
    pub accounts: Vec<AccountAvailability>,
    /// Provider id -> the provider's currently effective account id.
    #[serde(default)]
    pub current_accounts: BTreeMap<String, String>,
}

fn preferred_account(
    candidates: Vec<&AccountAvailability>,
) -> Option<&AccountAvailability> {
    candidates
        .iter()
        .copied()
        .find(|account| account.is_default && account.can_create_session)
        .or_else(|| {
            candidates
                .iter()
                .copied()
                .find(|account| account.can_create_session)
        })
        .or_else(|| candidates.first().copied())
}

impl AccountAvailabilitySnapshot {
    /// All accounts whose legacy keys or canonical key match `key`. For a legacy
    /// `agent:<config>` key several OAuth accounts of the same provider match.
    #[must_use]
    pub fn candidates_for_slot(&self, key: &str) -> Vec<&AccountAvailability> {
        let key = key.trim();
        if key.is_empty() {
            return Vec::new();
        }
        let direct: Vec<&AccountAvailability> = self
            .accounts
            .iter()
            .filter(|account| account.account_key == key)
            .collect();
        if !direct.is_empty() {
            return direct;
        }
        self.accounts
            .iter()
            .filter(|account| account.legacy_account_keys.iter().any(|legacy| legacy == key))
            .collect()
    }

    /// Resolve a slot key to the account that actually serves it. A legacy
    /// `agent:` key prefers the signed-in default account, then any signed-in
    /// account, then the first matching (signed-out) account so callers can
    /// still explain why it is unavailable.
    #[must_use]
    pub fn resolve_for_slot(&self, key: &str) -> Option<&AccountAvailability> {
        preferred_account(self.candidates_for_slot(key))
    }

    /// Resolve an agent config id to the real account it currently serves.
    /// Legacy `agent:` aliases resolve through the account's alias list; a
    /// custom config id that carries the canonical agent id (`my:claude-acp`)
    /// still resolves to that provider's preferred real account.
    #[must_use]
    pub fn resolve_agent_account(&self, agent_id: &str) -> Option<&AccountAvailability> {
        let id = agent_id.trim();
        if id.is_empty() {
            return None;
        }
        let alias = format!("agent:{id}");
        let direct = self.candidates_for_slot(&alias);
        if !direct.is_empty() {
            return preferred_account(direct);
        }
        let lower = id.to_ascii_lowercase();
        let fallback: Vec<&AccountAvailability> = self
            .accounts
            .iter()
            .filter(|account| {
                let canonical = account.agent_id.trim().to_ascii_lowercase();
                !canonical.is_empty() && (lower == canonical || lower.contains(&canonical))
            })
            .collect();
        preferred_account(fallback)
    }

    /// The canonical routing/cooldown key (`commandcode:b`, `provider:x`, ...)
    /// for a slot key or legacy `agent:` alias, when the snapshot knows it.
    #[must_use]
    pub fn canonical_account_key(&self, key: &str) -> Option<String> {
        self.resolve_for_slot(key)
            .map(|account| account.account_key.clone())
    }

    /// Why a routing slot key cannot be used for credential / account reasons.
    /// Cooldowns are handled separately by the routing failure classifier so
    /// cooling accounts keep their `cooldown`/`paused` state.
    #[must_use]
    pub fn slot_unavailable_reason(&self, key: &str) -> Option<String> {
        let key = key.trim();
        if key.is_empty() {
            return Some("routing slot has no account".to_string());
        }
        if let Some(account) = self.resolve_for_slot(key) {
            if account.can_create_session {
                return None;
            }
            return Some(
                account
                    .unavailable_reason
                    .clone()
                    .unwrap_or_else(|| format!("account {} is not available", account.display_name)),
            );
        }
        known_key_missing_reason(key)
    }

    /// Accounts usable to create a session (credentials/enablement valid).
    #[must_use]
    pub fn usable_accounts(&self) -> Vec<&AccountAvailability> {
        self.accounts
            .iter()
            .filter(|account| account.can_create_session)
            .collect()
    }

    /// Whether `provider` has at least one account that can create a session.
    #[must_use]
    pub fn provider_has_usable_account(&self, provider: &str) -> bool {
        self.accounts
            .iter()
            .any(|account| account.provider == provider && account.can_create_session)
    }

    /// The preferred usable account for a provider: default first, then the
    /// first signed-in account.
    #[must_use]
    pub fn effective_account(&self, provider: &str) -> Option<&AccountAvailability> {
        let mut matches = self
            .accounts
            .iter()
            .filter(|account| account.provider == provider && account.can_create_session);
        let first = matches.next()?;
        let default = self
            .accounts
            .iter()
            .find(|account| {
                account.provider == provider
                    && account.is_default
                    && account.can_create_session
            })
            .unwrap_or(first);
        Some(default)
    }
}

/// Recognize keys that are namespaced to a managed account but no longer have
/// an entry in the snapshot (for example a removed account or a provider with
/// no signed-in account). Unknown / custom keys (such as `acct-1` in tests or a
/// custom agent's `agent:<custom-id>`) are not availability-controlled.
fn known_key_missing_reason(key: &str) -> Option<String> {
    for prefix in ["claude:", "codex:", "antigravity:", "commandcode:", "provider:"] {
        if key.starts_with(prefix) {
            return Some("account is not configured or is no longer signed in".to_string());
        }
    }
    if let Some(rest) = key.strip_prefix("agent:") {
        let lower = rest.to_ascii_lowercase();
        for agent in [
            CLAUDE_AGENT_ID,
            CODEX_AGENT_ID,
            ANTIGRAVITY_AGENT_ID,
            COMMANDCODE_AGENT_ID,
        ] {
            if lower == agent || lower.contains(agent) {
                return Some(format!("no signed-in account is available for {agent}"));
            }
        }
    }
    None
}

/// The blocking cooldown row for an account across its canonical key and any
/// legacy alias keys. Any paused row or effective cooldown row blocks the
/// account even when another key has an active / expired row.
fn cooldown_for(
    cooldowns: &HashMap<String, ProviderCooldown>,
    account_key: &str,
    legacy_keys: &[String],
    now: i64,
) -> Option<ProviderCooldown> {
    let mut blocked: Option<ProviderCooldown> = None;
    for key in std::iter::once(account_key).chain(legacy_keys.iter().map(String::as_str)) {
        let Some(row) = cooldowns.get(key) else {
            continue;
        };
        if row.is_available(now) {
            continue;
        }
        if row.status == crate::routing::CooldownStatus::Paused {
            return Some(row.clone());
        }
        if blocked
            .as_ref()
            .is_none_or(|current| current.status != crate::routing::CooldownStatus::Paused)
        {
            blocked = Some(row.clone());
        }
    }
    blocked
}

fn cooldown_reason(row: &ProviderCooldown, now: i64) -> Option<String> {
    if row.is_available(now) {
        return None;
    }
    match row.status {
        crate::routing::CooldownStatus::Paused => Some(
            row.reason
                .clone()
                .unwrap_or_else(|| "account is paused".to_string()),
        ),
        crate::routing::CooldownStatus::Cooldown => Some(format!(
            "account is cooling down until {}",
            row.until_ts.unwrap_or(i64::MAX)
        )),
        crate::routing::CooldownStatus::Active => None,
    }
}

fn legacy_oauth_keys(agent_id: &str) -> Vec<String> {
    vec![
        format!("agent:acp-registry:{agent_id}"),
        format!("agent:{agent_id}"),
    ]
}

#[allow(clippy::too_many_arguments)]
fn oauth_account(
    provider: &str,
    agent_id: &str,
    account_id: &str,
    name: &str,
    signed_in: Option<bool>,
    default_account_id: &str,
    cooldowns: &HashMap<String, ProviderCooldown>,
    now: i64,
) -> AccountAvailability {
    let account_key = format!("{provider}:{account_id}");
    let legacy_keys = legacy_oauth_keys(agent_id);
    let (status, credential_reason) = match signed_in {
        Some(true) => (AccountStatus::SignedIn, None),
        Some(false) => (
            AccountStatus::SignedOut,
            Some(format!(
                "The {provider} account \"{name}\" is signed out. Sign in to use it."
            )),
        ),
        None => (
            AccountStatus::Unknown,
            Some(format!(
                "The {provider} account \"{name}\" sign-in status could not be checked."
            )),
        ),
    };
    let can_create_session = status == AccountStatus::SignedIn;
    let row = cooldown_for(cooldowns, &account_key, &legacy_keys, now);
    let cooling = row.as_ref().and_then(|row| cooldown_reason(row, now));
    let can_route = can_create_session && cooling.is_none();
    let unavailable_reason = credential_reason.or(cooling);
    AccountAvailability {
        account_key,
        account_id: account_id.to_string(),
        provider: provider.to_string(),
        agent_id: agent_id.to_string(),
        display_name: if name.trim().is_empty() {
            account_id.to_string()
        } else {
            name.to_string()
        },
        status,
        is_default: account_id == default_account_id,
        current_account_id: Some(default_account_id.to_string()),
        can_create_session,
        can_route,
        models: Vec::new(),
        cooldown: row.as_ref().map(AccountCooldown::from),
        unavailable_reason,
        legacy_account_keys: legacy_keys,
    }
}

fn api_account(
    view: &ApiProviderView,
    cooldowns: &HashMap<String, ProviderCooldown>,
    now: i64,
) -> AccountAvailability {
    let config = &view.config;
    let account_key = format!("{PROVIDER_KEY_PREFIX}{}", config.id);
    let (status, mut credential_reason) = if !config.enabled {
        (
            AccountStatus::Disabled,
            Some(format!(
                "The API account \"{}\" is disabled.",
                config.name
            )),
        )
    } else if !view.has_api_key {
        (
            AccountStatus::MissingCredentials,
            Some(format!(
                "The API account \"{}\" has no API key.",
                config.name
            )),
        )
    } else {
        (AccountStatus::SignedIn, None)
    };
    if !config.enabled && !view.has_api_key {
        credential_reason = Some(format!(
            "The API account \"{}\" is disabled and has no API key.",
            config.name
        ));
    }
    let can_create_session = status == AccountStatus::SignedIn;
    let row = cooldown_for(cooldowns, &account_key, &[], now);
    let cooling = row.as_ref().and_then(|row| cooldown_reason(row, now));
    let can_route = can_create_session && cooling.is_none();
    let unavailable_reason = credential_reason.or(cooling);
    AccountAvailability {
        account_key,
        account_id: config.id.clone(),
        provider: PROVIDER_API.to_string(),
        agent_id: view.effective_agent_id.clone(),
        display_name: config.name.clone(),
        status,
        is_default: false,
        current_account_id: Some(config.id.clone()),
        can_create_session,
        can_route,
        models: config.models.clone(),
        cooldown: row.as_ref().map(AccountCooldown::from),
        unavailable_reason,
        legacy_account_keys: Vec::new(),
    }
}

/// Build the snapshot from already-probed sources. Tests use this directly
/// with real account stores and real credentials; production gathers the same
/// sources in [`snapshot_for_host`].
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn snapshot_from_parts(
    claude: Option<&crate::acp::claude_accounts::ClaudeAccountsSnapshot>,
    codex: Option<&crate::acp::codex_accounts::CodexAccountsSnapshot>,
    antigravity: Option<&crate::acp::antigravity_accounts::AntigravityAccountsSnapshot>,
    commandcode: Option<&crate::acp::commandcode_accounts::CommandCodeAccountsSnapshot>,
    api_providers: Option<&[ApiProviderView]>,
    cooldowns: &HashMap<String, ProviderCooldown>,
    generated_at: i64,
) -> AccountAvailabilitySnapshot {
    let now = generated_at;
    let mut accounts = Vec::new();
    let mut current_accounts = BTreeMap::new();

    if let Some(snapshot) = claude {
        current_accounts.insert(
            PROVIDER_CLAUDE.to_string(),
            snapshot.default_account_id.clone(),
        );
        for row in &snapshot.profiles {
            accounts.push(oauth_account(
                PROVIDER_CLAUDE,
                CLAUDE_AGENT_ID,
                &row.id,
                &row.name,
                row.signed_in,
                &snapshot.default_account_id,
                cooldowns,
                now,
            ));
        }
    }
    if let Some(snapshot) = codex {
        current_accounts.insert(
            PROVIDER_CODEX.to_string(),
            snapshot.default_account_id.clone(),
        );
        for row in &snapshot.profiles {
            accounts.push(oauth_account(
                PROVIDER_CODEX,
                CODEX_AGENT_ID,
                &row.id,
                &row.name,
                row.signed_in,
                &snapshot.default_account_id,
                cooldowns,
                now,
            ));
        }
    }
    if let Some(snapshot) = antigravity {
        current_accounts.insert(
            PROVIDER_ANTIGRAVITY.to_string(),
            snapshot.default_account_id.clone(),
        );
        for row in &snapshot.profiles {
            accounts.push(oauth_account(
                PROVIDER_ANTIGRAVITY,
                ANTIGRAVITY_AGENT_ID,
                &row.id,
                &row.name,
                row.signed_in,
                &snapshot.default_account_id,
                cooldowns,
                now,
            ));
        }
    }
    if let Some(snapshot) = commandcode {
        current_accounts.insert(
            PROVIDER_COMMANDCODE.to_string(),
            snapshot.default_account_id.clone(),
        );
        for row in &snapshot.accounts {
            accounts.push(oauth_account(
                PROVIDER_COMMANDCODE,
                COMMANDCODE_AGENT_ID,
                &row.id,
                &row.name,
                row.signed_in,
                &snapshot.default_account_id,
                cooldowns,
                now,
            ));
        }
    }
    if let Some(providers) = api_providers {
        for provider in providers {
            accounts.push(api_account(provider, cooldowns, now));
        }
    }

    AccountAvailabilitySnapshot {
        generated_at,
        accounts,
        current_accounts,
    }
}

/// The managed OAuth provider whose agent config id owns `config_id`, if any.
#[must_use]
pub fn provider_for_agent_config(config_id: Option<&str>, command: &str) -> Option<&'static str> {
    let id = config_id.unwrap_or_default().to_ascii_lowercase();
    let leaf = command
        .trim()
        .trim_matches('"')
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let id_or_cmd = format!("{id} {leaf}");
    if id_or_cmd.contains("claude-acp") || id_or_cmd.contains("claude-agent-acp") {
        return Some(PROVIDER_CLAUDE);
    }
    if id_or_cmd.contains("codex-acp") {
        return Some(PROVIDER_CODEX);
    }
    if id_or_cmd.contains("antigravity-acp") || leaf == "agy_acp_server" {
        return Some(PROVIDER_ANTIGRAVITY);
    }
    if id_or_cmd.contains("command-code-acp")
        || id_or_cmd.contains("commandcode")
        || leaf == "cmdc"
    {
        return Some(PROVIDER_COMMANDCODE);
    }
    None
}

/// Probe every account source on the host and build the snapshot.
pub async fn snapshot_for_host(
    acp: &AcpManager,
    store: Option<&WebStore>,
    vault: SecretService,
    app_data: Option<&Path>,
) -> AccountAvailabilitySnapshot {
    let now = now_ms();
    let claude = acp.claude_agent().accounts_snapshot().await.ok();
    let codex = acp.codex_agent().accounts_snapshot().await.ok();
    let antigravity = acp.antigravity_agent().accounts_snapshot().await.ok();
    let commandcode = crate::acp::commandcode_accounts::snapshot();
    let api_providers = store.map(|store| {
        ApiProviders::new(store, vault)
            .list()
            .unwrap_or_default()
    });
    let cooldowns = app_data
        .and_then(|dir| ProviderCooldownStore::open(dir).ok())
        .and_then(|store| store.snapshot().ok())
        .unwrap_or_default();

    snapshot_from_parts(
        claude.as_ref(),
        codex.as_ref(),
        antigravity.as_ref(),
        Some(&commandcode),
        api_providers.as_deref(),
        &cooldowns,
        now,
    )
}

#[cfg(test)]
#[path = "account_availability_tests.rs"]
mod tests;
