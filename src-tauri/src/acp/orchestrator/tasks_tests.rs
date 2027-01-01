#![allow(clippy::unwrap_used, clippy::expect_used)]
//! The pure task-graph state machine, with literal transition order and prompt text.

use super::*;
use crate::acp::config::{AgentId, SessionId};
use crate::acp::orchestrator::run::StartRequest;
use crate::acp::orchestrator::wake::{format_wake_prompt, WakeNotice, WakeRun};
use crate::acp::orchestrator::{OrchestratorEngine, RunState, WaitOutcome};

fn caller() -> CallerRef {
    CallerRef {
        agent: AgentId("agent-parent".to_string()),
        session: SessionId("chat-1".to_string()),
    }
}

fn spec(key: &str, depends_on: &[&str]) -> TaskSpec {
    TaskSpec {
        key: key.to_string(),
        title: format!("Task {key}"),
        task: format!("do {key}"),
        agent: "mock-sub".to_string(),
        workspace: SubagentWorkspaceMode::Shared,
        model: None,
        depends_on: depends_on.iter().map(|dep| dep.to_string()).collect(),
    }
}

fn titles(effects: &[TaskEffect]) -> Vec<String> {
    effects.iter().map(|effect| effect.title.clone()).collect()
}

fn completed(result: &str) -> TaskRunOutcome {
    TaskRunOutcome::Completed {
        result: Some(result.to_string()),
        at_ms: 10,
    }
}

fn diamond() -> (TaskGraph, Vec<TaskId>) {
    let mut graph = TaskGraph::default();
    let ids = graph
        .add_tasks(
            caller(),
            vec![
                spec("a", &[]),
                spec("b", &["a"]),
                spec("c", &["a"]),
                spec("d", &["b", "c"]),
            ],
        )
        .expect("diamond graph");
    (graph, ids)
}

#[test]
fn a_diamond_starts_dependents_only_after_every_dependency_succeeds() {
    let (mut graph, ids) = diamond();
    let ready = graph.ready();
    assert_eq!(titles(&ready), vec!["Task a"]);
    assert_eq!(graph.snapshot(&ids[1]).unwrap().state, TaskState::Waiting);
    assert_eq!(graph.snapshot(&ids[2]).unwrap().state, TaskState::Waiting);
    assert_eq!(graph.snapshot(&ids[3]).unwrap().state, TaskState::Waiting);

    let run_a = RunId("sub-a".to_string());
    assert!(graph.mark_running(&ids[0], run_a.clone()));
    assert!(
        graph.ready().is_empty(),
        "the claimed start is not duplicated"
    );
    let effects = graph.on_run_settled(&run_a, completed("alpha"));
    assert!(effects.changed);
    assert_eq!(titles(&effects.ready), vec!["Task b", "Task c"]);
    assert_eq!(effects.blocked, Vec::new());
    assert_eq!(graph.snapshot(&ids[3]).unwrap().state, TaskState::Waiting);

    let run_b = RunId("sub-b".to_string());
    let run_c = RunId("sub-c".to_string());
    assert!(graph.mark_running(&ids[1], run_b.clone()));
    assert!(graph.mark_running(&ids[2], run_c.clone()));
    let effects = graph.on_run_settled(&run_b, completed("bravo"));
    assert!(effects.ready.is_empty(), "d still waits for c");
    assert_eq!(graph.snapshot(&ids[3]).unwrap().state, TaskState::Waiting);
    let effects = graph.on_run_settled(&run_c, completed("charlie"));
    assert_eq!(titles(&effects.ready), vec!["Task d"]);
    assert_eq!(graph.snapshot(&ids[3]).unwrap().state, TaskState::Queued);
    assert_eq!((effects.succeeded, effects.total), (3, 4));
}

