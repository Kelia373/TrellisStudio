//! Bot-bound automation behavior: bot identity, paused gate, approval park
//! into bot items, and max-turns / timeout circuit breakers.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::control_tests::parked;
use super::tests::{node, edge, settled};
use super::MAX_TURNS_REASON;
use crate::automation::engine::{HttpConfig, TIMEOUT_REASON};
use crate::automation::model::{Automation, Graph, RunStatus, RunTrigger};
use crate::automation::store::AutomationStore;
use crate::automation::test_support::{node_id, test_engine_on, MemoryVault, TestEngine};
use crate::bots::items::{AnswerRequest, BotItems, ItemAuthorKind, ItemStatus};
use crate::bots::{Bots, SaveBotRequest};

fn save_bot(te: &TestEngine, enabled: bool) {
    Bots::new(te.engine.data_dir())
        .save(SaveBotRequest {
            slug: None,
            name: "Arch".into(),
            avatar: None,
            engine_binding: Default::default(),
            memory_mode: Default::default(),
            include_user_md: true,
            mcp_mode: Default::default(),
            mcp_server_ids: Vec::new(),
            skill_mode: Default::default(),
            skill_names: Vec::new(),
            permission_bias: Default::default(),
            extra_args: Vec::new(),
            template_id: None,
            default_working_dir: None,
            enabled,
        })
        .unwrap();
}

fn bot_automation(
    te: &TestEngine,
    name: &str,
    graph: Value,
    max_turns: Option<u32>,
    timeout_ms: Option<u64>,
) -> Automation {
    let mut a = Automation::new("bot:arch".into(), name.into(), te.engine.now_ms());
    a.bot_slug = Some("arch".into());
    a.max_turns = max_turns;
    a.timeout_ms = timeout_ms;
    a.graph = serde_json::from_value::<Graph>(graph).unwrap();
    a.approved_revision = Some(a.revision);
    te.store.create(&a, te.engine.now_ms()).unwrap()
}

fn linear_graph() -> Value {
    json!({
        "nodes": [
            node("shape", json!({ "kind": "transform", "fields": [
                { "name": "step", "value": "one" } ] })),
            node("again", json!({ "kind": "transform", "fields": [
                { "name": "step", "value": "two" } ] })),
            node("last", json!({ "kind": "transform", "fields": [
                { "name": "step", "value": "three" } ] }))
        ],
        "edges": [
            edge("trigger", "out", "shape"),
            edge("shape", "out", "again"),
            edge("again", "out", "last")
        ]
    })
}

