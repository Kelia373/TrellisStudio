//! Headless integration tests for the unified account availability snapshot
//! (Item 234). The account stores, WebStore, vault and SQLite cooldown table
//! are real; only the external CLI login probes are deterministic fakes.

use std::collections::HashMap;
use std::sync::Arc;

use super::*;
use crate::acp::antigravity_agent::AntigravityAgentService;
use crate::acp::api_providers::{
    ApiProviderKind, ApiProviders, SaveApiProviderRequest,
};
use crate::acp::claude_agent::ClaudeAgentService;
use crate::acp::codex_agent::CodexAgentService;
use crate::acp::AcpManager;
use crate::routing::{
    resolve_effective_slot_with_accounts, CooldownStatus, CreateModelPoolRequest, ModelPoolRetryPolicy,
    ModelPoolSlot, ModelPools, ProviderCooldownStore,
};
use crate::secrets::{SecretError, SecretVault};
use crate::web::store::{StorePolicy, WebStore};

#[derive(Default)]
struct MemoryVault {
    entries: parking_lot::Mutex<HashMap<String, String>>,
}

impl SecretVault for MemoryVault {
    fn get(&self, account: &str) -> Result<Option<String>, SecretError> {
        Ok(self.entries.lock().get(account).cloned())
    }

    fn set(&self, account: &str, value: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .insert(account.to_string(), value.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), SecretError> {
        self.entries.lock().remove(account);
        Ok(())
    }
}

fn slot(id: &str, account: &str) -> ModelPoolSlot {
    ModelPoolSlot {
        id: id.into(),
        account_id: account.into(),
        agent_id: "opencode".into(),
        model_id: format!("model-{id}"),
        thinking_level: None,
        enabled: true,
        require_confirm: false,
    }
}

fn pool_request(entries: Vec<ModelPoolSlot>) -> CreateModelPoolRequest {
    CreateModelPoolRequest {
        id: None,
        name: "Pool".into(),
        entries,
        retry_policy: ModelPoolRetryPolicy::default(),
    }
}

fn save_api_request(
    name: &str,
    enabled: bool,
    api_key: Option<&str>,
) -> SaveApiProviderRequest {
    SaveApiProviderRequest {
        id: None,
        name: name.into(),
        kind: ApiProviderKind::OpenAiCompatible,
        base_url: "https://api.example.com/v1".into(),
        models: vec!["gpt-5".into()],
        default_model: Some("gpt-5".into()),
        enabled: Some(enabled),
        agent_id: None,
        api_key: api_key.map(str::to_string),
    }
}

#[tokio::test]
async fn oauth_multi_account_legacy_key_uses_the_signed_in_account_and_recovers() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let _cc = crate::acp::commandcode_accounts::set_state_dir_for_test(&state.join("cc"));
    std::fs::create_dir_all(state.join("cc")).unwrap();

    // Claude default signed out, Work signed in.
    let claude = Arc::new(ClaudeAgentService::with_logins_for_test(&state, &["default"]));
    let work = claude.insert_profile("Work").unwrap();
    let codex = Arc::new(CodexAgentService::without_host_state());
    let antigravity = Arc::new(AntigravityAgentService::without_host_state());
    let manager = AcpManager::with_host_agents(Vec::new(), Arc::clone(&claude), codex)
        .with_antigravity_agent(antigravity);