#[test]
fn a_failed_dependency_blocks_dependents_but_not_independent_tasks() {
    let (mut graph, ids) = diamond();
    assert_eq!(titles(&graph.ready()), vec!["Task a"]);
    let run_a = RunId("sub-a".to_string());
    assert!(graph.mark_running(&ids[0], run_a.clone()));
    graph.on_run_settled(&run_a, completed("alpha"));
    let run_b = RunId("sub-b".to_string());
    let run_c = RunId("sub-c".to_string());
    assert!(graph.mark_running(&ids[1], run_b.clone()));
    assert!(graph.mark_running(&ids[2], run_c.clone()));

    let effects = graph.on_run_settled(&run_b, TaskRunOutcome::Failed { at_ms: 20 });
    assert_eq!(titles(&effects.blocked), vec!["Task d"]);
    assert_eq!(graph.snapshot(&ids[1]).unwrap().state, TaskState::Failed);
    assert_eq!(graph.snapshot(&ids[2]).unwrap().state, TaskState::Running);
    assert_eq!(graph.snapshot(&ids[3]).unwrap().state, TaskState::Blocked);
    assert!(
        effects.ready.is_empty(),
        "a blocked dependent is never started"
    );

    let late = graph
        .add_tasks(caller(), vec![spec("e", &["b"])])
        .expect("a task on a failed dependency is accepted");
    assert_eq!(graph.snapshot(&late[0]).unwrap().state, TaskState::Blocked);
    assert!(graph.ready().is_empty());
}

#[test]
fn cancelling_a_running_task_cascades_to_transitive_dependents() {
    let mut graph = TaskGraph::default();
    let ids = graph
        .add_tasks(
            caller(),
            vec![
                spec("a", &[]),
                spec("b", &["a"]),
                spec("c", &["b"]),
                spec("d", &["c"]),
            ],
        )
        .expect("chain");
    let run_a = RunId("sub-a".to_string());
    graph.ready();
    graph.mark_running(&ids[0], run_a.clone());

    let cancellation = graph.cancel(&ids[0], 30).expect("cancel");
    assert_eq!(cancellation.outcome, TaskCancelOutcome::StopRequested);
    assert_eq!(cancellation.run, Some(run_a));
    assert_eq!(
        titles(&cancellation.blocked),
        vec!["Task b", "Task c", "Task d"]
    );
    assert_eq!(graph.snapshot(&ids[0]).unwrap().state, TaskState::Cancelled);
    assert_eq!(graph.snapshot(&ids[3]).unwrap().state, TaskState::Blocked);

    let again = graph.cancel(&ids[0], 31).expect("convergent cancel");
    assert_eq!(again.outcome, TaskCancelOutcome::AlreadyEnded);
    assert!(again.blocked.is_empty());
}

#[test]
fn unknown_dependencies_cycles_and_the_unsettled_cap_are_refused() {
    let mut graph = TaskGraph::default();
    assert_eq!(
        graph.add_tasks(caller(), vec![spec("a", &["missing"])]),
        Err(TaskGraphError::UnknownDependency("missing".to_string()))
    );
    assert_eq!(
        graph.add_tasks(caller(), vec![spec("x", &["y"]), spec("y", &["x"])]),
        Err(TaskGraphError::Cycle)
    );
    assert_eq!(
        graph.add_tasks(caller(), vec![spec("x", &["x"])]),
        Err(TaskGraphError::Cycle)
    );

    let many = (0..33)
        .map(|index| {
            let key = format!("t{index}");
            TaskSpec {
                key: key.clone(),
                title: key.clone(),
                task: key,
                agent: "mock-sub".to_string(),
                workspace: SubagentWorkspaceMode::Shared,
                model: None,
                depends_on: Vec::new(),
            }
        })
        .collect::<Vec<_>>();
    assert_eq!(
        graph.add_tasks(caller(), many),
        Err(TaskGraphError::TooMany { max: 32 })
    );
}