fn engine(root: std::path::PathBuf) -> TestEngine {
    test_engine_on(
        Arc::new(AutomationStore::open_in_memory().unwrap()),
        root,
        Arc::new(MemoryVault::default()),
        HttpConfig::default(),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn max_turns_stops_a_bot_run_and_records_a_failed_item() {
    let dir = tempfile::tempdir().unwrap();
    let te = engine(dir.path().to_path_buf());
    save_bot(&te, true);
    let a = bot_automation(&te, "Runaway", linear_graph(), Some(2), Some(60_000));
    let run = te
        .engine
        .start_run(&a, RunTrigger::Manual, 1_000)
        .unwrap();
    let run = settled(&te.store, &run.id).await;
    assert_eq!(run.status, RunStatus::Failed);
    let reason = run.stop_reason.unwrap_or_default();
    assert!(reason.starts_with(MAX_TURNS_REASON), "{reason}");
    let items = BotItems::open(dir.path()).unwrap().list("arch", None).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].status, ItemStatus::Cancelled);
    assert!(items[0].title.contains("Runaway"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn timeout_stops_a_bot_run_before_a_slow_http_node_answers() {
    let dir = tempfile::tempdir().unwrap();
    let te = engine(dir.path().to_path_buf());
    save_bot(&te, true);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            tokio::time::sleep(Duration::from_millis(200)).await;
            use tokio::io::AsyncWriteExt;
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
                .await;
        }
    });
    let graph = json!({
        "nodes": [node("slow", json!({
            "kind": "http", "method": "GET",
            "url": format!("http://127.0.0.1:{port}/slow"),
            "allowed_hosts": ["127.0.0.1"]
        }))],
        "edges": [edge("trigger", "out", "slow")]
    });
    let a = bot_automation(&te, "Slow", graph, Some(20), Some(20));
    let run = te
        .engine
        .start_run(&a, RunTrigger::Manual, 1_000)
        .unwrap();
    let run = settled(&te.store, &run.id).await;
    server.abort();
    assert_eq!(run.status, RunStatus::Failed);
    assert_eq!(run.stop_reason.as_deref(), Some(TIMEOUT_REASON));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_approval_parks_into_a_needs_you_item_and_resumes_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let db = root.join("automations.sqlite");
    let first_store = Arc::new(AutomationStore::open(&db).unwrap());
    let first = test_engine_on(
        first_store,
        root.clone(),
        Arc::new(MemoryVault::default()),
        HttpConfig::default(),
    );
    save_bot(&first, true);
    let graph = json!({
        "nodes": [
            node("gate", json!({ "kind": "approval", "message": "Ship release?",
                "timeout_ms": 60_000 })),
            node("done", json!({ "kind": "transform", "fields": [] }))
        ],
        "edges": [
            edge("trigger", "out", "gate"),
            edge("gate", "out", "done")
        ]
    });
    let a = bot_automation(&first, "Gated", graph, Some(20), Some(60_000));
    let run = first
        .engine
        .start_run(&a, RunTrigger::Manual, 1_000)
        .unwrap();
    for _ in 0..500 {
        let current = first.store.get_run(&run.id).unwrap().unwrap();
        if current.parked.is_some() && !first.engine.is_executing(&a.id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    let items = BotItems::open(&root).unwrap();
    let parked = items
        .list("arch", Some(ItemStatus::NeedsYou))
        .unwrap();
    assert_eq!(parked.len(), 1);
    assert_eq!(parked[0].pending_ask.as_ref().unwrap().question, "Ship release?");
    assert_eq!(
        parked[0].pending_ask.as_ref().unwrap().options,
        vec!["Allow".to_string(), "Deny".to_string()]
    );

    // A new engine on the same SQLite files cold-resumes the parked run.
    let second_store = Arc::new(AutomationStore::open(&db).unwrap());
    let second = test_engine_on(
        second_store,
        root.clone(),
        Arc::new(MemoryVault::default()),
        HttpConfig::default(),
    );
    second.engine.boot();
    let answered = items
        .answer(
            "arch",
            &parked[0].id,
            AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            ItemAuthorKind::Owner,
            30_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, ItemStatus::InProgress);
    let service = crate::automation::service::AutomationService::new(
        second.engine.clone(),
        crate::automation::test_support::no_history(),
    );
    let node_id = crate::automation::model::NodeId::parse("gate").unwrap();
    assert!(service.decide_approval(&run.id, &node_id, true).ok().unwrap());
    let resumed = settled(&second.store, &run.id).await;
    assert_eq!(resumed.status, RunStatus::Succeeded);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bot_worktree_run_with_vanished_directory_fails_instead_of_running_in_bot_folder() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(repo)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
    };
    git(&["init", "-q"]);
    git(&[
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "init",
    ]);
    let te = engine(repo.to_path_buf());
    save_bot(&te, true);
    let graph = json!({
        "nodes": [
            node("gate", json!({
                "kind": "approval", "message": "Continue?", "timeout_ms": 60_000
            })),
            node("done", json!({ "kind": "transform", "fields": [] }))
        ],
        "edges": [
            edge("trigger", "out", "gate"),
            edge("gate", "out", "done")
        ]
    });
    let mut a = bot_automation(&te, "Gated worktree", graph, Some(20), Some(60_000));
    a.isolation = crate::automation::model::Isolation::WorktreePerRun;
    let run = te
        .engine
        .start_run(&a, RunTrigger::Manual, 1_000)
        .unwrap();
    parked(&te, &a, &run.id).await;
    let worktree = repo
        .join(".termul/worktrees")
        .join(run.worktree_id.clone().unwrap());
    assert!(worktree.is_dir(), "{worktree:?}");
    std::fs::remove_dir_all(&worktree).unwrap();

    assert!(te.engine.decide(&run.id, &node_id("gate"), true).unwrap());
    let run = settled(&te.store, &run.id).await;

    assert_eq!(
        (run.status, run.stop_reason.as_deref()),
        (RunStatus::Failed, Some("worktree_missing"))
    );
}
