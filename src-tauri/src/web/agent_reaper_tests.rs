//! Tests for the host idle agent reaper (issue #837, Item #264): the reap
//! decision reads only host-observed activity and the unified tier/presence
//! policy — never connections, subscriptions or presence alone.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;

use crate::acp::manager::AgentPresenceReport;
use crate::acp::session_persistence::{SessionPersistence, SessionRegistration};
use crate::acp::{AcpManager, AgentId, SessionId};
use crate::test_harness::{HarnessAgentScript, HarnessTurn, TestHarness};
use crate::web::agent_reaper::{
    install_agent_idle_baseline, reap_idle_agents, reset_agent_idle_window_for_tests,
    resolved_agent_idle_window, run_agent_idle_reaper, set_agent_idle_window_override,
    DEFAULT_SWEEP_INTERVAL, IDLE_WINDOW_TEST_LOCK,
};
use crate::web::config::{
    DEFAULT_AGENT_IDLE_WINDOW_SECS, MAX_IDLE_AGENTS, MAX_PREWARM_AGENTS,
};
use crate::web::sink::WsRelaySink;

const WINDOW: Duration = Duration::from_secs(30);

fn default_window() -> Duration {
    Duration::from_secs(DEFAULT_AGENT_IDLE_WINDOW_SECS)
}

fn set(sessions: &[&str]) -> HashSet<String> {
    sessions.iter().map(|s| (*s).to_string()).collect()
}

fn ago(secs: u64) -> Instant {
    Instant::now()
        .checked_sub(Duration::from_secs(secs))
        .expect("monotonic clock far enough from its origin")
}

fn later(base: Instant, secs: u64) -> Instant {
    base.checked_add(Duration::from_secs(secs))
        .expect("monotonic clock far enough from its origin")
}

/// Let the fake driver task drain commands the reaper queued just before the
/// stop (the real driver is a thread; the fixture is a tokio task that only
/// progresses when the runtime polls it, which `kill`'s return does not do).
async fn let_fake_driver_drain() {
    for _ in 0..5 {
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn quiet_agent_at(
    manager: &Arc<AcpManager>,
    name: &str,
    sessions: &[&str],
    ephemeral: bool,
    last_active_at: Instant,
) -> (AgentId, Arc<crate::acp::manager::ReapRecord>) {
    let agent_id = AgentId(name.to_string());
    let record = manager.install_test_agent_with_reap_state(
        agent_id.clone(),
        set(sessions),
        false,
        ephemeral,
    );
    record.activity.lock().last_active_at = last_active_at;
    (agent_id, record)
}

fn quiet_agent(
    manager: &Arc<AcpManager>,
    name: &str,
    sessions: &[&str],
    ephemeral: bool,
) -> (AgentId, Arc<crate::acp::manager::ReapRecord>) {
    quiet_agent_at(manager, name, sessions, ephemeral, ago(60))
}

fn report(
    manager: &Arc<AcpManager>,
    session_id: Option<&str>,
    app_visible: bool,
    user_active: bool,
    at: Instant,
) {
    manager.report_agent_presence_at(
        AgentPresenceReport {
            focused_session_id: session_id.map(|id| SessionId(id.to_string())),
            app_visible,
            user_active,
        },
        at,
    );
}

/// A process-only prewarm agent quiet for the whole window is stopped.
#[tokio::test]
async fn quiet_sessionless_agent_is_reaped_after_the_window() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let (agent_id, record) = quiet_agent(&manager, "agent-idle", &[], false);

    let reaped = reap_idle_agents(&manager, Instant::now(), WINDOW).await;
    assert_eq!(reaped, vec![agent_id]);
    assert!(
        manager.list_agents().is_empty(),
        "removed from the registry"
    );
    let_fake_driver_drain().await;
    assert!(*record.shut_down.lock(), "agent received Shutdown");
}

/// An agent whose last activity is younger than the window is kept, and is
/// reaped only once the window has passed.
#[tokio::test]
async fn agent_is_reaped_only_after_the_whole_window_is_quiet() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let (agent_id, record) = quiet_agent(&manager, "agent-recent", &["s1"], false);
    record.activity.lock().last_active_at = ago(10);

    let now = Instant::now();
    assert!(reap_idle_agents(&manager, now, WINDOW).await.is_empty());
    assert_eq!(manager.list_agents(), vec![agent_id.clone()]);

    // Observed 10 seconds later the quiet span is still short of the window.
    assert!(
        reap_idle_agents(&manager, now + Duration::from_secs(10), WINDOW)
            .await
            .is_empty()
    );
    // And once the window since the last activity has fully elapsed.
    let reaped = reap_idle_agents(&manager, now + Duration::from_secs(21), WINDOW).await;
    assert_eq!(reaped, vec![agent_id]);
}