#[test]
fn a_capacity_refusal_requeues_the_task_and_the_next_settle_claims_it() {
    let mut graph = TaskGraph::default();
    let ids = graph
        .add_tasks(caller(), vec![spec("a", &[]), spec("b", &[])])
        .expect("batch");
    let ready = graph.ready();
    assert_eq!(titles(&ready), vec!["Task a", "Task b"]);
    let run_a = RunId("sub-a".to_string());
    assert!(graph.mark_running(&ids[0], run_a.clone()));
    assert!(graph.mark_running(&ids[1], RunId("sub-capacity".to_string())));
    graph.requeue(&ids[1]);
    assert_eq!(graph.snapshot(&ids[1]).unwrap().state, TaskState::Queued);
    assert_eq!(graph.snapshot(&ids[1]).unwrap().subagent_id, None);
    assert!(
        graph.ready().is_empty(),
        "already claimed work is not duplicated while a runs"
    );

    let effects = graph.on_run_settled(&run_a, completed("alpha"));
    assert_eq!(titles(&effects.ready), vec!["Task b"]);
}

#[test]
fn a_dependent_prompt_carries_each_dependency_result_tail_capped() {
    let mut graph = TaskGraph::default();
    let ids = graph
        .add_tasks(caller(), vec![spec("a", &[])])
        .expect("dependency");
    graph.ready();
    let run_a = RunId("sub-a".to_string());
    graph.mark_running(&ids[0], run_a.clone());
    graph.on_run_settled(&run_a, completed("alpha result"));
    let ids = graph
        .add_tasks(caller(), vec![spec("b", &["a"])])
        .expect("dependent");
    let ready = graph.ready();
    assert_eq!(ready.len(), 1);
    let plan = graph.plan(&ids[0]).expect("queued dependent plans");
    assert_eq!(
        plan.request.task,
        "do b\n\nResults of the tasks this depends on:\n\n## Task a\nalpha result"
    );

    let long = format!("{}{}", "x".repeat(4_100), "TAIL");
    let mut graph = TaskGraph::default();
    let ids = graph.add_tasks(caller(), vec![spec("a", &[])]).unwrap();
    graph.ready();
    let run_a = RunId("sub-long".to_string());
    graph.mark_running(&ids[0], run_a.clone());
    graph.on_run_settled(
        &run_a,
        TaskRunOutcome::Completed {
            result: Some(long),
            at_ms: 11,
        },
    );
    let ids = graph.add_tasks(caller(), vec![spec("b", &["a"])]).unwrap();
    graph.ready();
    let prompt = graph.plan(&ids[0]).unwrap().request.task;
    assert!(prompt.contains("[Truncated to the last 4000 characters.]"));
    assert!(prompt.ends_with("TAIL"));
    assert!(!prompt.contains(&"x".repeat(4_101)));
}

#[test]
fn the_wake_line_names_progress_starting_and_blocked_tasks() {
    assert_eq!(
        task_graph_line(
            3,
            5,
            &["Task b".to_string(), "Task c".to_string()],
            &["Task d".to_string()],
        ),
        "Task graph: 3 of 5 succeeded; starting: Task b, Task c; blocked: Task d."
    );

    let notice = WakeNotice::Settled {
        run: WakeRun {
            run_id: RunId("sub-a".to_string()),
            title: "Task a".to_string(),
            agent_name: "Mock Sub".to_string(),
            agent_id: "agent-child".to_string(),
            config_id: None,
        },
        state: RunState::Completed,
        result: Some("alpha".to_string()),
        error: None,
        workspace: None,
        graph_line: Some(
            "Task graph: 3 of 5 succeeded; starting: Task b, Task c; blocked: Task d.".to_string(),
        ),
    };
    let prompt = format_wake_prompt(&[notice]);
    assert!(
        prompt.contains("Task graph: 3 of 5 succeeded; starting: Task b, Task c; blocked: Task d."),
        "{prompt}"
    );
}

