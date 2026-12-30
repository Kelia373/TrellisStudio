use super::*;
use crate::routing::model_pools::{ModelPoolRetryPolicy, ModelPoolSlot, ModelPools};
use crate::routing::provider_cooldown::{CooldownStatus, ProviderCooldownStore};
use std::collections::HashMap;

fn slot(id: &str, account: &str, require_confirm: bool) -> ModelPoolSlot {
    ModelPoolSlot {
        id: id.into(),
        account_id: account.into(),
        agent_id: "opencode".into(),
        model_id: format!("model-{id}"),
        thinking_level: None,
        enabled: true,
        require_confirm,
    }
}

fn pool(entries: Vec<ModelPoolSlot>) -> ModelPool {
    ModelPool {
        id: "p1".into(),
        name: "Pool".into(),
        entries,
        retry_policy: ModelPoolRetryPolicy {
            transient_retries: 1,
            backoff_ms: 250,
            cooldown_secs: 120,
        },
        built_in: false,
    }
}

fn cooldown(account: &str, status: CooldownStatus, until: Option<i64>) -> ProviderCooldown {
    ProviderCooldown {
        account_key: account.into(),
        status,
        reason: None,
        until_ts: until,
        updated_at: 0,
    }
}

#[test]
fn classifies_quota_transient_and_fatal_errors() {
    assert_eq!(
        classify_failure("HTTP 429 Too Many Requests", None),
        FailureClass::QuotaExhausted
    );
    assert_eq!(
        classify_failure("weekly pool limit reached", None),
        FailureClass::QuotaExhausted
    );
    assert_eq!(
        classify_failure("whatever", Some("provider_quota_exceeded")),
        FailureClass::QuotaExhausted
    );
    assert_eq!(
        classify_failure("HTTP 503 Service Unavailable", None),
        FailureClass::Transient
    );
    assert_eq!(
        classify_failure("request timed out", None),
        FailureClass::Transient
    );
    assert_eq!(
        classify_failure("invalid model id", None),
        FailureClass::Fatal
    );
    // The renderer no longer owns a classification regex: Chinese quota,
    // billing, overloaded and connection-refused must all classify here.
    for quota in [
        "本月额度已用完，请稍后再试",
        "当前套餐已达到上限",
        "billing hard limit reached",
    ] {
        assert_eq!(
            classify_failure(quota, None),
            FailureClass::QuotaExhausted,
            "{quota}"
        );
    }
    for transient in [
        "overloaded_error",
        "connection refused",
        "upstream overloaded",
    ] {
        assert_eq!(
            classify_failure(transient, None),
            FailureClass::Transient,
            "{transient}"
        );
    }
}

#[test]
fn failure_plan_serializes_camel_case_contract_fields() {
    let retry = serde_json::to_value(FailurePlan::RetrySame {
        backoff_ms: 750,
        reason: "backoff".into(),
    })
    .unwrap();
    assert_eq!(retry["action"], "retrySame");
    assert_eq!(retry["backoffMs"], 750);
    assert!(retry.get("backoff_ms").is_none());

    let switch = serde_json::to_value(FailurePlan::Switch {
        slot: slot("s2", "provider:secondary", false),
        cooled_account_key: Some("provider:primary".into()),
        reason: Some("quota".into()),
    })
    .unwrap();
    assert_eq!(switch["action"], "switch");
    assert_eq!(switch["cooledAccountKey"], "provider:primary");
    assert!(switch.get("cooled_account_key").is_none());
    assert_eq!(switch["slot"]["accountId"], "provider:secondary");

    let confirm = serde_json::to_value(FailurePlan::ConfirmSwitch {
        slot: slot("s2", "provider:secondary", true),
        cooled_account_key: Some("provider:primary".into()),
        reason: None,
    })
    .unwrap();
    assert_eq!(confirm["action"], "confirmSwitch");
    assert_eq!(confirm["cooledAccountKey"], "provider:primary");

    let exhausted = serde_json::to_value(FailurePlan::Exhausted {
        pool_id: "pool_1".into(),
        cooled_account_key: Some("provider:primary".into()),
    })
    .unwrap();
    assert_eq!(exhausted["action"], "exhausted");
    assert_eq!(exhausted["poolId"], "pool_1");
    assert_eq!(exhausted["cooledAccountKey"], "provider:primary");

    // The camelCase wire shape round-trips through the same enum.
    let decoded: FailurePlan = serde_json::from_value(switch.clone()).unwrap();
    assert!(matches!(decoded, FailurePlan::Switch { .. }));
}