    let store = WebStore::open(root.path().join("store.json"), StorePolicy::default()).unwrap();
    let vault = Arc::new(MemoryVault::default());
    let service = SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>);
    let providers = ApiProviders::new(&store, service);
    let usable_api = providers
        .save(save_api_request("Usable API", true, Some("sk-test")))
        .unwrap();
    let no_key_api = providers
        .save(save_api_request("No key API", true, None))
        .unwrap();
    let disabled_api = providers
        .save(save_api_request("Disabled API", false, Some("sk-test")))
        .unwrap();

    // Pause the signed-in API account to prove cooldown is reported and blocks route.
    let cooldown_store = ProviderCooldownStore::open(&state).unwrap();
    cooldown_store
        .pause("claude:default", Some("manual"), now_ms())
        .unwrap();

    let snapshot = snapshot_for_host(
        &manager,
        Some(&store),
        SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>),
        Some(&state),
    )
    .await;

    let claude_default = snapshot
        .accounts
        .iter()
        .find(|account| account.account_key == "claude:default")
        .expect("claude default account");
    assert_eq!(claude_default.status, AccountStatus::SignedOut);
    assert!(!claude_default.can_create_session);
    assert!(!claude_default.can_route);
    assert!(claude_default.unavailable_reason.is_some());
    assert_eq!(claude_default.current_account_id.as_deref(), Some("default"));

    let claude_work = snapshot
        .accounts
        .iter()
        .find(|account| account.account_key == format!("claude:{}", work.id))
        .expect("claude work account");
    assert_eq!(claude_work.status, AccountStatus::SignedIn);
    assert!(claude_work.can_create_session);
    assert!(claude_work.can_route);
    assert!(!claude_work.is_default);

    // Legacy `agent:<configId>` key resolves to the signed-in real account, not
    // the signed-out default.
    let legacy = "agent:acp-registry:claude-acp";
    assert_eq!(
        snapshot.resolve_for_slot(legacy).map(|a| a.account_id.as_str()),
        Some(work.id.as_str())
    );

    for (id, expected_status) in [
        (&usable_api.config.id, AccountStatus::SignedIn),
        (&no_key_api.config.id, AccountStatus::MissingCredentials),
        (&disabled_api.config.id, AccountStatus::Disabled),
    ] {
        let account = snapshot
            .accounts
            .iter()
            .find(|account| account.account_key == format!("provider:{id}"))
            .unwrap_or_else(|| panic!("snapshot contains provider:{id}"));
        assert_eq!(account.status, expected_status, "{id}");
        assert_eq!(account.can_create_session, expected_status == AccountStatus::SignedIn);
        assert_eq!(account.can_route, expected_status == AccountStatus::SignedIn);
        if expected_status != AccountStatus::SignedIn {
            assert!(account.unavailable_reason.is_some());
        }
    }

    // Real route resolution skips the signed-out default/disabled/no-key slots
    // and picks the signed-in account.
    let pools = ModelPools::new(&state);
    let pool = pools
        .create(pool_request(vec![
            slot("s-default", "claude:default"),
            slot("s-disabled", &format!("provider:{}", disabled_api.config.id)),
            slot("s-nokey", &format!("provider:{}", no_key_api.config.id)),
            slot("s-work", &format!("claude:{}", work.id)),
        ]))
        .unwrap();
    let cooldowns = cooldown_store.snapshot().unwrap();
    let picked =
        resolve_effective_slot_with_accounts(&pool, &cooldowns, now_ms(), Some(&snapshot)).unwrap();
    assert_eq!(picked.id, "s-work");

    let only_blocked = pools
        .create(pool_request(vec![
            slot("s-default", "claude:default"),
            slot("s-disabled", &format!("provider:{}", disabled_api.config.id)),
        ]))
        .unwrap();
    let error =
        resolve_effective_slot_with_accounts(&only_blocked, &cooldowns, now_ms(), Some(&snapshot))
            .unwrap_err();
    assert_eq!(error.code, "POOL_EXHAUSTED");

    // Re-login: a fresh probe with every Claude account signed in restores the
    // default and legacy resolution without recreating any slot/account. Clear
    // the operator pause first so the credential recovery itself is asserted.
    cooldown_store.resume("claude:default", now_ms()).unwrap();
    let claude_after = Arc::new(ClaudeAgentService::with_logins_for_test(&state, &[]));
    let manager_after = AcpManager::with_host_agents(
        Vec::new(),
        claude_after,
        Arc::new(CodexAgentService::without_host_state()),
    )
    .with_antigravity_agent(Arc::new(AntigravityAgentService::without_host_state()));
    let snapshot_after = snapshot_for_host(
        &manager_after,
        Some(&store),
        SecretService::new(Arc::clone(&vault) as Arc<dyn SecretVault>),
        Some(&state),
    )
    .await;
    let default_after = snapshot_after
        .accounts
        .iter()
        .find(|account| account.account_key == "claude:default")
        .unwrap();
    assert_eq!(default_after.status, AccountStatus::SignedIn);
    assert!(default_after.can_route);
    assert_eq!(
        snapshot_after.resolve_for_slot(legacy).map(|a| a.account_id.as_str()),
        Some("default")
    );
    let cooldowns_after = cooldown_store.snapshot().unwrap();
    let picked_after = resolve_effective_slot_with_accounts(
        &only_blocked,
        &cooldowns_after,
        now_ms(),
        Some(&snapshot_after),
    )
    .unwrap();
    assert_eq!(picked_after.id, "s-default");
}