/// An idle durable session (nothing running, nothing pending) does not pin the
/// agent: its history is on disk and reopens on a fresh agent.
#[tokio::test]
async fn idle_durable_session_does_not_pin_the_agent() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let (agent_id, record) = quiet_agent(&manager, "agent-durable", &["s1"], false);

    let reaped = reap_idle_agents(&manager, Instant::now(), WINDOW).await;
    assert_eq!(reaped, vec![agent_id]);
    assert!(
        record.disposed.lock().is_empty(),
        "durable sessions are not disposed"
    );
}

/// Every kind of live evidence blocks the reap, however stale `last_active_at`.
#[tokio::test]
async fn running_evidence_blocks_the_reap() {
    type Edit = fn(&mut crate::acp::AgentActivity);
    let cases: [(&str, Edit); 9] = [
        ("active turn", |a| a.active_turns = 1),
        ("pending approval", |a| a.pending_permissions = 1),
        ("pending question", |a| a.pending_questions = 1),
        ("pending elicitation", |a| a.pending_elicitations = 1),
        ("running agent terminal", |a| a.running_terminals = 1),
        ("running native subagent", |a| a.running_subagents = 1),
        ("reopen in flight", |a| a.reopens_in_flight = 1),
        ("running orchestrated run", |a| {
            a.running_orchestrated_runs = 1
        }),
        ("promotion in flight", |a| a.promotions_in_flight = 1),
    ];
    for (name, edit) in cases {
        let manager = Arc::new(AcpManager::new(vec![]));
        let (agent_id, record) = quiet_agent(&manager, "agent-busy", &["s1"], false);
        edit(&mut record.activity.lock());

        let reaped =
            reap_idle_agents(&manager, Instant::now() + Duration::from_secs(3600), WINDOW).await;
        assert!(reaped.is_empty(), "{name} must block the reap");
        assert_eq!(manager.list_agents(), vec![agent_id], "{name}");
        let_fake_driver_drain().await;
        assert!(
            !*record.shut_down.lock(),
            "{name}: agent must not be stopped"
        );
    }
}

/// A subscriber (or presence) on the session never pins an otherwise quiet
/// agent: the reaper takes no relay or presence input at all.
#[tokio::test]
async fn a_live_subscriber_does_not_pin_a_quiet_agent() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let relay = Arc::new(WsRelaySink::new());
    let (agent_id, _record) = quiet_agent(&manager, "agent-viewed", &["s1"], false);
    relay.seed_session_for_test("s1");
    let (_client, _rx, _replay, _head) = relay
        .subscribe("s1", None, None, &CancellationToken::new())
        .await;
    assert_eq!(relay.session_subscriber_count("s1"), 1);

    let reaped = reap_idle_agents(&manager, Instant::now(), WINDOW).await;
    assert_eq!(reaped, vec![agent_id]);
}

/// The re-probe immediately before the stop aborts the reap when a turn began
/// after the first probe.
#[tokio::test]
async fn reprobe_before_the_stop_aborts_when_a_turn_begins() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let (agent_id, record) = quiet_agent(&manager, "agent-racy", &["s1"], false);
    // Probe 1 (quiet) passes; the turn lands as probe 2 (the re-probe) runs.
    *record.turn_begins_at_probe.lock() = Some(2);

    let reaped = reap_idle_agents(&manager, Instant::now(), WINDOW).await;
    assert!(reaped.is_empty());
    assert_eq!(manager.list_agents(), vec![agent_id]);
    let_fake_driver_drain().await;
    assert!(!*record.shut_down.lock(), "the agent must not be stopped");
    assert_eq!(*record.probes.lock(), 2);
}

