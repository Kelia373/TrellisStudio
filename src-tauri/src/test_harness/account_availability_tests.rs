//! Headless integration coverage for Item 234 on the real `TestHarness`:
//! real migrated SQLite cooldown store, real model-pools store and the unified
//! account availability snapshot feeding slot health / routing selection.

use super::*;
use crate::acp::account_availability::{snapshot_from_parts, PROVIDER_API};
use crate::acp::api_providers::{ApiProviderConfig, ApiProviderKind, ApiProviderView};
use crate::acp::claude_accounts::{ClaudeAccountView, ClaudeAccountsSnapshot};
use crate::acp::codex_accounts::CodexAccountsSnapshot;
use crate::acp::antigravity_accounts::AntigravityAccountsSnapshot;
use crate::acp::commandcode_accounts::{
    CommandCodeAccountView, CommandCodeAccountsSnapshot,
};
use crate::routing::resolve_effective_slot_with_accounts;

fn claude_snapshot(default_signed_in: bool, work_signed_in: bool) -> ClaudeAccountsSnapshot {
    ClaudeAccountsSnapshot {
        profiles: vec![
            ClaudeAccountView {
                id: "default".into(),
                name: "Default".into(),
                builtin: true,
                signed_in: Some(default_signed_in),
            },
            ClaudeAccountView {
                id: "work".into(),
                name: "Work".into(),
                builtin: false,
                signed_in: Some(work_signed_in),
            },
        ],
        default_account_id: "default".into(),
        project_profiles: Default::default(),
        chat_profiles: Default::default(),
        auto_switch: false,
    }
}

fn empty_sources() -> (CodexAccountsSnapshot, AntigravityAccountsSnapshot, CommandCodeAccountsSnapshot) {
    (
        CodexAccountsSnapshot {
            profiles: vec![],
            default_account_id: "default".into(),
            project_profiles: Default::default(),
            chat_profiles: Default::default(),
            auto_switch: false,
        },
        AntigravityAccountsSnapshot {
            profiles: vec![],
            default_account_id: "default".into(),
            project_profiles: Default::default(),
            chat_profiles: Default::default(),
            auto_switch: false,
        },
        CommandCodeAccountsSnapshot {
            accounts: vec![CommandCodeAccountView {
                id: "default".into(),
                name: "Default".into(),
                builtin: true,
                signed_in: Some(false),
            }],
            default_account_id: "default".into(),
            project_accounts: Default::default(),
            chat_accounts: Default::default(),
            auto_switch: false,
        },
    )
}

fn api_view(id: &str, enabled: bool, has_key: bool) -> ApiProviderView {
    ApiProviderView::new(
        ApiProviderConfig {
            id: id.into(),
            name: id.into(),
            kind: ApiProviderKind::OpenAiCompatible,
            base_url: "https://api.example.com/v1".into(),
            models: vec!["gpt-5".into()],
            default_model: None,
            enabled,
            agent_id: None,
        },
        has_key,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn harness_slot_health_uses_account_availability_and_real_sqlite_cooldowns() {
    let harness = TestHarness::new().await.expect("harness");
    let slot = |id: &str, account: &str| ModelPoolSlot {
        id: id.into(),
        account_id: account.into(),
        agent_id: "opencode".into(),
        model_id: "model-a".into(),
        thinking_level: None,
        enabled: true,
        require_confirm: false,
    };
    let pool = harness
        .create_pool(
            "Account aware",
            vec![
                slot("s-default", "claude:default"),
                slot("s-work", "claude:work"),
                slot("s-disabled", "provider:apip-off"),
                slot("s-nokey", "provider:apip-nokey"),
            ],
            ModelPoolRetryPolicy::default(),
        )
        .expect("pool");

    let claude = claude_snapshot(false, true);
    let (codex, antigravity, commandcode) = empty_sources();
    let api = [
        api_view("apip-off", false, true),
        api_view("apip-nokey", true, false),
        api_view("apip-ok", true, true),
    ];
    let cooldowns = harness
        .cooldown_store()
        .expect("cooldown store")
        .snapshot()
        .expect("cooldown snapshot");
    let snapshot = snapshot_from_parts(
        Some(&claude),
        Some(&codex),
        Some(&antigravity),
        Some(&commandcode),
        Some(&api),
        &cooldowns,
        harness.now_ms(),
    );
    assert!(snapshot
        .accounts
        .iter()
        .any(|account| account.provider == PROVIDER_API
            && account.account_key == "provider:apip-off"
            && !account.can_route));
    assert!(snapshot
        .accounts
        .iter()
        .any(|account| account.account_key == "provider:apip-nokey"
            && !account.can_create_session));

    let picked = resolve_effective_slot_with_accounts(
        &pool,
        &cooldowns,
        harness.now_ms(),
        Some(&snapshot),
    )
    .expect("signed-in work account is routable");
    assert_eq!(picked.id, "s-work");

    // Legacy `agent:<configId>` slot resolves to the signed-in account.
    let legacy_pool = harness
        .create_pool(
            "Legacy",
            vec![slot("s-legacy", "agent:acp-registry:claude-acp")],
            ModelPoolRetryPolicy::default(),
        )
        .expect("legacy pool");
    let picked = resolve_effective_slot_with_accounts(
        &legacy_pool,
        &cooldowns,
        harness.now_ms(),
        Some(&snapshot),
    )
    .expect("legacy key maps to signed-in work account");
    assert_eq!(picked.account_id, "agent:acp-registry:claude-acp");

    // Real SQLite cooldown pause on the work account removes it from routing;
    // resuming through the real store restores it.
    harness
        .set_cooldown_paused("claude:work", Some("operator"))
        .expect("pause");
    let cooldowns_paused = ProviderCooldownStore::open(harness.data_dir())
        .expect("open")
        .snapshot()
        .expect("snapshot");
    let error = resolve_effective_slot_with_accounts(
        &pool,
        &cooldowns_paused,
        harness.now_ms(),
        Some(&snapshot),
    )
    .expect_err("only blocked slots remain");
    assert_eq!(error.code, "POOL_EXHAUSTED");

    harness.resume_cooldown("claude:work").expect("resume");
    let cooldowns_resumed = ProviderCooldownStore::open(harness.data_dir())
        .expect("open")
        .snapshot()
        .expect("snapshot");
    let picked = resolve_effective_slot_with_accounts(
        &pool,
        &cooldowns_resumed,
        harness.now_ms(),
        Some(&snapshot),
    )
    .expect("resumed slot recovers");
    assert_eq!(picked.id, "s-work");

    harness.shutdown().await;
}