#[tokio::test]
async fn codex_legacy_slot_failure_records_one_canonical_cooldown_key() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let _cc = crate::acp::commandcode_accounts::set_state_dir_for_test(&state.join("cc"));
    std::fs::create_dir_all(state.join("cc")).unwrap();
    let claude = Arc::new(ClaudeAgentService::with_logins_for_test(&state, &[]));
    let codex = Arc::new(CodexAgentService::with_logins_for_test(&state, &["default"]));
    let work = codex.insert_profile("Work").unwrap();
    let manager = AcpManager::with_host_agents(Vec::new(), claude, codex)
        .with_antigravity_agent(Arc::new(AntigravityAgentService::without_host_state()));
    let snapshot = snapshot_for_host(
        &manager,
        None,
        SecretService::new(Arc::new(MemoryVault::default()) as Arc<dyn SecretVault>),
        Some(&state),
    )
    .await;
    let codex_key = format!("codex:{}", work.id);
    let legacy = "agent:acp-registry:codex-acp";
    assert_eq!(
        snapshot
            .resolve_for_slot(legacy)
            .map(|account| account.account_key.as_str()),
        Some(codex_key.as_str())
    );

    let pools = ModelPools::new(&state);
    let pool = pools
        .create(pool_request(vec![slot("s-codex", legacy)]))
        .unwrap();
    let cooldown_store = ProviderCooldownStore::open(&state).unwrap();
    let request = crate::routing::RecordFailureRequest {
        pool_id: Some(pool.id.clone()),
        current_account_key: Some(legacy.to_string()),
        message: "HTTP 429 Too Many Requests".into(),
        code: None,
        retried: false,
        class: None,
        turn_id: None,
    };
    let outcome = crate::routing::handle_record_failure(
        &request,
        &pools,
        &cooldown_store,
        now_ms(),
        Some(&snapshot),
    )
    .unwrap();
    assert_eq!(outcome.class, crate::routing::FailureClass::QuotaExhausted);
    let canonical_row = cooldown_store
        .get(&codex_key)
        .unwrap()
        .expect("canonical codex cooldown row");
    assert_eq!(canonical_row.status, CooldownStatus::Cooldown);
    assert!(
        cooldown_store.get(legacy).unwrap().is_none(),
        "legacy slot alias must not create a second cooldown row"
    );
    let plan = crate::routing::plan_after_failure_with_accounts(
        &pool.id,
        Some(&pool),
        Some(&codex_key),
        crate::routing::FailureClass::QuotaExhausted,
        &cooldown_store.snapshot().unwrap(),
        now_ms(),
        false,
        Some(&snapshot),
    );
    assert!(matches!(
        plan,
        crate::routing::FailurePlan::Exhausted {
            cooled_account_key: Some(key),
            ..
        } if key == codex_key
    ));
}

#[tokio::test]
async fn paused_account_is_reported_and_not_routed() {
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let _cc = crate::acp::commandcode_accounts::set_state_dir_for_test(&state.join("cc"));
    std::fs::create_dir_all(state.join("cc")).unwrap();
    let claude = Arc::new(ClaudeAgentService::with_logins_for_test(&state, &[]));
    let codex = Arc::new(CodexAgentService::without_host_state());
    let manager = AcpManager::with_host_agents(Vec::new(), claude, codex)
        .with_antigravity_agent(Arc::new(AntigravityAgentService::without_host_state()));
    let cooldown_store = ProviderCooldownStore::open(&state).unwrap();
    cooldown_store
        .pause("claude:default", Some("operator pause"), now_ms())
        .unwrap();
    let snapshot = snapshot_for_host(
        &manager,
        None,
        SecretService::new(Arc::new(MemoryVault::default()) as Arc<dyn SecretVault>),
        Some(&state),
    )
    .await;
    let default_account = snapshot
        .accounts
        .iter()
        .find(|account| account.account_key == "claude:default")
        .unwrap();
    assert!(default_account.can_create_session);
    assert!(!default_account.can_route);
    assert_eq!(
        default_account.cooldown.as_ref().map(|row| row.status),
        Some(CooldownStatus::Paused)
    );
    let pools = ModelPools::new(&state);
    let pool = pools
        .create(pool_request(vec![slot("s-default", "claude:default")]))
        .unwrap();
    let cooldowns = cooldown_store.snapshot().unwrap();
    let error = resolve_effective_slot_with_accounts(&pool, &cooldowns, now_ms(), Some(&snapshot))
        .unwrap_err();
    assert_eq!(error.code, "POOL_EXHAUSTED");
}