/// An unsubscribed ephemeral warm-pool session is disposed first, then the
/// agent is stopped.
#[tokio::test]
async fn ephemeral_session_is_disposed_then_agent_stopped() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let (agent_id, record) = quiet_agent(&manager, "agent-warm", &["warm"], true);

    let reaped = reap_idle_agents(&manager, Instant::now(), WINDOW).await;
    assert_eq!(reaped, vec![agent_id]);
    let_fake_driver_drain().await;
    assert_eq!(*record.disposed.lock(), vec!["warm".to_string()]);
    assert!(*record.shut_down.lock());
}

/// Loop behavior with a tiny window + sweep: a quiet agent disappears once the
/// window elapses, and the loop exits when the shutdown future resolves.
#[tokio::test]
async fn reaper_loop_reaps_quiet_agent_and_exits_on_shutdown() {
    assert_eq!(DEFAULT_SWEEP_INTERVAL, Duration::from_secs(60));
    let manager = Arc::new(AcpManager::new(vec![]));
    let agent_id = AgentId("agent-loop".to_string());
    let record =
        manager.install_test_agent_with_reap_state(agent_id.clone(), HashSet::new(), false, false);
    // Fresh stamp: the agent is only reapable once the (tiny) window passed.
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(run_agent_idle_reaper(
        manager.clone(),
        || Duration::from_millis(150),
        Duration::from_millis(20),
        Box::pin(async move {
            let _ = stop_rx.await;
        }),
    ));

    for _ in 0..100 {
        if manager.list_agents().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        manager.list_agents().is_empty(),
        "quiet agent reaped by the loop"
    );
    let_fake_driver_drain().await;
    assert!(*record.shut_down.lock());

    let _ = stop_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("loop exits on shutdown")
        .expect("loop task joins");
}

/// A sweep that captured its window once would keep the long window and leave
/// the agent up after the closure starts returning a tiny window.
#[tokio::test]
async fn reaper_loop_reads_the_window_on_each_sweep() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let agent_id = AgentId("agent-reread".to_string());
    let _record =
        manager.install_test_agent_with_reap_state(agent_id, HashSet::new(), false, false);
    let secs = Arc::new(AtomicU64::new(60_000));
    let secs_for_loop = Arc::clone(&secs);
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(run_agent_idle_reaper(
        manager.clone(),
        move || Duration::from_millis(secs_for_loop.load(Ordering::Relaxed).max(1)),
        Duration::from_millis(15),
        Box::pin(async move {
            let _ = stop_rx.await;
        }),
    ));

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(
        manager.list_agents().len(),
        1,
        "long window keeps the agent"
    );

    secs.store(1, Ordering::Relaxed);
    for _ in 0..100 {
        if manager.list_agents().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        manager.list_agents().is_empty(),
        "the next sweep uses the new window"
    );

    let _ = stop_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("loop exits on shutdown")
        .expect("loop task joins");
}

/// The reaper loop shortens its wait to the earliest known idle deadline so a
/// 1s window with a 10s sweep cadence is reaped near 1s, not after a full
/// sweep (and never stretched to two sweeps).
#[tokio::test]
async fn reaper_loop_wakes_at_the_earliest_deadline_instead_of_a_full_sweep() {
    let manager = Arc::new(AcpManager::new(vec![]));
    let agent_id = AgentId("agent-deadline".to_string());
    let _record =
        manager.install_test_agent_with_reap_state(agent_id, HashSet::new(), false, false);
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let started = Instant::now();
    let handle = tokio::spawn(run_agent_idle_reaper(
        manager.clone(),
        || Duration::from_secs(1),
        Duration::from_secs(10),
        Box::pin(async move {
            let _ = stop_rx.await;
        }),
    ));
    let wait = async {
        loop {
            if manager.list_agents().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(3), wait)
        .await
        .expect("reaped at the short deadline, not the 10s sweep interval");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "dynamic deadline wake, elapsed {:?}",
        started.elapsed()
    );
    let _ = stop_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("loop exits on shutdown")
        .expect("loop task joins");
}