const HANGING_CHILD: &str = r#"
import json, sys

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

hung = None
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method, rid = msg.get("method"), msg.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "protocolVersion": 1, "agentCapabilities": {}, "authMethods": []}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessionId": "child-1"}})
    elif method == "session/prompt":
        hung = rid
    elif method == "session/cancel" and hung is not None:
        send({"jsonrpc": "2.0", "id": hung, "result": {"stopReason": "cancelled"}})
        hung = None
"#;

struct CapacityHarness {
    engine: std::sync::Arc<OrchestratorEngine>,
    caller: CallerRef,
    _data: tempfile::TempDir,
    _cwd: tempfile::TempDir,
}

fn capacity_harness() -> Option<CapacityHarness> {
    let python = match crate::acp::manager::real_loop_tests::find_python() {
        Some(python) => python,
        None if std::env::var(crate::acp::manager::real_loop_tests::SKIP_ENV).as_deref()
            == Ok("1") =>
        {
            return None;
        }
        None => panic!("this test needs `python3` (or `python`) on PATH"),
    };
    let data = tempfile::tempdir().expect("data dir");
    let cwd = tempfile::tempdir().expect("cwd dir");
    let script = cwd.path().join("child.py");
    std::fs::write(&script, HANGING_CHILD).expect("script");
    let agent = crate::acp::config::AgentConfig {
        trusted_base_config_id: None,
        config_id: Some("mock-sub".to_string()),
        name: "Mock Sub".to_string(),
        command: python.to_string(),
        args: vec!["-u".to_string(), script.to_string_lossy().into_owned()],
        env: std::collections::HashMap::new(),
        allow_terminal: false,
    };
    std::fs::write(
        data.path().join(crate::automation::agents::FILE_NAME),
        serde_json::json!({"schema_version": 1, "agents": {"mock-sub": agent}}).to_string(),
    )
    .expect("registry");
    let manager = std::sync::Arc::new(crate::acp::manager::AcpManager::new(Vec::new()));
    let parent = AgentId("agent-parent".to_string());
    manager.install_test_agent_with_session_roots(
        parent.clone(),
        vec![("chat-1".to_string(), cwd.path().to_path_buf(), false)],
    );
    let engine = std::sync::Arc::new(OrchestratorEngine::new(
        manager,
        data.path().to_path_buf(),
        None,
        tokio::runtime::Handle::current(),
    ));
    Some(CapacityHarness {
        engine,
        caller: CallerRef {
            agent: parent,
            session: SessionId("chat-1".to_string()),
        },
        _data: data,
        _cwd: cwd,
    })
}

fn hanging_start() -> StartRequest {
    StartRequest {
        agent: "mock-sub".to_string(),
        task: "hang".to_string(),
        workspace: SubagentWorkspaceMode::Shared,
        title: Some("blocker".to_string()),
        model: None,
    }
}

fn hanging_spec(key: &str) -> TaskSpec {
    TaskSpec {
        task: "hang".to_string(),
        ..spec(key, &[])
    }
}