#[test]
fn logical_turn_transient_retry_budget_honors_zero_one_and_three() {
    let dir = std::env::temp_dir().join(format!(
        "trellis-routing-budget-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let pools = ModelPools::new(&dir);
    let store = ProviderCooldownStore::open_in_memory().unwrap();
    for budget in [0u32, 1, 3] {
        let created = pools
            .create(crate::routing::CreateModelPoolRequest {
                id: None,
                name: format!("Budget {budget}"),
                entries: vec![slot("s1", "acct-budget", false)],
                retry_policy: ModelPoolRetryPolicy {
                    transient_retries: budget,
                    backoff_ms: 123,
                    cooldown_secs: 60,
                },
            })
            .unwrap();
        let turn_id = format!("turn-{budget}-{}", uuid::Uuid::new_v4().simple());
        let request = crate::routing::RecordFailureRequest {
            pool_id: Some(created.id.clone()),
            current_account_key: Some("acct-budget".into()),
            message: "HTTP 503 Service Unavailable".into(),
            code: None,
            retried: false,
            class: None,
            turn_id: Some(turn_id.clone()),
        };
        let mut retries = 0u32;
        for _ in 0..(budget + 3) {
            let outcome =
                crate::routing::handle_record_failure(&request, &pools, &store, 1_000, None)
                    .unwrap();
            assert_eq!(outcome.class, FailureClass::Transient);
            if let FailurePlan::RetrySame { backoff_ms, .. } = outcome.plan {
                assert_eq!(backoff_ms, 123);
                retries += 1;
            }
        }
        assert_eq!(
            retries, budget,
            "transient_retries={budget} must allow exactly that many retries"
        );
    }
}

#[test]
fn resolve_skips_disabled_paused_and_cooling_slots() {
    let mut first = slot("s1", "a", false);
    first.enabled = false;
    let second = slot("s2", "b", false);
    let third = slot("s3", "c", false);
    let p = pool(vec![first, second.clone(), third.clone()]);
    let mut cd = HashMap::new();
    cd.insert("b".into(), cooldown("b", CooldownStatus::Paused, None));
    cd.insert(
        "c".into(),
        cooldown("c", CooldownStatus::Cooldown, Some(10_000)),
    );
    let error = resolve_effective_slot(&p, &cd, 5_000).unwrap_err();
    assert_eq!(error.code, "POOL_EXHAUSTED");
    assert_eq!(error.pool_id.as_deref(), Some("p1"));

    // Once c's cooldown expires it becomes routable again.
    let picked = resolve_effective_slot(&p, &cd, 10_000).unwrap();
    assert_eq!(picked.id, "s3");
}

#[test]
fn auto_pool_never_resolves_to_a_slot() {
    let cd = HashMap::new();
    let error = resolve_effective_slot(&ModelPool::auto(), &cd, 0).unwrap_err();
    assert_eq!(error.code, "ROUTING_INVALID_INPUT");
}

#[test]
fn quota_failure_switches_to_next_available_slot() {
    let mut first = slot("s1", "a", false);
    first.enabled = true;
    let p = pool(vec![first, slot("s2", "b", false), slot("s3", "c", false)]);
    let cd = HashMap::new();
    let plan = plan_after_failure(
        "p1",
        Some(&p),
        Some("a"),
        FailureClass::QuotaExhausted,
        &cd,
        1_000,
        false,
    );
    match plan {
        FailurePlan::Switch {
            slot,
            cooled_account_key,
            ..
        } => {
            assert_eq!(slot.id, "s2");
            assert_eq!(cooled_account_key.as_deref(), Some("a"));
        }
        other => panic!("expected switch, got {other:?}"),
    }
}

#[test]
fn require_confirm_gate_returns_confirm_switch() {
    let p = pool(vec![slot("s1", "a", false), slot("s2", "b", true)]);
    let plan = plan_after_failure(
        "p1",
        Some(&p),
        Some("a"),
        FailureClass::QuotaExhausted,
        &HashMap::new(),
        1_000,
        false,
    );
    assert!(matches!(plan, FailurePlan::ConfirmSwitch { slot, .. } if slot.id == "s2"));
}

#[test]
fn exhausted_when_no_next_slot_or_auto_pool() {
    let p = pool(vec![slot("s1", "a", false), slot("s2", "b", false)]);
    let mut cd = HashMap::new();
    cd.insert("b".into(), cooldown("b", CooldownStatus::Paused, None));
    let plan = plan_after_failure(
        "p1",
        Some(&p),
        Some("a"),
        FailureClass::QuotaExhausted,
        &cd,
        1_000,
        false,
    );
    assert!(matches!(plan, FailurePlan::Exhausted { .. }));

    let auto = plan_after_failure(
        "auto",
        None,
        Some("a"),
        FailureClass::QuotaExhausted,
        &cd,
        1_000,
        false,
    );
    assert!(matches!(auto, FailurePlan::Exhausted { pool_id, .. } if pool_id == "auto"));
}

#[test]
fn transient_retries_once_then_reports_only() {
    let p = pool(vec![slot("s1", "a", false), slot("s2", "b", false)]);
    let first = plan_after_failure(
        "p1",
        Some(&p),
        Some("a"),
        FailureClass::Transient,
        &HashMap::new(),
        1_000,
        false,
    );
    assert!(matches!(
        first,
        FailurePlan::RetrySame {
            backoff_ms: 250,
            ..
        }
    ));
    let second = plan_after_failure(
        "p1",
        Some(&p),
        Some("a"),
        FailureClass::Transient,
        &HashMap::new(),
        1_000,
        true,
    );
    assert!(matches!(second, FailurePlan::ReportOnly { .. }));
    let fatal = plan_after_failure(
        "p1",
        Some(&p),
        Some("a"),
        FailureClass::Fatal,
        &HashMap::new(),
        1_000,
        false,
    );
    assert!(matches!(fatal, FailurePlan::ReportOnly { .. }));
}

#[test]
fn initial_route_decision_returns_complete_binding_and_skips_blocked_slots() {
    let dir =
        std::env::temp_dir().join(format!("trellis-initial-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let pools = ModelPools::new(&dir);
    let mut first = slot("s1", "claude:default", false);
    first.agent_id = "claude-acp".into();
    first.thinking_level = Some("high".into());
    let mut second = slot("s2", "provider:alpha", false);
    second.agent_id = "opencode".into();
    second.model_id = "deepseek-chat".into();
    second.thinking_level = Some("medium".into());
    let created = pools
        .create(crate::routing::CreateModelPoolRequest {
            id: None,
            name: "Initial".into(),
            entries: vec![first, second],
            retry_policy: ModelPoolRetryPolicy::default(),
        })
        .unwrap();
    let mut cooldowns = HashMap::new();
    cooldowns.insert(
        "claude:default".to_string(),
        cooldown("claude:default", CooldownStatus::Cooldown, Some(99_999)),
    );
    let binding = crate::bots::EngineBinding {
        kind: crate::bots::EngineKind::Acp,
        agent_id: Some("claude-acp".into()),
        provider_id: None,
        model: None,
        thought_level: None,
        pool_id: Some(created.id.clone()),
        account_id: None,
    };
    let decision = decide_initial_route(&binding, &pools, &cooldowns, 1_000, None).unwrap();
    assert_eq!(decision.pool_id, created.id);
    assert_eq!(decision.slot_id.as_deref(), Some("s2"));
    assert_eq!(decision.account_key.as_deref(), Some("provider:alpha"));
    assert_eq!(decision.provider_id.as_deref(), Some("alpha"));
    assert_eq!(decision.agent_id.as_deref(), Some("opencode"));
    assert_eq!(decision.model_id.as_deref(), Some("deepseek-chat"));
    assert_eq!(decision.thinking_level.as_deref(), Some("medium"));
    let projected = decision.to_session_binding();
    assert_eq!(projected.account_id.as_deref(), Some("provider:alpha"));
    assert_eq!(projected.pool_id.as_deref(), Some(created.id.as_str()));

    let auto = crate::bots::EngineBinding {
        kind: crate::bots::EngineKind::Acp,
        agent_id: Some("opencode".into()),
        provider_id: None,
        model: Some("m".into()),
        thought_level: Some("low".into()),
        pool_id: None,
        account_id: None,
    };
    let auto_decision = decide_initial_route(&auto, &pools, &HashMap::new(), 1_000, None).unwrap();
    assert_eq!(auto_decision.pool_id, AUTO_POOL_ID);
    assert_eq!(auto_decision.slot_id, None);
    assert_eq!(auto_decision.agent_id.as_deref(), Some("opencode"));
    assert_eq!(auto_decision.model_id.as_deref(), Some("m"));
    assert_eq!(auto_decision.thinking_level.as_deref(), Some("low"));
}

#[test]
fn record_and_plan_persists_cooldown_and_picks_next_slot() {
    let dir =
        std::env::temp_dir().join(format!("trellis-routing-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let pools = ModelPools::new(&dir);
    let created = pools
        .create(crate::routing::CreateModelPoolRequest {
            id: None,
            name: "Pool".into(),
            entries: vec![slot("s1", "a", false), slot("s2", "b", false)],
            retry_policy: ModelPoolRetryPolicy::default(),
        })
        .unwrap();
    let store = ProviderCooldownStore::open_in_memory().unwrap();
    let plan = record_and_plan(
        &pools,
        &store,
        &created.id,
        Some("a"),
        FailureClass::QuotaExhausted,
        10_000,
        false,
    )
    .unwrap();
    assert!(matches!(plan, FailurePlan::Switch { slot, .. } if slot.id == "s2"));
    let row = store.get("a").unwrap().unwrap();
    assert_eq!(row.status, CooldownStatus::Cooldown);
    assert_eq!(row.until_ts, Some(10_000 + 300_000));
}