/// One test owns the process-wide window so the cases cannot race each other.
#[tokio::test]
async fn agent_idle_window_precedence_setting_then_env_lock_then_operator() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();
    let open = resolved_agent_idle_window();
    assert_eq!(open.secs, DEFAULT_AGENT_IDLE_WINDOW_SECS);
    assert_eq!(open.secs, 600);
    assert_eq!(open.source, "default");
    assert_eq!(open.background_secs, 180);
    assert_eq!(open.app_background_secs, 180);
    assert_eq!(open.warm_secs, 60);
    assert_eq!(open.one_shot_fallback_secs, 60);
    assert_eq!(open.max_prewarm_agents, MAX_PREWARM_AGENTS);
    assert_eq!(open.max_idle_agents, MAX_IDLE_AGENTS);

    set_agent_idle_window_override(Some(3600));
    let setting = resolved_agent_idle_window();
    assert_eq!(setting.secs, 3600);
    assert_eq!(setting.background_secs, 180);
    assert_eq!(setting.warm_secs, 60);
    assert_eq!(setting.source, "setting");

    install_agent_idle_baseline(45, Some("env"));
    let locked = resolved_agent_idle_window();
    assert_eq!(locked.secs, 45);
    assert_eq!(locked.background_secs, 45);
    assert_eq!(locked.warm_secs, 45);
    assert_eq!(locked.source, "env");

    set_agent_idle_window_override(None);
    install_agent_idle_baseline(120, Some("operator"));
    let operator = resolved_agent_idle_window();
    assert_eq!(operator.secs, 120);
    assert_eq!(operator.source, "operator");

    reset_agent_idle_window_for_tests();
    assert_eq!(resolved_agent_idle_window().source, "default");
}

async fn manager_with_bot_sessions(sessions: &[(&str, &str)]) -> (tempfile::TempDir, Arc<AcpManager>) {
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    let persistence = SessionPersistence::open(dir.path().join("sessions"))
        .await
        .unwrap();
    for (session_id, slug) in sessions {
        let registration = SessionRegistration {
            session_id: (*session_id).to_string(),
            bot_slug: Some((*slug).to_string()),
            cwd: work.clone(),
            ..SessionRegistration::default()
        };
        persistence.register_session(registration).await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let manager = Arc::new(AcpManager::with_persistence(vec![], persistence));
    (dir, manager)
}

/// Contract update (Item #264): a primary / most recently active bot no
/// longer gets a 2-hour whole-group renewal; all bots share the unified
/// background 3-minute tier.
#[tokio::test]
async fn primary_bot_agent_uses_unified_background_window_no_two_hour_extension() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    let (_first_dir, manager) = manager_with_bot_sessions(&[
        ("s-other", "other-bot"),
        ("s-main", "main-bot"),
    ])
    .await;
    let base = Instant::now();
    let (main_agent, main_record) =
        quiet_agent_at(&manager, "agent-main-bot", &["s-main"], false, base);
    let (other_agent, other_record) =
        quiet_agent_at(&manager, "agent-other-bot", &["s-other"], false, base);

    // At 179s both are inside the 3-minute background window.
    let early = reap_idle_agents(&manager, later(base, 179), default_window()).await;
    assert!(early.is_empty());
    assert_eq!(manager.list_agents().len(), 2);

    // At 180s both are reaped together — no primary-bot extension.
    let mut reaped = reap_idle_agents(&manager, later(base, 180), default_window()).await;
    reaped.sort_by(|a, b| a.0.cmp(&b.0));
    let mut expected = vec![main_agent, other_agent];
    expected.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(reaped, expected);
    let_fake_driver_drain().await;
    assert!(*main_record.shut_down.lock());
    assert!(*other_record.shut_down.lock());

    // Explicit short env baseline still caps every tier.
    reset_agent_idle_window_for_tests();
    install_agent_idle_baseline(45, Some("env"));
    let (_override_dir, override_manager) =
        manager_with_bot_sessions(&[("s-main", "main-bot")]).await;
    let base = Instant::now();
    let (override_main, _) =
        quiet_agent_at(&override_manager, "agent-main-override", &["s-main"], false, base);
    assert!(
        reap_idle_agents(&override_manager, later(base, 44), Duration::from_secs(45))
            .await
            .is_empty()
    );
    let reaped_override =
        reap_idle_agents(&override_manager, later(base, 45), Duration::from_secs(45)).await;
    assert_eq!(reaped_override, vec![override_main]);

    reset_agent_idle_window_for_tests();
}