fn worktree_spec(key: &str) -> TaskSpec {
    TaskSpec {
        workspace: SubagentWorkspaceMode::Worktree,
        ..hanging_spec(key)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_capacity_queues_graph_tasks_and_starts_one_when_a_run_settles() {
    let Some(harness) = capacity_harness() else {
        return;
    };
    let _serial = crate::acp::manager::real_loop_tests::TIMEOUT_TEST_LOCK
        .lock()
        .await;
    let engine = harness.engine.clone();
    engine
        .update_settings(|settings| {
            settings.max_running = 1;
        })
        .expect("settings");
    let blocker = engine
        .start(harness.caller.clone(), hanging_start())
        .await
        .expect("blocker starts");

    let created = engine
        .create_tasks(
            harness.caller.clone(),
            vec![hanging_spec("a"), hanging_spec("b")],
        )
        .await
        .expect("graph batch is valid even at capacity");
    assert_eq!(created.len(), 2);
    assert!(
        created
            .iter()
            .all(|task| task.state == TaskState::Queued && task.subagent_id.is_none()),
        "capacity leaves both tasks queued: {created:?}"
    );

    engine
        .stop(harness.caller.clone(), blocker.run.clone())
        .await
        .expect("blocker stop");
    let outcome = engine
        .wait(
            harness.caller.clone(),
            blocker.run,
            std::time::Duration::from_secs(30),
        )
        .await
        .expect("blocker wait");
    assert!(matches!(outcome, WaitOutcome::Settled(_)));

    let mut states = Vec::new();
    for _ in 0..200 {
        states = engine
            .list_tasks(&harness.caller)
            .into_iter()
            .map(|task| task.state)
            .collect::<Vec<_>>();
        if states.contains(&TaskState::Running) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(
        states,
        vec![TaskState::Running, TaskState::Queued],
        "one slot starts one graph task and keeps the other queued"
    );
    engine.chat_closed("chat-1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_single_capacity_slot_never_marks_two_graph_tasks_running() {
    let Some(harness) = capacity_harness() else {
        return;
    };
    let _serial = crate::acp::manager::real_loop_tests::TIMEOUT_TEST_LOCK
        .lock()
        .await;
    let engine = harness.engine.clone();
    engine
        .update_settings(|settings| {
            settings.max_running = 1;
        })
        .expect("settings");

    let root = engine.caller_root(&harness.caller);
    {
        let mut graphs = engine.task_graphs.lock();
        graphs
            .entry(root.clone())
            .or_default()
            .add_tasks(
                harness.caller.clone(),
                vec![hanging_spec("a"), hanging_spec("b")],
            )
            .expect("graph");
    }

    let (locked_tx, locked_rx) = std::sync::mpsc::channel();
    let (inspect_tx, inspect_rx) = std::sync::mpsc::channel();
    let holder_engine = engine.clone();
    let holder_root = root.clone();
    let holder = std::thread::spawn(move || {
        let _guard = holder_engine.ledger.lock();
        locked_tx.send(()).expect("lock signal");
        inspect_rx.recv().expect("inspect command");
        holder_engine
            .task_graphs
            .lock()
            .get(&holder_root)
            .map(TaskGraph::snapshots)
            .unwrap_or_default()
            .into_iter()
            .map(|task| task.state)
            .collect::<Vec<_>>()
    });
    locked_rx.recv().expect("ledger locked");

    let pump_engine = engine.clone();
    let pump_root = root.clone();
    let pump = tokio::spawn(async move {
        pump_engine.pump_task_graph(&pump_root).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    inspect_tx.send(()).expect("inspect");
    let during_reservation = holder.join().expect("holder");
    assert_eq!(
        during_reservation,
        vec![TaskState::Queued, TaskState::Queued],
        "no graph task is published as Running before it holds a capacity slot"
    );

    pump.await.expect("pump");
    let states = engine
        .list_tasks(&harness.caller)
        .into_iter()
        .map(|task| task.state)
        .collect::<Vec<_>>();
    assert_eq!(
        states,
        vec![TaskState::Running, TaskState::Queued],
        "the single slot starts one task and leaves the other queued"
    );
    engine.chat_closed("chat-1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_graph_task_start_refusal_settles_failed_instead_of_running() {
    let Some(harness) = capacity_harness() else {
        return;
    };
    let _serial = crate::acp::manager::real_loop_tests::TIMEOUT_TEST_LOCK
        .lock()
        .await;
    let engine = harness.engine.clone();
    engine
        .update_settings(|settings| {
            settings.max_running = 1;
        })
        .expect("settings");
    let blocker = engine
        .start(harness.caller.clone(), hanging_start())
        .await
        .expect("blocker starts");
    let created = engine
        .create_tasks(harness.caller.clone(), vec![hanging_spec("a")])
        .await
        .expect("task graph");
    assert_eq!(created[0].state, TaskState::Queued);

    engine
        .update_settings(|settings| {
            settings.enabled = false;
        })
        .expect("disable");
    engine
        .stop(harness.caller.clone(), blocker.run.clone())
        .await
        .expect("blocker stop");
    let outcome = engine
        .wait(
            harness.caller.clone(),
            blocker.run,
            std::time::Duration::from_secs(30),
        )
        .await
        .expect("blocker wait");
    assert!(matches!(outcome, WaitOutcome::Settled(_)));

    let mut states = Vec::new();
    for _ in 0..200 {
        states = engine
            .list_tasks(&harness.caller)
            .into_iter()
            .map(|task| task.state)
            .collect::<Vec<_>>();
        if states == vec![TaskState::Failed] {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(
        states,
        vec![TaskState::Failed],
        "a disabled start refusal settles the task as Failed, not Running or parked"
    );
    engine.chat_closed("chat-1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_abort_before_announce_releases_capacity_and_starts_queued_task() {
    let Some(harness) = capacity_harness() else {
        return;
    };
    let _serial = crate::acp::manager::real_loop_tests::TIMEOUT_TEST_LOCK
        .lock()
        .await;
    let engine = harness.engine.clone();
    engine
        .update_settings(|settings| {
            settings.max_running = 1;
        })
        .expect("settings");

    // Task a fails asynchronously while preparing its worktree (the harness
    // cwd is not a git repository), before it is ever announced. Task b was
    // parked behind the single capacity slot; it must start on the settle
    // without any later run settling to wake it.
    let created = engine
        .create_tasks(
            harness.caller.clone(),
            vec![worktree_spec("a"), hanging_spec("b")],
        )
        .await
        .expect("graph batch");
    assert_eq!(created.len(), 2);

    let mut states = Vec::new();
    for _ in 0..400 {
        states = engine
            .list_tasks(&harness.caller)
            .into_iter()
            .map(|task| task.state)
            .collect::<Vec<_>>();
        if states == vec![TaskState::Failed, TaskState::Running] {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(
        states,
        vec![TaskState::Failed, TaskState::Running],
        "the failed unannounced start frees its slot and wakes the queued task immediately"
    );
    engine.chat_closed("chat-1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_preminted_run_collision_settles_failed_and_starts_ready_task() {
    let Some(harness) = capacity_harness() else {
        return;
    };
    let _serial = crate::acp::manager::real_loop_tests::TIMEOUT_TEST_LOCK
        .lock()
        .await;
    let engine = harness.engine.clone();
    engine
        .update_settings(|settings| {
            settings.max_running = 1;
        })
        .expect("settings");

    let root = engine.caller_root(&harness.caller);
    let ready = {
        let mut graphs = engine.task_graphs.lock();
        let graph = graphs.entry(root.clone()).or_default();
        graph
            .add_tasks(
                harness.caller.clone(),
                vec![hanging_spec("a"), hanging_spec("b")],
            )
            .expect("graph");
        graph.ready()
    };
    assert_eq!(ready.len(), 2);

    // Occupy the pre-minted id under another chat so the capacity check
    // passes and reservation fails with the collision SpawnFailed.
    let collided = RunId::mint();
    engine.ledger.lock().starting.insert(
        collided.clone(),
        crate::acp::orchestrator::run::Starting {
            root: "other-chat".to_string(),
            parent_agent: AgentId("agent-other".to_string()),
            cancel: tokio_util::sync::CancellationToken::new(),
        },
    );
    engine
        .launch_graph_task_with_preminted_run(&root, ready[0].clone(), collided.clone())
        .await;
    engine.ledger.lock().starting.remove(&collided);

    let mut states = Vec::new();
    for _ in 0..400 {
        states = engine
            .list_tasks(&harness.caller)
            .into_iter()
            .map(|task| task.state)
            .collect::<Vec<_>>();
        if states == vec![TaskState::Failed, TaskState::Running] {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(
        states,
        vec![TaskState::Failed, TaskState::Running],
        "a pre-minted id collision settles Failed and consumes the ready task claim"
    );
    engine.chat_closed("chat-1").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn engine_same_graph_preminted_collision_settles_new_task_and_keeps_old_running() {
    let Some(harness) = capacity_harness() else {
        return;
    };
    let _serial = crate::acp::manager::real_loop_tests::TIMEOUT_TEST_LOCK
        .lock()
        .await;
    let engine = harness.engine.clone();
    engine
        .update_settings(|settings| {
            settings.max_running = 4;
        })
        .expect("settings");

    let root = engine.caller_root(&harness.caller);
    let (ids, ready) = {
        let mut graphs = engine.task_graphs.lock();
        let graph = graphs.entry(root.clone()).or_default();
        let ids = graph
            .add_tasks(
                harness.caller.clone(),
                vec![hanging_spec("a"), hanging_spec("b"), hanging_spec("c")],
            )
            .expect("graph");
        (ids, graph.ready())
    };
    assert_eq!(ready.len(), 3);

    // The graph scans tasks in task-id order when settling by run id. Make the
    // old task the lowest id so a collision lookup by run id would hit it
    // before the newly launched task.
    let mut sorted_ids = ids.clone();
    sorted_ids.sort();
    let old_id = sorted_ids[0].clone();
    let new_id = sorted_ids[1].clone();
    let spare_id = sorted_ids[2].clone();
    let new_effect = ready
        .iter()
        .find(|effect| effect.task_id == new_id)
        .expect("new effect")
        .clone();

    let collided = RunId::mint();
    {
        let mut graphs = engine.task_graphs.lock();
        let graph = graphs.get_mut(&root).expect("graph");
        assert!(
            graph.mark_running(&old_id, collided.clone()),
            "old task holds the colliding run id"
        );
    }
    // Occupy the same id under another chat so the capacity check passes and
    // the new task's reservation fails with the collision SpawnFailed.
    engine.ledger.lock().starting.insert(
        collided.clone(),
        crate::acp::orchestrator::run::Starting {
            root: "other-chat".to_string(),
            parent_agent: AgentId("agent-other".to_string()),
            cancel: tokio_util::sync::CancellationToken::new(),
        },
    );
    engine
        .launch_graph_task_with_preminted_run(&root, new_effect, collided.clone())
        .await;
    engine.ledger.lock().starting.remove(&collided);

    let mut states = Vec::new();
    for _ in 0..400 {
        let snapshots = engine.list_tasks(&harness.caller);
        states = vec![old_id.clone(), new_id.clone(), spare_id.clone()]
            .into_iter()
            .map(|id| {
                snapshots
                    .iter()
                    .find(|task| task.task_id == id)
                    .expect("task snapshot")
                    .state
            })
            .collect();
        if states == vec![TaskState::Running, TaskState::Failed, TaskState::Running] {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(
        states,
        vec![TaskState::Running, TaskState::Failed, TaskState::Running],
        "the colliding new task fails by id, the old task keeps running, and the parked ready task starts"
    );
    let snapshots = engine.list_tasks(&harness.caller);
    let old = snapshots
        .iter()
        .find(|task| task.task_id == old_id)
        .expect("old snapshot");
    assert_eq!(old.state, TaskState::Running);
    assert_eq!(old.subagent_id, Some(collided));
    let collided_task = snapshots
        .iter()
        .find(|task| task.task_id == new_id)
        .expect("new snapshot");
    assert_eq!(collided_task.state, TaskState::Failed);
    assert_eq!(collided_task.subagent_id, None);
    assert!(collided_task.ended_at.is_some());
    engine.chat_closed("chat-1").await;
}
