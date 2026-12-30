//! Cross-module demo journeys for the headless `TestHarness` (Item 226A).
//!
//! Journey 1: Bot config change vs. historical session binding isolation.
//! Journey 2A: 429 shared cooldown + automatic slot switch across bots.
//! Journey 2B: confirm-before-switch gate, needs_you escalation, pool
//!             exhaustion and manual resume.
//! Journey 2C: ACP-managed warm/init failure and unpromoted ephemeral close
//!             leave no orphan process / dirty state.

use std::collections::HashSet;
use std::time::Duration;

use super::*;
use crate::acp::events;
use crate::acp::session_persistence::BotSessionKind;
use crate::bots::items::ItemStatus;
use crate::bots::{EngineBinding, EngineKind};
use crate::routing::{CooldownStatus, ModelPoolRetryPolicy, ModelPoolSlot};

fn slot(account: &str, agent_key: &str, model: &str, require_confirm: bool) -> ModelPoolSlot {
    ModelPoolSlot {
        id: String::new(),
        account_id: account.to_string(),
        agent_id: agent_key.to_string(),
        model_id: model.to_string(),
        thinking_level: None,
        enabled: true,
        require_confirm,
    }
}

fn bot_binding(pool_id: &str, account: &str, agent_key: &str, model: &str) -> EngineBinding {
    EngineBinding {
        kind: EngineKind::Acp,
        agent_id: Some(agent_key.to_string()),
        provider_id: None,
        model: Some(model.to_string()),
        thought_level: None,
        pool_id: Some(pool_id.to_string()),
        account_id: Some(account.to_string()),
    }
}

fn retry_policy(cooldown_secs: u64) -> ModelPoolRetryPolicy {
    ModelPoolRetryPolicy {
        transient_retries: 1,
        backoff_ms: 10,
        cooldown_secs,
    }
}