/// Contract update (Item #264): a newly created bot's agent no longer keeps a
/// 2-hour keep-alive tier; it uses the same unified policy as every agent.
#[tokio::test]
async fn created_bot_agent_uses_unified_policy_without_two_hour_keep_alive() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    let (_dir, manager) =
        manager_with_bot_sessions(&[("s-fresh", "fresh-bot"), ("s-main", "main-bot")]).await;
    let base = Instant::now();
    let (fresh_agent, _fresh_record) =
        quiet_agent_at(&manager, "agent-fresh-bot", &["s-fresh"], false, base);
    let (_main_agent, _main_record) =
        quiet_agent_at(&manager, "agent-main-bot", &["s-main"], false, later(base, 10));

    let reaped_after =
        reap_idle_agents(&manager, later(base, 180), default_window()).await;
    assert_eq!(
        reaped_after,
        vec![fresh_agent],
        "created bot agent reaped on the same 3-minute background window"
    );
    assert_eq!(manager.list_agents().len(), 1);

    reset_agent_idle_window_for_tests();
}

/// Contract update (Item #264): focus is no longer an infinite exemption and
/// previous focus no longer gets 2 hours. The focused, visible, truly active
/// chat gets the 10-minute tier; everyone else gets the 3-minute background
/// tier; after the active window the focused chat is reaped too.
#[tokio::test]
async fn focused_active_agent_uses_ten_minute_tier_then_is_reaped() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (focused, _focused_record) =
        quiet_agent_at(&manager, "agent-focused", &["s-focus"], false, base);
    let (previous, _previous_record) =
        quiet_agent_at(&manager, "agent-previous", &["s-previous"], false, base);
    let (other, _other_record) =
        quiet_agent_at(&manager, "agent-other", &["s-other"], false, base);

    // Focus moves from previous to focused; focus is reported as real user
    // activity on a visible app.
    manager.report_agent_presence_at(
        AgentPresenceReport {
            focused_session_id: Some(SessionId("s-previous".to_string())),
            app_visible: true,
            user_active: true,
        },
        base,
    );
    report(&manager, Some("s-focus"), true, true, base);
    assert_eq!(manager.focused_session_id(), Some(SessionId("s-focus".to_string())));

    // At 179s everyone is kept; at 180s background and previous-focus are
    // reaped, while the fresh user activity keeps the focused chat in its
    // 10-minute tier.
    report(&manager, Some("s-focus"), true, true, later(base, 170));
    assert!(reap_idle_agents(&manager, later(base, 179), default_window())
        .await
        .is_empty());
    let mut reaped = reap_idle_agents(&manager, later(base, 180), default_window()).await;
    reaped.sort_by(|a, b| a.0.cmp(&b.0));
    let mut expected = vec![previous.clone(), other.clone()];
    expected.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(reaped, expected);
    assert_eq!(manager.list_agents(), vec![focused.clone()]);

    // A fresh real user activity keeps the focused chat in the 10-minute tier
    // through 599s.
    report(&manager, Some("s-focus"), true, true, later(base, 590));
    assert!(reap_idle_agents(&manager, later(base, 599), default_window())
        .await
        .is_empty());
    assert_eq!(manager.list_agents(), vec![focused.clone()]);
    // At 600s the focused chat is reaped too — no infinite exemption.
    report(&manager, Some("s-focus"), true, true, later(base, 599));
    let reaped_final = reap_idle_agents(&manager, later(base, 600), default_window()).await;
    assert_eq!(reaped_final, vec![focused]);
    assert!(manager.list_agents().is_empty());

    reset_agent_idle_window_for_tests();
}

/// Scenario 1: tier boundaries across pure prewarm (60s), background (3m),
/// focused idle with no user activity (falls back to 3m), minimized/background
/// app (3m), and focused+active (10m); same bot processes get no whole-group
/// renewal.
#[tokio::test]
async fn unified_idle_tiers_reap_prewarm_background_focused_and_minimized() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    // Pure prewarm with an ephemeral session: kept at 59s, reaped at 60s.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (warm, warm_record) =
        quiet_agent_at(&manager, "agent-prewarm", &["warm"], true, base);
    assert!(
        reap_idle_agents(&manager, later(base, 59), default_window())
            .await
            .is_empty()
    );
    let reaped = reap_idle_agents(&manager, later(base, 60), default_window()).await;
    assert_eq!(reaped, vec![warm]);
    let_fake_driver_drain().await;
    assert_eq!(*warm_record.disposed.lock(), vec!["warm".to_string()]);
    assert!(*warm_record.shut_down.lock());

    // Focused but no (or stale) real user activity falls back to 3 minutes.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (focused, _) = quiet_agent_at(&manager, "agent-no-user", &["s-focus"], false, base);
    report(&manager, Some("s-focus"), true, true, base);
    assert!(
        reap_idle_agents(&manager, later(base, 179), default_window())
            .await
            .is_empty()
    );
    let reaped = reap_idle_agents(&manager, later(base, 180), default_window()).await;
    assert_eq!(
        reaped,
        vec![focused],
        "stale user activity falls back to the 3-minute background window"
    );

    // Minimized / background app reaps a focused chat at 3 minutes even with
    // fresh user input.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (hidden, _) = quiet_agent_at(&manager, "agent-minimized", &["s-hidden"], false, base);
    report(&manager, Some("s-hidden"), false, true, later(base, 170));
    assert!(
        reap_idle_agents(&manager, later(base, 179), default_window())
            .await
            .is_empty()
    );
    let reaped = reap_idle_agents(&manager, later(base, 180), default_window()).await;
    assert_eq!(reaped, vec![hidden]);

    reset_agent_idle_window_for_tests();
}

/// Scenario 2: cross-agent budgets reap the least recently used excess pure
/// prewarm (>1) and evidence-free idle (>3) processes, while every kind of
/// active/protected agent survives even with the oldest activity stamp.
#[tokio::test]
async fn cross_agent_budgets_reap_lru_excess_and_protect_active_work() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    // Prewarm budget: three pure prewarm agents, all inside the 60s window.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (oldest, _) = quiet_agent_at(&manager, "warm-oldest", &["w1"], true, later(base, 1));
    let (middle, _) = quiet_agent_at(&manager, "warm-middle", &["w2"], true, later(base, 10));
    let (newest, _) = quiet_agent_at(&manager, "warm-newest", &["w3"], true, later(base, 20));
    let now = later(base, 30);
    let mut reaped = reap_idle_agents(&manager, now, default_window()).await;
    reaped.sort_by(|a, b| a.0.cmp(&b.0));
    let mut expected = vec![oldest, middle];
    expected.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(reaped, expected, "prewarm budget keeps only the newest (LRU)");
    assert_eq!(manager.list_agents(), vec![newest]);

    // Idle formal budget: four evidence-free durable agents (none past the
    // 3-minute window) plus protected agents with every evidence kind, each
    // older than every idle candidate.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (idle_oldest, _) = quiet_agent_at(&manager, "idle-oldest", &["i1"], false, later(base, 10));
    let (idle_second, _) = quiet_agent_at(&manager, "idle-second", &["i2"], false, later(base, 20));
    let (idle_third, _) = quiet_agent_at(&manager, "idle-third", &["i3"], false, later(base, 30));
    let (idle_newest, _) = quiet_agent_at(&manager, "idle-newest", &["i4"], false, later(base, 40));
    type Edit = fn(&mut crate::acp::AgentActivity);
    let protected_cases: [(&str, Edit); 9] = [
        ("turn", |a| a.active_turns = 1),
        ("approval", |a| a.pending_permissions = 1),
        ("question", |a| a.pending_questions = 1),
        ("elicitation", |a| a.pending_elicitations = 1),
        ("terminal", |a| a.running_terminals = 1),
        ("subagent", |a| a.running_subagents = 1),
        ("orchestrated", |a| a.running_orchestrated_runs = 1),
        ("reopen", |a| a.reopens_in_flight = 1),
        ("promotion", |a| a.promotions_in_flight = 1),
    ];
    let mut protected = Vec::new();
    for (index, (name, edit)) in protected_cases.iter().enumerate() {
        let id = AgentId(format!("protected-{name}"));
        let record = manager.install_test_agent_with_reap_state(
            id.clone(),
            set(&[&format!("p{index}")]),
            false,
            false,
        );
        record.activity.lock().last_active_at = base;
        edit(&mut record.activity.lock());
        protected.push(id);
    }
    let mut reaped = reap_idle_agents(&manager, later(base, 60), default_window()).await;
    reaped.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        reaped,
        vec![idle_oldest],
        "idle budget reaps only the LRU excess"
    );
    let mut remaining = manager.list_agents();
    remaining.sort_by(|a, b| a.0.cmp(&b.0));
    let mut expected_remaining = vec![idle_second, idle_third, idle_newest];
    expected_remaining.extend(protected);
    expected_remaining.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(remaining, expected_remaining, "active/protected agents all survive");

    reset_agent_idle_window_for_tests();
}