async fn wait_until(mut condition: impl FnMut() -> bool, what: &str) {
    let wait = async {
        loop {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), wait)
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn journey_1_config_change_keeps_history_bound_and_new_sessions_use_new_defaults() {
    let harness = TestHarness::new().await.expect("harness");
    let old_agent_key = harness.unique_agent_key("model-old");
    let new_agent_key = harness.unique_agent_key("model-new");
    let old_agent = harness.install_agent(
        &old_agent_key,
        HarnessAgentScript::new().turns(vec![
            HarnessTurn::Complete,
            HarnessTurn::Complete,
            HarnessTurn::Complete,
        ]),
    );
    let new_agent = harness.install_agent(
        &new_agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );

    let old_pool = harness
        .create_pool(
            "Initial route",
            vec![slot("acct-old", &old_agent_key, "model-old", false)],
            retry_policy(60),
        )
        .expect("old pool");
    let new_pool = harness
        .create_pool(
            "Updated route",
            vec![slot("acct-new", &new_agent_key, "model-new", false)],
            retry_policy(60),
        )
        .expect("new pool");

    harness
        .create_bot(
            "writer",
            bot_binding(&old_pool.id, "acct-old", &old_agent_key, "model-old"),
        )
        .expect("create bot");

    // 1. Start a normal conversation under the initial default routing.
    let history = harness
        .start_chat_session("writer")
        .await
        .expect("start first chat");
    assert_eq!(
        history.binding.pool_id.as_deref(),
        Some(old_pool.id.as_str())
    );
    assert_eq!(history.binding.account_id.as_deref(), Some("acct-old"));
    assert_eq!(history.binding.model_id.as_deref(), Some("model-old"));
    assert_eq!(history.binding.agent_id, old_agent_key);
    assert_eq!(
        harness
            .chat_turn(&history, "hello before config change")
            .await
            .expect("first turn"),
        StopReason::EndTurn
    );
    assert_eq!(old_agent.prompt_count(), 1);
    assert_eq!(new_agent.prompt_count(), 0);

    let session_history = harness.events().events_for_session(&history.session_id.0);
    let history_types: Vec<&str> = session_history.iter().map(|event| event.type_).collect();
    assert!(history_types.contains(&events::EVENT_SESSION_CREATED));
    assert!(history_types.contains(&events::EVENT_MESSAGE_CHUNK));
    assert_eq!(
        history_types
            .iter()
            .filter(|type_| **type_ == events::EVENT_PROMPT_COMPLETE)
            .count(),
        1,
        "first conversation turn must finish with exactly one prompt_complete"
    );
    let persisted_history = harness
        .persistence()
        .list_sessions()
        .into_iter()
        .find(|entry| entry.session_id == history.session_id.0)
        .expect("history session persisted");
    assert_eq!(persisted_history.bot_slug.as_deref(), Some("writer"));
    assert_eq!(
        persisted_history.bot_session_kind,
        Some(BotSessionKind::Chat)
    );

    // 2. Change the bot's default routing policy and default model.
    harness
        .update_bot_binding(
            "writer",
            bot_binding(&new_pool.id, "acct-new", &new_agent_key, "model-new"),
        )
        .expect("update bot binding");
    let bot_after = harness
        .bots()
        .get("writer")
        .expect("reload bot")
        .meta
        .engine_binding;
    assert_eq!(bot_after.effective_pool_id(), new_pool.id);
    assert_eq!(bot_after.model.as_deref(), Some("model-new"));

    // 3a. The historical session keeps its persisted binding and continues on
    // the old model/agent without error or interruption.
    let reloaded_bindings = SessionBindings::new(harness.data_dir());
    let persisted = reloaded_bindings
        .get(&history.session_id.0)
        .expect("binding store")
        .expect("history binding persisted");
    assert_eq!(persisted.pool_id.as_deref(), Some(old_pool.id.as_str()));
    assert_eq!(persisted.account_id.as_deref(), Some("acct-old"));
    assert_eq!(persisted.model_id.as_deref(), Some("model-old"));
    assert_eq!(persisted.agent_id, old_agent_key);

    assert_eq!(
        harness
            .resume_chat(&history.session_id.0, "continue the old chat")
            .await
            .expect("resume historical session"),
        StopReason::EndTurn
    );
    assert_eq!(
        old_agent.prompt_count(),
        2,
        "historical chat must continue on the old agent"
    );
    assert_eq!(
        new_agent.prompt_count(),
        0,
        "historical chat must not be moved to the new default agent"
    );
    assert_eq!(
        reloaded_bindings
            .get(&history.session_id.0)
            .expect("binding store")
            .expect("binding still present"),
        persisted,
        "resuming a historical chat must not rewrite its binding"
    );
    assert_eq!(
        harness
            .events()
            .events_for_session(&history.session_id.0)
            .iter()
            .filter(|event| event.type_ == events::EVENT_PROMPT_COMPLETE)
            .count(),
        2
    );

    // 3b. A new session adopts the changed default routing policy and model.
    let fresh = harness
        .start_chat_session("writer")
        .await
        .expect("start new chat");
    assert_ne!(fresh.session_id.0, history.session_id.0);
    assert_eq!(fresh.binding.pool_id.as_deref(), Some(new_pool.id.as_str()));
    assert_eq!(fresh.binding.account_id.as_deref(), Some("acct-new"));
    assert_eq!(fresh.binding.model_id.as_deref(), Some("model-new"));
    assert_eq!(fresh.binding.agent_id, new_agent_key);
    assert_eq!(
        harness
            .chat_turn(&fresh, "hello after config change")
            .await
            .expect("new session turn"),
        StopReason::EndTurn
    );
    assert_eq!(new_agent.prompt_count(), 1);
    assert_eq!(old_agent.prompt_count(), 2);
    let all_bindings = reloaded_bindings.list().expect("list bindings");
    assert_eq!(all_bindings.len(), 2);
    assert_eq!(
        all_bindings
            .get(&history.session_id.0)
            .and_then(|binding| binding.model_id.as_deref()),
        Some("model-old")
    );
    assert_eq!(
        all_bindings
            .get(&fresh.session_id.0)
            .and_then(|binding| binding.model_id.as_deref()),
        Some("model-new")
    );

    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn journey_2a_429_records_shared_cooldown_and_switches_across_bots() {
    let harness = TestHarness::new().await.expect("harness");
    let slot1_key = harness.unique_agent_key("slot-1");
    let slot2_key = harness.unique_agent_key("slot-2");
    let slot1_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::quota_exhausted("plan limit reached")]),
    );
    let slot2_agent = harness.install_agent(
        &slot2_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete, HarnessTurn::Complete]),
    );

    let pool = harness
        .create_pool(
            "Primary then backup",
            vec![
                slot("acct-1", &slot1_key, "model-1", false),
                slot("acct-2", &slot2_key, "model-2", false),
            ],
            retry_policy(60),
        )
        .expect("pool");
    let slot1_id = pool.entries[0].id.clone();
    let slot2_id = pool.entries[1].id.clone();
    let shared_binding = bot_binding(&pool.id, "acct-1", &slot1_key, "model-1");
    harness
        .create_bot("bot-a", shared_binding.clone())
        .expect("bot a");
    harness.create_bot("bot-b", shared_binding).expect("bot b");

    let now_before = harness.now_ms();
    let bot_a = harness
        .run_bot_task("bot-a", "run the plan on the primary slot")
        .await
        .expect("bot A task completes after switching");
    assert_eq!(
        bot_a.attempts.len(),
        2,
        "primary failure then backup success"
    );
    assert_eq!(
        bot_a.attempts[0].slot_id.as_deref(),
        Some(slot1_id.as_str())
    );
    assert_eq!(bot_a.attempts[0].account_key.as_deref(), Some("acct-1"));
    assert!(!bot_a.attempts[0].completed);
    assert!(
        bot_a.attempts[0]
            .failure
            .as_deref()
            .is_some_and(|reason| reason.contains("429")),
        "first attempt must see the 429: {:?}",
        bot_a.attempts[0].failure
    );
    assert_eq!(
        bot_a.attempts[1].slot_id.as_deref(),
        Some(slot2_id.as_str())
    );
    assert_eq!(bot_a.attempts[1].account_key.as_deref(), Some("acct-2"));
    assert!(bot_a.attempts[1].completed);
    assert_eq!(bot_a.binding.account_id.as_deref(), Some("acct-2"));
    assert_eq!(bot_a.binding.model_id.as_deref(), Some("model-2"));
    assert_eq!(slot1_agent.prompt_count(), 1);
    assert_eq!(slot2_agent.prompt_count(), 1);

    // Shared cooldown is persisted in the real SQLite table.
    let cooled = harness
        .cooldown_row("acct-1")
        .expect("read persisted cooldown")
        .expect("slot 1 account row persisted");
    assert_eq!(cooled.status, CooldownStatus::Cooldown);
    assert_eq!(cooled.until_ts, Some(now_before + 60_000));
    assert_eq!(cooled.updated_at, now_before);
    assert!(
        cooled
            .reason
            .as_deref()
            .is_some_and(|reason| reason.contains("Quota")),
        "cooldown reason: {:?}",
        cooled.reason
    );
    assert!(harness
        .cooldown_row("acct-2")
        .expect("read slot 2 cooldown")
        .is_none());

    // Bot B shares the same global cooldown table and skips slot 1 at once.
    let bot_b = harness
        .run_bot_task("bot-b", "second bot task")
        .await
        .expect("bot B task completes");
    assert_eq!(bot_b.attempts.len(), 1, "bot B starts on the healthy slot");
    assert_eq!(
        bot_b.attempts[0].slot_id.as_deref(),
        Some(slot2_id.as_str())
    );
    assert_eq!(bot_b.attempts[0].account_key.as_deref(), Some("acct-2"));
    assert!(bot_b.attempts[0].completed);
    assert_eq!(slot1_agent.prompt_count(), 1, "slot 1 was skipped by bot B");
    assert_eq!(slot2_agent.prompt_count(), 2);

    // Cooldown expiry is driven by the deterministic harness clock, no sleep.
    harness.advance_ms(60_001);
    let recovered_slot = harness.resolve_route(&pool.id).expect("slot 1 available");
    assert_eq!(recovered_slot.id, slot1_id);

    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn journey_2b_confirm_gate_escalates_item_and_pool_exhaustion_recovers() {
    let harness = TestHarness::new().await.expect("harness");
    let slot1_key = harness.unique_agent_key("slot-1");
    let slot2_key = harness.unique_agent_key("slot-2");
    let _slot1_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new()
            .turns(vec![HarnessTurn::Fail("429 Too Many Requests".to_string())]),
    );
    let slot2_agent = harness.install_agent(
        &slot2_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );

    let pool = harness
        .create_pool(
            "Confirm before expensive route",
            vec![
                slot("acct-1", &slot1_key, "model-1", false),
                slot("acct-2", &slot2_key, "model-2", true),
            ],
            retry_policy(300),
        )
        .expect("pool");
    let slot1_id = pool.entries[0].id.clone();
    let slot2_id = pool.entries[1].id.clone();

    harness
        .create_bot(
            "worker",
            bot_binding(&pool.id, "acct-1", &slot1_key, "model-1"),
        )
        .expect("worker bot");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("sender bot");

    // Keep the item title short: the dispatcher's route-confirm ask string is
    // truncated to 500 chars but ItemAsk validation caps a question at 140.
    let item = harness.create_item("worker", "Task").expect("item");
    assert_eq!(item.status, ItemStatus::InProgress);
    let dispatch = harness.dispatch().expect("dispatch");
    harness
        .submit_task_mail(&dispatch, "arch", "worker", &item.id, "Run gated task")
        .expect("submit mail");

    // The real dispatcher must escalate the linked item to needs_you instead
    // of silently switching to the requireConfirm fallback slot.
    wait_until(
        || {
            harness
                .items()
                .ok()
                .and_then(|items| items.find_item(&item.id).ok().flatten())
                .is_some_and(|current| current.status == ItemStatus::NeedsYou)
        },
        "linked item to enter needs_you",
    )
    .await;
    let escalated = harness
        .items()
        .expect("items")
        .find_item(&item.id)
        .expect("find item")
        .expect("item exists");
    assert_eq!(escalated.status, ItemStatus::NeedsYou);
    assert!(
        escalated
            .waiting_note
            .as_deref()
            .is_some_and(|note| note.contains("acct-2") && note.contains("model-2")),
        "waiting note: {:?}",
        escalated.waiting_note
    );
    let ask = escalated.pending_ask.expect("needs_you ask");
    assert!(
        ask.question.contains("requires confirmation"),
        "ask: {}",
        ask.question
    );
    assert!(ask.options.iter().any(|option| option == "Confirm switch"));
    assert_eq!(
        slot2_agent.prompt_count(),
        0,
        "slot 2 must not run silently"
    );
    assert_eq!(
        harness
            .cooldown_row("acct-1")
            .expect("cooldown read")
            .expect("slot 1 cooled")
            .status,
        CooldownStatus::Cooldown
    );

    // Cool/pause the remaining slot: dispatching now reports an explicit
    // whole-pool-unavailable error.
    harness
        .set_cooldown_paused("acct-2", Some("owner paused"))
        .expect("pause slot 2");
    let err = harness
        .resolve_route(&pool.id)
        .expect_err("pool must be exhausted");
    assert_eq!(err.code, "POOL_EXHAUSTED");
    assert!(err.message.contains("paused, cooling down or disabled"));
    let task_err = harness
        .run_bot_task("worker", "task while all slots are unavailable")
        .await
        .expect_err("task dispatch must fail with POOL_EXHAUSTED");
    assert!(task_err.starts_with("POOL_EXHAUSTED:"), "{task_err}");
    assert_eq!(slot2_agent.prompt_count(), 0);

    // Manually clearing the cooldown restores routing to slot 1.
    let resumed = harness.resume_cooldown("acct-1").expect("resume slot 1");
    assert_eq!(resumed.status, CooldownStatus::Active);
    let slot = harness.resolve_route(&pool.id).expect("slot 1 routable");
    assert_eq!(slot.id, slot1_id);

    // Reinstall a healthy fake process for slot 1 and verify a task runs again.
    let recovered_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let recovered = harness
        .run_bot_task("worker", "task after manual resume")
        .await
        .expect("recovered task");
    assert_eq!(recovered.attempts.len(), 1);
    assert_eq!(
        recovered.attempts[0].slot_id.as_deref(),
        Some(slot1_id.as_str())
    );
    assert!(recovered.attempts[0].completed);
    assert_eq!(recovered.binding.account_id.as_deref(), Some("acct-1"));
    assert_eq!(recovered_agent.prompt_count(), 1);
    assert_ne!(slot1_id, slot2_id);

    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn journey_2d_long_subject_and_quota_reason_still_escalate_route_confirm() {
    let harness = TestHarness::new().await.expect("harness");
    let slot1_key = harness.unique_agent_key("slot-1");
    let slot2_key = harness.unique_agent_key("slot-2");
    let long_reason = format!(
        "错误详情开始：{}错误详情结束（配额已用尽，请确认是否切换）",
        "中文原因🚀".repeat(50)
    );
    assert!(
        long_reason.chars().count() > 200,
        "429 error detail must exceed 200 characters"
    );
    let _slot1_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::quota_exhausted(&long_reason)]),
    );
    let slot2_agent = harness.install_agent(
        &slot2_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );

    let pool = harness
        .create_pool(
            "Long text confirm gate",
            vec![
                slot("acct-1", &slot1_key, "model-1", false),
                slot("acct-2", &slot2_key, "model-2", true),
            ],
            retry_policy(300),
        )
        .expect("pool");
    harness
        .create_bot(
            "worker",
            bot_binding(&pool.id, "acct-1", &slot1_key, "model-1"),
        )
        .expect("worker bot");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("sender bot");

    // Mail subjects are capped at 200 chars by the real mail store; fill the
    // full 200-char budget with multibyte Chinese/emoji content.
    let long_subject = format!("长邮件主题开始：{}【主题结尾】", "中🚀".repeat(93));
    assert_eq!(long_subject.chars().count(), 200);
    let item = harness
        .create_item("worker", "Long subject task")
        .expect("item");
    let dispatch = harness.dispatch().expect("dispatch");
    harness
        .submit_task_mail(&dispatch, "arch", "worker", &item.id, &long_subject)
        .expect("submit long-subject mail");

    wait_until(
        || {
            harness
                .items()
                .ok()
                .and_then(|items| items.find_item(&item.id).ok().flatten())
                .is_some_and(|current| current.status == ItemStatus::NeedsYou)
        },
        "linked item to enter needs_you for long route-confirm context",
    )
    .await;

    let detail = harness
        .items()
        .expect("items")
        .get("worker", &item.id)
        .expect("get item")
        .expect("item exists");
    assert_eq!(detail.item.status, ItemStatus::NeedsYou);
    let ask = detail.item.pending_ask.as_ref().expect("needs_you ask");
    assert!(
        ask.question.chars().count() <= 140,
        "ask question length: {}",
        ask.question.chars().count()
    );
    assert!(
        ask.question.ends_with('?'),
        "ask question must end with a question mark: {}",
        ask.question
    );
    ask.validate().expect("ask must satisfy ItemAsk::validate");
    let waiting_note = detail.item.waiting_note.as_deref().unwrap_or_default();
    assert!(
        waiting_note.contains("acct-2") && waiting_note.contains("model-2"),
        "waiting note: {waiting_note:?}"
    );
    let comment = detail
        .events
        .iter()
        .rev()
        .find(|event| event.kind == crate::bots::items::ItemEventKind::Comment)
        .expect("full route-confirm context comment");
    assert!(
        comment.body.contains(&long_subject),
        "comment must retain the full mail subject"
    );
    assert!(
        comment.body.contains(&long_reason),
        "comment must retain the full 429 error detail"
    );
    assert!(
        comment.body.contains("acct-2") && comment.body.contains("model-2"),
        "comment must retain route target: {}",
        comment.body
    );
    assert_eq!(
        slot2_agent.prompt_count(),
        0,
        "slot 2 must not run silently"
    );

    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn journey_2e_route_confirm_truncation_handles_multibyte_utf8_boundaries() {
    let harness = TestHarness::new().await.expect("harness");
    let slot1_key = harness.unique_agent_key("slot-1");
    let slot2_key = harness.unique_agent_key("slot-2");
    // Emoji-heavy subject and reason guarantee the 140-character cut lands
    // inside a multibyte UTF-8 sequence if truncation ever slices by bytes.
    let emoji_subject = "🚀".repeat(200);
    assert_eq!(emoji_subject.chars().count(), 200);
    let multibyte_reason = format!(
        "429 Too Many Requests: 中文😀边界开始{}中文😀边界结束",
        "中文🚀😀".repeat(60)
    );
    assert!(multibyte_reason.chars().count() > 200);
    let _slot1_agent = harness.install_agent(
        &slot1_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Fail(multibyte_reason.clone())]),
    );
    let slot2_agent = harness.install_agent(
        &slot2_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );

    let pool = harness
        .create_pool(
            "Multibyte confirm gate",
            vec![
                slot("acct-1", &slot1_key, "model-1", false),
                slot("acct-2", &slot2_key, "model-2", true),
            ],
            retry_policy(300),
        )
        .expect("pool");
    harness
        .create_bot(
            "worker",
            bot_binding(&pool.id, "acct-1", &slot1_key, "model-1"),
        )
        .expect("worker bot");
    harness
        .create_bot("arch", EngineBinding::default())
        .expect("sender bot");

    let item = harness
        .create_item("worker", "Multibyte boundary task")
        .expect("item");
    let dispatch = harness.dispatch().expect("dispatch");
    harness
        .submit_task_mail(&dispatch, "arch", "worker", &item.id, &emoji_subject)
        .expect("submit emoji-subject mail");

    wait_until(
        || {
            harness
                .items()
                .ok()
                .and_then(|items| items.find_item(&item.id).ok().flatten())
                .is_some_and(|current| current.status == ItemStatus::NeedsYou)
        },
        "linked item to enter needs_you after multibyte truncation",
    )
    .await;

    let detail = harness
        .items()
        .expect("items")
        .get("worker", &item.id)
        .expect("get item")
        .expect("item exists");
    assert_eq!(detail.item.status, ItemStatus::NeedsYou);
    let ask = detail.item.pending_ask.as_ref().expect("needs_you ask");
    assert!(
        ask.question.chars().count() <= 140,
        "ask question length: {}",
        ask.question.chars().count()
    );
    assert!(
        ask.question.ends_with('?'),
        "ask question must end with a question mark: {}",
        ask.question
    );
    ask.validate().expect("multibyte ask must validate");
    assert!(
        detail
            .events
            .iter()
            .any(|event| event.kind == crate::bots::items::ItemEventKind::Comment
                && event.body.contains(&emoji_subject)
                && event.body.contains(&multibyte_reason)),
        "full multibyte context must remain in the item timeline"
    );
    assert_eq!(slot2_agent.prompt_count(), 0);

    drop(dispatch);
    harness.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn journey_2c_warm_failure_and_ephemeral_close_leave_no_orphan_processes() {
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("warm");
    let agent_id = AgentId(agent_key.clone());
    let workspace = harness.data_dir().join("workspace");
    std::fs::create_dir_all(&workspace).expect("workspace");
    let cwd = workspace.to_string_lossy().to_string();

    // Initialize-stage failure: no process or session record survives.
    harness.fail_next_spawn(&agent_key, "harness initialize failed");
    let spawn_error = harness
        .acp()
        .spawn(harness.agent_config(&agent_key))
        .await
        .expect_err("initialize failure");
    assert!(
        spawn_error.contains("harness initialize failed"),
        "{spawn_error}"
    );
    assert!(harness.acp_snapshot().live_agents.is_empty());
    assert!(harness.persistence().list_sessions().is_empty());

    // Warm session creation failure through the real AcpManager: the
    // sessionless fake process is reclaimed and its state stays empty.
    let failed_warm = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().new_session_fail("session/new failed"),
    );
    let warm_error = harness
        .acp()
        .new_session_with_context(
            &agent_id,
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                ephemeral: true,
                promotable: true,
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect_err("warm session/new failure");
    assert!(warm_error.contains("session/new failed"), "{warm_error}");
    assert_eq!(failed_warm.new_session_attempts(), 1);
    assert!(failed_warm.session_ids().is_empty());
    assert!(failed_warm.ephemeral_session_ids().is_empty());
    assert!(
        harness.acp_snapshot().live_agents.is_empty(),
        "failed warm creation must not leave an active agent"
    );
    assert_eq!(harness.acp_snapshot().launches, 0);
    assert_eq!(harness.acp_snapshot().launch_recipes, 0);
    assert!(harness.persistence().list_sessions().is_empty());
    assert!(harness.wait_agent_shutdown(&failed_warm).await);

    // Unpromoted ephemeral session closed without ever becoming durable: the
    // fake process is reclaimed, and its ephemeral/session tables are cleared.
    let warm = harness.install_agent(&agent_key, HarnessAgentScript::new().new_session_ok());
    let warm_session = harness
        .acp()
        .new_session_with_context(
            &agent_id,
            cwd.clone(),
            Vec::new(),
            SessionCreationContext {
                ephemeral: true,
                promotable: true,
                ..SessionCreationContext::default()
            },
        )
        .await
        .expect("ephemeral warm session");
    let warm_id = warm_session.session_id.0.clone();
    assert_eq!(warm.session_ids(), vec![warm_id.clone()]);
    assert_eq!(warm.ephemeral_session_ids(), vec![warm_id.clone()]);
    assert!(
        harness.persistence().list_sessions().is_empty(),
        "unpromoted ephemeral session never enters the durable session index"
    );
    harness
        .acp()
        .close_session(&agent_id, warm_session.session_id.clone())
        .await
        .expect("close unpromoted ephemeral session");
    assert_eq!(warm.closed_sessions(), vec![warm_id.clone()]);
    assert!(warm.session_ids().is_empty(), "session table cleared");
    assert!(
        warm.ephemeral_session_ids().is_empty(),
        "ephemeral binding table cleared"
    );
    assert!(
        harness.acp_snapshot().live_agents.is_empty(),
        "closing an unpromoted ephemeral session must reclaim the process"
    );
    assert_eq!(harness.acp_snapshot().launches, 0);
    assert_eq!(harness.acp_snapshot().launch_recipes, 0);
    assert!(harness.persistence().list_sessions().is_empty());
    assert!(harness.wait_agent_shutdown(&warm).await);

    // Retrying a durable new session succeeds with exactly one live process.
    let retry = harness.install_agent(&agent_key, HarnessAgentScript::new().new_session_ok());
    let durable = harness
        .acp()
        .new_session_with_context(
            &agent_id,
            cwd,
            Vec::new(),
            SessionCreationContext::default(),
        )
        .await
        .expect("retry new session");
    let durable_id = durable.session_id.0.clone();
    assert_eq!(retry.session_ids(), vec![durable_id.clone()]);
    assert!(!retry.is_shut_down());
    assert_eq!(
        harness.acp_snapshot().live_agents,
        vec![agent_id.clone()],
        "retry must not stack extra live agent records"
    );
    let persisted: HashSet<String> = harness
        .persistence()
        .list_sessions()
        .into_iter()
        .map(|entry| entry.session_id)
        .collect();
    assert_eq!(persisted, HashSet::from([durable_id]));
    assert!(failed_warm.is_shut_down());
    assert!(warm.is_shut_down());
    assert!(!retry.is_shut_down());
    let live_handles = [&failed_warm, &warm, &retry]
        .iter()
        .filter(|handle| !handle.is_shut_down())
        .count();
    assert_eq!(live_handles, 1, "only the retried process remains live");
    assert_eq!(retry.new_session_attempts(), 1);

    harness.shutdown().await;
}