/// Review fix P2: mixed tiers must not reap an extra young focused process
/// after a due background process has already left the idle budget pool, and
/// a budget-only candidate whose activity stamp advanced between probes is
/// kept.
#[tokio::test]
async fn budget_excludes_due_selected_and_rechecks_activity_stamp() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    // 1 due newer background (3m tier) + 1 older focused/active (10m tier)
    // + 2 recent background agents. The due background must leave the budget
    // pool first so the older focused agent is not an extra LRU victim.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (due_background, _) =
        quiet_agent_at(&manager, "due-background", &["due"], false, later(base, 100));
    let (focused_oldest, _) =
        quiet_agent_at(&manager, "focused-oldest", &["f1"], false, base);
    let (recent_mid, _) =
        quiet_agent_at(&manager, "recent-mid", &["f2"], false, later(base, 250));
    let (recent_new, _) =
        quiet_agent_at(&manager, "recent-new", &["f3"], false, later(base, 260));
    report(&manager, Some("f1"), true, true, later(base, 299));
    let reaped = reap_idle_agents(&manager, later(base, 300), default_window()).await;
    assert_eq!(
        reaped,
        vec![due_background],
        "only the due background process is reaped; the remaining 3 fit the budget"
    );
    assert_eq!(manager.list_agents().len(), 3);
    assert!(manager.list_agents().contains(&focused_oldest));
    assert!(manager.list_agents().contains(&recent_mid));
    assert!(manager.list_agents().contains(&recent_new));

    // 2. Budget-only candidate whose activity stamp advances between probes.
    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let (oldest, oldest_record) =
        quiet_agent_at(&manager, "budget-star", &["b1"], false, later(base, 1));
    let (_second, _) = quiet_agent_at(&manager, "budget-two", &["b2"], false, later(base, 2));
    let (_third, _) = quiet_agent_at(&manager, "budget-three", &["b3"], false, later(base, 3));
    let (_fourth, _) = quiet_agent_at(&manager, "budget-four", &["b4"], false, later(base, 4));
    // Probe 2 (the pre-stop recheck) advances last_active_at by 1s.
    *oldest_record.touch_at_probe.lock() = Some(2);
    let reaped = reap_idle_agents(&manager, later(base, 5), default_window()).await;
    assert!(
        reaped.is_empty(),
        "a budget-only candidate with a newer activity stamp must be kept"
    );
    assert!(manager.list_agents().contains(&oldest));
    assert_eq!(*oldest_record.probes.lock(), 2);

    reset_agent_idle_window_for_tests();
}

/// Scenario 3: a durable session is unloaded only when the adapter declares
/// safe recovery; unrecoverable durable sessions are never reaped.
#[tokio::test]
async fn unrecoverable_durable_session_agent_is_never_unloaded() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    let manager = Arc::new(AcpManager::new(vec![]));
    let base = Instant::now();
    let agent_id = AgentId("agent-no-recovery".to_string());
    let record = manager.install_test_agent_with_reap_state_recovery(
        agent_id.clone(),
        set(&["s-durable"]),
        false,
        false,
        false,
    );
    record.activity.lock().last_active_at = base;

    let reaped = reap_idle_agents(&manager, later(base, 3600), default_window()).await;
    assert!(reaped.is_empty(), "unrecoverable durable session is protected");
    assert_eq!(manager.list_agents(), vec![agent_id]);
    let_fake_driver_drain().await;
    assert!(!*record.shut_down.lock());
    reset_agent_idle_window_for_tests();
}

/// Scenario 1/2: reaping a prewarm session disposes it and releases its host
/// plan-MCP registration; a durable idle session keeps history and persisted
/// binding and can be restored on the same binding without cross-account.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reaper_releases_plan_mcp_on_prewarm_and_keeps_durable_binding_for_resume() {
    let _guard = IDLE_WINDOW_TEST_LOCK.lock().await;
    reset_agent_idle_window_for_tests();

    // Prewarm session with host plan-MCP registration.
    let harness = TestHarness::new().await.expect("harness");
    let warm_key = harness.unique_agent_key("warm-mcp");
    let _warm = harness.install_agent(
        &warm_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    let cwd = harness.data_dir().to_string_lossy().into_owned();
    let warm = harness
        .acp()
        .new_session_with_context(
            &AgentId(warm_key.clone()),
            cwd,
            Vec::new(),
            crate::acp::manager::SessionCreationContext {
                ephemeral: true,
                promotable: true,
                ..Default::default()
            },
        )
        .await
        .expect("prewarm session");
    assert!(
        !harness
            .acp()
            .plan_tokens_bound_to_for_test(&warm.session_id.0)
            .is_empty(),
        "promotable prewarm binds the plan MCP token"
    );
    let reaped = reap_idle_agents(
        harness.acp(),
        Instant::now() + Duration::from_secs(61),
        default_window(),
    )
    .await;
    assert_eq!(reaped, vec![AgentId(warm_key.clone())]);
    assert!(
        harness
            .acp()
            .plan_tokens_bound_to_for_test(&warm.session_id.0)
            .is_empty(),
        "prewarm reap unregisters the plan MCP session"
    );

    // Durable chat: history + persisted binding survive an idle unload and a
    // new process on the same adapter resumes on the same binding.
    let harness = TestHarness::new().await.expect("harness");
    let agent_key = harness.unique_agent_key("durable");
    let _agent = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new().turns(vec![HarnessTurn::Complete]),
    );
    harness
        .create_bot(
            "writer",
            crate::bots::EngineBinding {
                kind: crate::bots::EngineKind::Acp,
                agent_id: Some(agent_key.clone()),
                provider_id: None,
                model: Some("model-a".to_string()),
                thought_level: None,
                pool_id: Some(crate::routing::AUTO_POOL_ID.to_string()),
                account_id: Some("acct-a".to_string()),
            },
        )
        .expect("bot");
    let session = harness.start_chat_session("writer").await.expect("chat");
    assert_eq!(
        harness.chat_turn(&session, "hello").await.expect("turn"),
        agent_stop_end_turn()
    );
    let binding_before = harness
        .bindings()
        .get(&session.session_id.0)
        .expect("binding read")
        .expect("binding present");
    let cwd_before = harness
        .persistence()
        .metadata(&session.session_id.0)
        .expect("metadata")
        .cwd;

    let reaped = reap_idle_agents(
        harness.acp(),
        Instant::now() + Duration::from_secs(181),
        default_window(),
    )
    .await;
    assert_eq!(reaped, vec![AgentId(agent_key.clone())]);
    assert_eq!(
        harness
            .bindings()
            .get(&session.session_id.0)
            .expect("binding read")
            .as_ref(),
        Some(&binding_before),
        "persisted binding is untouched by the idle unload"
    );
    assert!(
        harness
            .persistence()
            .metadata(&session.session_id.0)
            .is_ok(),
        "durable history metadata stays indexed"
    );

    // A fresh process for the same adapter reopens the historical session and
    // continues on the same persisted binding/account/model/directory.
    let restored = harness.install_agent(
        &agent_key,
        HarnessAgentScript::new()
            .initial_sessions(&[session.session_id.0.as_str()])
            .turns(vec![HarnessTurn::Complete]),
    );
    harness
        .acp()
        .load_session(
            &AgentId(agent_key.clone()),
            session.session_id.clone(),
            cwd_before.clone(),
            Vec::new(),
            Some(Vec::new()),
        )
        .await
        .expect("load restored session");
    let resumed = crate::test_harness::ChatSession {
        session_id: session.session_id.clone(),
        agent_id: AgentId(agent_key.clone()),
        binding: binding_before.clone(),
        cwd: cwd_before.clone(),
    };
    assert_eq!(
        harness.chat_turn(&resumed, "continue").await.expect("resume"),
        agent_stop_end_turn()
    );
    assert_eq!(restored.prompt_count(), 1);
    assert_eq!(
        harness
            .bindings()
            .get(&session.session_id.0)
            .expect("binding read")
            .as_ref(),
        Some(&binding_before),
        "resume does not rewrite or cross the account binding"
    );

    reset_agent_idle_window_for_tests();
}

fn agent_stop_end_turn() -> agent_client_protocol::schema::v1::StopReason {
    agent_client_protocol::schema::v1::StopReason::EndTurn
}
