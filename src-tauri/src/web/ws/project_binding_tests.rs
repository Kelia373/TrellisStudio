#![allow(clippy::unwrap_used, clippy::expect_used)]
//! `create_session` project binding: the host stamps the owning project once.

use super::projects::resolve_session_project;
use super::*;
use crate::web::project_registry::ProjectSummary;

fn summary(id: &str, path: &str, archived: bool) -> ProjectSummary {
    ProjectSummary {
        id: id.to_string(),
        name: format!("Project {id}"),
        color: "blue".to_string(),
        path: Some(path.to_string()),
        is_archived: archived,
        is_default: false,
    }
}

fn registry() -> ProjectRegistry {
    let registry = ProjectRegistry::new();
    registry.set(
        vec![
            summary("p-1", "/work/one", false),
            summary("p-2", "/work/two", false),
            summary("p-old", "/work/old", true),
        ],
        None,
    );
    registry
}

#[test]
fn explicit_registered_project_wins_over_the_cwd_match() {
    let registry = registry();
    assert_eq!(
        resolve_session_project(&registry, Some("p-2"), "/work/one/src"),
        Ok("p-2".to_string())
    );
}

#[test]
fn explicit_archived_project_is_still_registered() {
    let registry = registry();
    assert_eq!(
        resolve_session_project(&registry, Some("p-old"), "/elsewhere"),
        Ok("p-old".to_string())
    );
}

#[test]
fn without_an_explicit_id_the_cwd_selects_the_registry_project() {
    let registry = registry();
    assert_eq!(
        resolve_session_project(&registry, None, "/work/one/src"),
        Ok("p-1".to_string())
    );
    assert_eq!(
        resolve_session_project(&registry, Some("  "), "/work/two"),
        Ok("p-2".to_string())
    );
}

#[test]
fn an_unmatched_cwd_is_stamped_unassigned() {
    let registry = registry();
    assert_eq!(
        resolve_session_project(&registry, None, "/somewhere/else"),
        Ok(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID.to_string())
    );
}

#[test]
fn an_unknown_explicit_id_is_rejected_not_defaulted() {
    let registry = registry();
    assert_eq!(
        resolve_session_project(&registry, Some("ghost"), "/work/one"),
        Err("ghost".to_string())
    );
}

#[tokio::test]
async fn create_session_with_an_unknown_project_replies_not_found_before_touching_the_agent() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/work/one", "projectId": "ghost"}),
        &acp,
        &registry,
        None,
        None,
    )
    .await;

    assert!(!reply.ok);
    assert_eq!(reply.err.unwrap().code, "not_found");
}

#[tokio::test]
async fn create_session_refuses_a_cwd_outside_every_project() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/tmp"}),
        &acp,
        &registry,
        None,
        None,
    )
    .await;
    assert!(!reply.ok);
    let err = reply.err.unwrap();
    assert_eq!(err.code, "unsupported");
    assert!(
        err.message.contains("registered project"),
        "{}",
        err.message
    );
}

#[tokio::test]
async fn create_session_refuses_the_quick_chat_root_and_a_chat_folder() {
    let root = tempfile::tempdir().unwrap();
    let _guard = crate::acp::quick_chat::set_quick_chat_root_for_test(root.path());
    std::fs::create_dir_all(root.path()).unwrap();
    let chat = root.path().join("chat-1");
    std::fs::create_dir(&chat).unwrap();
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    for cwd in [
        root.path().to_string_lossy().to_string(),
        chat.to_string_lossy().to_string(),
    ] {
        let reply = projects::handle_create_session(
            "r1".to_string(),
            &json!({"agentId": "a-1", "cwd": cwd, "projectId": "p-1"}),
            &acp,
            &registry,
            None,
            None,
        )
        .await;
        assert!(!reply.ok, "{cwd}");
        let err = reply.err.unwrap();
        assert_eq!(err.code, "unsupported");
        assert!(
            err.message.contains("quick chats"),
            "{}: {}",
            cwd,
            err.message
        );
    }
}

#[tokio::test]
async fn create_session_with_a_registered_project_reaches_the_agent() {
    // The no-op manager has no agent, so a request that passes project
    // resolution fails later with the unknown-agent error (the project
    // refusal is `project '<id>' not found`).
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/work/one", "projectId": "p-2"}),
        &acp,
        &registry,
        None,
        None,
    )
    .await;

    assert!(!reply.ok);
    let message = reply.err.unwrap().message;
    assert!(message.starts_with("unknown agent"), "{message}");
}

#[tokio::test]
async fn add_project_refuses_the_reserved_unassigned_id() {
    let relay = Arc::new(WsRelaySink::new());
    let registry = Arc::new(ProjectRegistry::new());
    let acp = Arc::new(AcpManager::new(vec![]));
    let (tx, _rx) = super::tests::test_outbound();
    let env = super::tests::test_env(
        &acp,
        &relay,
        &registry,
        &tx,
        &Arc::new(Subscriptions::default()),
    );
    let reply = projects::handle_add_project(
        "r1".to_string(),
        &json!({
            "id": crate::acp::session_persistence::UNASSIGNED_PROJECT_ID,
            "name": "x",
            "path": "/work/one",
            "color": "blue"
        }),
        &env,
    )
    .await;

    assert!(!reply.ok);
    assert_eq!(reply.err.unwrap().code, "unsupported");
    assert!(registry.snapshot().projects.is_empty());
}

#[test]
fn a_renderer_fed_project_with_the_reserved_id_is_never_registered() {
    let registry = ProjectRegistry::new();
    registry.set(
        vec![
            summary(
                crate::acp::session_persistence::UNASSIGNED_PROJECT_ID,
                "/work/one",
                false,
            ),
            summary("p-1", "/work/two", false),
        ],
        None,
    );
    assert!(!registry.contains(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID));
    assert!(registry.contains("p-1"));
}

#[tokio::test]
async fn post_projects_refuses_the_reserved_unassigned_id() {
    use axum::Json;
    use axum::extract::{ConnectInfo, State};
    use axum::response::IntoResponse;

    let state = super::tests::ws_test_app_state();
    let registry = state.registry.clone();
    let response = crate::web::projects_api::create_project(
        State(state),
        ConnectInfo("127.0.0.1:1".parse().unwrap()),
        Json(
            serde_json::from_value(json!({
                "id": crate::acp::session_persistence::UNASSIGNED_PROJECT_ID,
                "name": "x",
                "path": "/work/one",
                "color": "blue"
            }))
            .unwrap(),
        ),
    )
    .await
    .into_response();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();

    assert_eq!(body["success"], json!(false));
    assert_eq!(body["code"], json!("VALIDATION_ERROR"));
    assert!(!registry.contains(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID));
}

#[test]
fn a_default_naming_the_reserved_id_is_not_kept() {
    let registry = ProjectRegistry::new();
    registry.set(
        vec![summary("p-1", "/work/one", false)],
        Some(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID.to_string()),
    );
    assert_eq!(registry.snapshot().default_project_id, None);
}

#[test]
fn upserting_the_reserved_id_never_registers_it() {
    let registry = ProjectRegistry::new();
    registry.upsert(summary(
        crate::acp::session_persistence::UNASSIGNED_PROJECT_ID,
        "/work/one",
        false,
    ));
    assert!(!registry.contains(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID));
}

/// Add and remove publish the registry as it is AFTER the mutation, so a
/// watcher's delta is the list it should hold.
#[tokio::test]
async fn add_and_remove_project_publish_the_post_mutation_list_to_watchers() {
    let relay = Arc::new(WsRelaySink::new());
    let registry = Arc::new(ProjectRegistry::new());
    let (out, mut rx) = outbound_channel(16, 15);
    relay
        .watches()
        .subscribe(crate::web::watch::WatchKind::Projects, "", &out, || {
            json!(null)
        })
        .expect("watch");
    let _state = rx.try_recv().expect("full-state frame");
    let acp = Arc::new(AcpManager::new(vec![]));
    let (tx, _tx_rx) = super::tests::test_outbound();
    let env = super::tests::test_env(
        &acp,
        &relay,
        &registry,
        &tx,
        &Arc::new(Subscriptions::default()),
    );
    let dir = std::env::temp_dir().join(format!("termul-pub-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    let added = projects::handle_add_project(
        "r1".to_string(),
        &json!({"id": "p-new", "name": "New", "path": dir.display().to_string(), "color": "blue"}),
        &env,
    )
    .await;
    assert!(added.ok, "{:?}", added.err);
    let removed =
        projects::handle_remove_project("r2".to_string(), &json!({"projectId": "p-new"}), &env)
            .await;
    assert!(removed.ok, "{:?}", removed.err);

    let mut lists = Vec::new();
    while let Ok(Outbound::Watch(frame)) = rx.try_recv() {
        let delta = frame.delta_value().expect("delta");
        lists.push(delta["projects"].as_array().expect("projects").len());
    }
    assert_eq!(
        lists,
        vec![1, 0],
        "the delta after add holds the project, after remove it does not"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// Update publishes the registry as it is after the change (a rename shows in
/// the watcher's list).
#[tokio::test]
async fn update_project_publishes_the_renamed_list_to_watchers() {
    let relay = Arc::new(WsRelaySink::new());
    let registry = Arc::new(registry());
    let (out, mut rx) = outbound_channel(16, 15);
    relay
        .watches()
        .subscribe(crate::web::watch::WatchKind::Projects, "", &out, || {
            json!(null)
        })
        .expect("watch");
    let _state = rx.try_recv().expect("full-state frame");
    let acp = Arc::new(AcpManager::new(vec![]));
    let (tx, _tx_rx) = super::tests::test_outbound();
    let env = super::tests::test_env(
        &acp,
        &relay,
        &registry,
        &tx,
        &Arc::new(Subscriptions::default()),
    );

    let reply = projects::handle_update_project(
        "r1".to_string(),
        &json!({"projectId": "p-1", "name": "Renamed"}),
        &env,
    )
    .await;
    assert!(reply.ok, "{:?}", reply.err);

    let Ok(Outbound::Watch(frame)) = rx.try_recv() else {
        panic!("expected a projects delta");
    };
    let delta = frame.delta_value().expect("delta");
    let renamed = delta["projects"]
        .as_array()
        .expect("projects")
        .iter()
        .find(|p| p["id"] == "p-1")
        .expect("p-1 in the list");
    assert_eq!(renamed["name"], "Renamed");
}

#[tokio::test]
async fn create_session_with_an_unknown_bot_is_refused_before_the_agent() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let data = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(data.path());

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/work/one", "projectId": "p-1", "botSlug": "ghost"}),
        &acp,
        &registry,
        None,
        Some(&bots),
    )
    .await;

    assert!(!reply.ok);
    assert_eq!(reply.err.unwrap().code, "unsupported");
}

#[tokio::test]
async fn create_session_without_a_bot_store_says_so() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/work/one", "projectId": "p-1", "botSlug": "dev"}),
        &acp,
        &registry,
        None,
        None,
    )
    .await;

    assert!(!reply.ok);
    let error = reply.err.unwrap();
    assert_eq!(error.code, "unsupported");
    assert!(error.message.contains("BOT_STORE_UNAVAILABLE"), "{}", error.message);
}

#[tokio::test]
async fn create_session_refuses_a_paused_bot_with_bot_paused() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let data = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(data.path());
    bots.save(crate::bots::SaveBotRequest {
        slug: None,
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    })
    .unwrap();
    bots.save(crate::bots::SaveBotRequest {
        slug: Some("dev".into()),
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: false,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    })
    .unwrap();

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/work/one", "projectId": "p-1", "botSlug": "dev"}),
        &acp,
        &registry,
        None,
        Some(&bots),
    )
    .await;

    assert!(!reply.ok);
    let error = reply.err.unwrap();
    assert_eq!(error.code, "BOT_PAUSED");
    assert!(error.message.contains("paused"), "{}", error.message);
}

#[tokio::test]
async fn a_bound_bot_resolves_before_the_agent_is_contacted() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let data = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(data.path());
    bots.save(crate::bots::SaveBotRequest {
        slug: None,
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    })
    .unwrap();

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/work/one", "projectId": "p-1", "botSlug": "dev"}),
        &acp,
        &registry,
        None,
        Some(&bots),
    )
    .await;

    // The bot resolved; the agent lookup is what fails next.
    assert!(!reply.ok);
    let error = reply.err.unwrap();
    assert!(error.message.contains("unknown agent"), "{}", error.message);
}

#[tokio::test]
async fn a_bot_chat_with_no_workspace_falls_back_to_the_bots_own_folder() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let data = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(data.path());
    let mut body = crate::bots::SaveBotRequest {
        slug: None,
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    };
    body.name = "Dev".into();
    bots.save(body).unwrap();

    // No `cwd` at all: the bot's folder becomes the workspace, which is then
    // judged like any other (outside this test's registry, so the refusal is
    // about the project, never about a missing cwd).
    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "projectId": "p-1", "botSlug": "dev"}),
        &acp,
        &registry,
        None,
        Some(&bots),
    )
    .await;

    assert!(!reply.ok);
    let error = reply.err.unwrap();
    assert!(
        !error.message.contains("non-empty `cwd`"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn a_bot_workspace_is_accepted_although_it_is_not_a_project() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let data = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(data.path());
    bots.save(crate::bots::SaveBotRequest {
        slug: None,
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    })
    .unwrap();
    let folder = bots.folder_of("dev").unwrap();

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({
            "agentId": "a-1",
            "cwd": folder.display().to_string(),
            "botSlug": "dev"
        }),
        &acp,
        &registry,
        None,
        Some(&bots),
    )
    .await;

    // The bot's folder is not a project, yet the chat is allowed to start in
    // it: the next failure is the unknown agent, not the workspace.
    assert!(!reply.ok);
    let error = reply.err.unwrap();
    assert!(
        error.message.contains("unknown agent"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn a_plain_chat_outside_every_project_is_still_refused() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({"agentId": "a-1", "cwd": "/tmp/not-a-project"}),
        &acp,
        &registry,
        None,
        None,
    )
    .await;

    assert!(!reply.ok);
}

#[tokio::test]
async fn a_bot_workspace_may_not_climb_out_with_a_parent_component() {
    let acp = Arc::new(AcpManager::new(vec![]));
    let registry = Arc::new(registry());
    let data = tempfile::tempdir().unwrap();
    let bots = crate::bots::Bots::new(data.path());
    bots.save(crate::bots::SaveBotRequest {
        slug: None,
        name: "Dev".into(),
        avatar: None,
        engine_binding: Default::default(),
        memory_mode: Default::default(),
        include_user_md: true,
        mcp_mode: Default::default(),
        mcp_server_ids: Vec::new(),
        skill_mode: Default::default(),
        skill_names: Vec::new(),
        permission_bias: Default::default(),
        enabled: true,
        extra_args: Vec::new(),
        template_id: None,
        default_working_dir: None,
    })
    .unwrap();
    let escaping = format!("{}/../../etc", bots.folder_of("dev").unwrap().display());

    let reply = projects::handle_create_session(
        "r1".to_string(),
        &json!({
            "agentId": "a-1",
            "cwd": escaping,
            "botSlug": "dev"
        }),
        &acp,
        &registry,
        None,
        Some(&bots),
    )
    .await;

    assert!(!reply.ok);
    let error = reply.err.unwrap();
    assert!(
        error.message.contains("parent directory"),
        "{}",
        error.message
    );
}

// ---- Reopen cwd validation: load_session / resume_session ----

struct ReopenFixture {
    _root: tempfile::TempDir,
    p1: std::path::PathBuf,
    p1_nested: std::path::PathBuf,
    p2: std::path::PathBuf,
    worktrees_container: std::path::PathBuf,
    p1_worktree: std::path::PathBuf,
    p1_worktree_other: std::path::PathBuf,
    plain_worktree_dir: std::path::PathBuf,
    outside_worktree: std::path::PathBuf,
    registry: Arc<ProjectRegistry>,
}

fn run_git(dir: &std::path::Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
}

fn reopen_fixture() -> ReopenFixture {
    let root = tempfile::tempdir().unwrap();
    let p1 = root.path().join("project-one");
    let p1_nested = p1.join("nested-project");
    let p2 = root.path().join("project-two");
    let worktrees_container = p1.join(".termul").join("worktrees");
    let p1_worktree = worktrees_container.join("feat");
    let p1_worktree_other = worktrees_container.join("other");
    let plain_worktree_dir = worktrees_container.join("plain");
    let outside_worktree = root.path().join("external-worktree");
    for dir in [&p1, &p1_nested, &p2, &worktrees_container] {
        std::fs::create_dir_all(dir).unwrap();
    }
    run_git(&p1, &["init", "-q"]);
    run_git(
        &p1,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ],
    );
    run_git(
        &p1,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feat",
            &p1_worktree.to_string_lossy().replace('\\', "/"),
            "HEAD",
        ],
    );
    run_git(
        &p1,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "other",
            &p1_worktree_other.to_string_lossy().replace('\\', "/"),
            "HEAD",
        ],
    );
    run_git(
        &p1,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "external",
            &outside_worktree.to_string_lossy().replace('\\', "/"),
            "HEAD",
        ],
    );
    std::fs::create_dir_all(&plain_worktree_dir).unwrap();
    let registry = ProjectRegistry::new();
    registry.set(
        vec![
            summary("p-1", &p1.to_string_lossy(), false),
            summary("p-1-nested", &p1_nested.to_string_lossy(), false),
            summary("p-2", &p2.to_string_lossy(), false),
        ],
        None,
    );
    ReopenFixture {
        _root: root,
        p1,
        p1_nested,
        p2,
        worktrees_container,
        p1_worktree,
        p1_worktree_other,
        plain_worktree_dir,
        outside_worktree,
        registry: Arc::new(registry),
    }
}

async fn register_reopen_session(
    persistence: &crate::acp::SessionPersistence,
    session_id: &str,
    cwd: &std::path::Path,
    project_id: Option<&str>,
    worktree_path: Option<&std::path::Path>,
) {
    persistence
        .register_session(crate::acp::SessionRegistration {
            session_id: session_id.to_string(),
            stable_agent_namespace: Some("config:test".to_string()),
            runtime_agent_id: Some("agent-1".to_string()),
            project_id: project_id.map(str::to_string),
            cwd: cwd.to_path_buf(),
            worktree_path: worktree_path.map(|path| path.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .await
        .unwrap();
}

async fn route_reopen_observing_agent(
    fixture: &ReopenFixture,
    persistence: &Arc<crate::acp::SessionPersistence>,
    request_type: &str,
    session_id: &str,
    cwd: &std::path::Path,
) -> (
    WsReply,
    tokio::sync::mpsc::UnboundedReceiver<Option<Vec<agent_client_protocol::schema::v1::McpServer>>>,
) {
    let relay = Arc::new(WsRelaySink::with_persistence(8, Arc::clone(persistence)));
    let acp = Arc::new(crate::acp::AcpManager::with_persistence(
        vec![],
        Arc::clone(persistence),
    ));
    let sent = acp.install_test_agent_with_resume(
        crate::acp::AgentId("agent-1".to_string()),
        [session_id.to_string()].into_iter().collect(),
    );
    let (tx, _rx) = super::tests::test_outbound();
    let subs = Arc::new(Subscriptions::default());
    let env = super::tests::test_env(&acp, &relay, &fixture.registry, &tx, &subs);
    let frame = json!({
        "id": "r1",
        "type": request_type,
        "payload": {
            "agentId": "agent-1",
            "sessionId": session_id,
            "cwd": cwd.to_string_lossy().to_string(),
        }
    })
    .to_string();
    let reply = super::tests::route(&frame, &env).await;
    (reply, sent)
}

async fn route_reopen(
    fixture: &ReopenFixture,
    persistence: &Arc<crate::acp::SessionPersistence>,
    request_type: &str,
    session_id: &str,
    cwd: &std::path::Path,
) -> WsReply {
    route_reopen_observing_agent(fixture, persistence, request_type, session_id, cwd)
        .await
        .0
}

fn relocate_worktree_without_prune(worktree: &std::path::Path, relocated: &std::path::Path) {
    std::fs::rename(worktree, relocated).unwrap();
}

fn replace_with_plain_directory(path: &std::path::Path) {
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(path.join("marker.txt"), "plain directory").unwrap();
}

fn replace_with_foreign_repository(path: &std::path::Path) {
    std::fs::create_dir_all(path).unwrap();
    run_git(path, &["init", "-q"]);
    run_git(
        path,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "foreign",
        ],
    );
}

fn assert_reopen_refused_without_starting_agent(
    label: &str,
    reply: WsReply,
    mut sent: tokio::sync::mpsc::UnboundedReceiver<
        Option<Vec<agent_client_protocol::schema::v1::McpServer>>,
    >,
) {
    assert!(!reply.ok, "{label} must be refused");
    let error = reply.err.expect("error envelope");
    assert_eq!(error.code, "unsupported", "{label}: {}", error.message);
    assert!(
        error.message.to_lowercase().contains("worktree"),
        "{label}: the refusal must explain the worktree mismatch: {}",
        error.message
    );
    assert!(
        sent.try_recv().is_err(),
        "{label}: a refused reopen must not start the agent"
    );
}

#[tokio::test]
async fn reopen_resume_refuses_a_cwd_in_another_project() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-a", &fixture.p1, Some("p-1"), None).await;

    let reply = route_reopen(&fixture, &persistence, "resume_session", "sess-a", &fixture.p2).await;
    persistence.shutdown().await.unwrap();

    assert!(!reply.ok, "a project session must not resume in another project");
    let error = reply.err.expect("error envelope");
    assert_eq!(error.code, "unsupported");
    assert!(
        error.message.contains("does not belong"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn reopen_load_refuses_a_cwd_in_another_project() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-b", &fixture.p1, Some("p-1"), None).await;

    let reply = route_reopen(&fixture, &persistence, "load_session", "sess-b", &fixture.p2).await;
    persistence.shutdown().await.unwrap();

    assert!(!reply.ok, "a project session must not load in another project");
    let error = reply.err.expect("error envelope");
    assert_eq!(error.code, "unsupported");
    assert!(
        error.message.contains("does not belong"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn reopen_resume_allows_a_managed_worktree_of_the_sessions_project() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-wt", &fixture.p1, Some("p-1"), None).await;

    let reply = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-wt",
        &fixture.p1_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        reply.ok,
        "a managed worktree under the session's project must stay reopenable: {:?}",
        reply.err
    );
}

#[tokio::test]
async fn reopen_resume_allows_the_worktree_recorded_on_the_session() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-outside",
        &fixture.outside_worktree,
        Some("p-1"),
        Some(&fixture.outside_worktree),
    )
    .await;

    let reply = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-outside",
        &fixture.outside_worktree,
    )
    .await;
    let load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-outside",
        &fixture.outside_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        reply.ok,
        "the session's recorded external linked worktree stays reopenable: {:?}",
        reply.err
    );
    assert!(
        load.ok,
        "the session's recorded external linked worktree stays loadable: {:?}",
        load.err
    );
}

#[tokio::test]
async fn reopen_resume_allows_a_recorded_managed_worktree_of_the_sessions_project() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-recorded-managed",
        &fixture.p1_worktree,
        Some("p-1"),
        Some(&fixture.p1_worktree),
    )
    .await;

    let resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-recorded-managed",
        &fixture.p1_worktree,
    )
    .await;
    let load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-recorded-managed",
        &fixture.p1_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        resume.ok,
        "the session's recorded internal linked worktree stays reopenable: {:?}",
        resume.err
    );
    assert!(
        load.ok,
        "the session's recorded internal linked worktree stays loadable: {:?}",
        load.err
    );
}

#[tokio::test]
async fn reopen_allows_a_non_git_registered_project_at_its_own_root() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-non-git", &fixture.p2, Some("p-2"), None).await;

    let resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-non-git",
        &fixture.p2,
    )
    .await;
    let load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-non-git",
        &fixture.p2,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        resume.ok,
        "a non-git project session keeps reopening at its own root: {:?}",
        resume.err
    );
    assert!(
        load.ok,
        "a non-git project session keeps loading at its own root: {:?}",
        load.err
    );
}

#[tokio::test]
async fn reopen_resume_legacy_unassigned_session_keeps_its_own_folder_and_refuses_another() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-legacy", &fixture.p1, None, None).await;

    let foreign =
        route_reopen(&fixture, &persistence, "resume_session", "sess-legacy", &fixture.p2).await;
    let own =
        route_reopen(&fixture, &persistence, "resume_session", "sess-legacy", &fixture.p1).await;
    persistence.shutdown().await.unwrap();

    assert!(
        !foreign.ok,
        "an unassigned/legacy session must not resume in a different folder"
    );
    let error = foreign.err.expect("error envelope");
    assert!(
        error.message.contains("does not match"),
        "{}",
        error.message
    );
    assert!(
        own.ok,
        "a legacy session resumes in its persisted folder: {:?}",
        own.err
    );
}

#[tokio::test]
async fn reopen_quick_session_uses_its_host_minted_folder() {
    let fixture = reopen_fixture();
    let quick_root = fixture._root.path().join("quick-chats");
    std::fs::create_dir_all(&quick_root).unwrap();
    let quick_dir = quick_root.join("chat-1");
    std::fs::create_dir_all(&quick_dir).unwrap();
    let _guard = crate::acp::quick_chat::set_quick_chat_root_for_test(&quick_root);
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    persistence
        .register_quick_session(
            crate::acp::SessionRegistration {
                session_id: "sess-quick".to_string(),
                stable_agent_namespace: Some("config:test".to_string()),
                runtime_agent_id: Some("agent-1".to_string()),
                project_id: None,
                cwd: quick_dir,
                ..Default::default()
            },
            "chat-1".to_string(),
        )
        .await
        .unwrap();

    let reply = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-quick",
        &fixture.p2,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(reply.ok, "quick sessions keep reopening: {:?}", reply.err);
}

#[tokio::test]
async fn reopen_refuses_a_cwd_owned_by_a_nested_registered_project() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-nested", &fixture.p1, Some("p-1"), None).await;

    let resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-nested",
        &fixture.p1_nested,
    )
    .await;
    let load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-nested",
        &fixture.p1_nested,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        !resume.ok,
        "a cwd in a nested registered project must not resume under its parent project"
    );
    let error = resume.err.expect("error envelope");
    assert!(
        error.message.contains("does not belong"),
        "{}",
        error.message
    );
    assert!(
        !load.ok,
        "a cwd in a nested registered project must not load under its parent project"
    );
    assert!(
        load.err.expect("error envelope").message.contains("does not belong"),
        "the load refusal must come from cwd validation"
    );
}

#[tokio::test]
async fn reopen_never_falls_back_to_the_project_root_when_the_recorded_worktree_is_gone() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-gone-worktree",
        &fixture.outside_worktree,
        Some("p-1"),
        Some(&fixture.outside_worktree),
    )
    .await;
    std::fs::remove_dir_all(&fixture.outside_worktree).unwrap();

    let root = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-gone-worktree",
        &fixture.p1,
    )
    .await;
    let managed = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-gone-worktree",
        &fixture.p1_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        !root.ok,
        "a missing recorded worktree must not silently fall back to the project root"
    );
    assert!(
        root.err
            .expect("error envelope")
            .message
            .to_lowercase()
            .contains("worktree"),
        "the refusal must explain the missing worktree"
    );
    assert!(
        !managed.ok,
        "a missing recorded worktree must not silently switch to another checkout"
    );
}

#[tokio::test]
async fn reopen_never_switches_a_recorded_worktree_session_to_root_or_another_checkout() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-recorded-wt",
        &fixture.outside_worktree,
        Some("p-1"),
        Some(&fixture.outside_worktree),
    )
    .await;

    let root = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-recorded-wt",
        &fixture.p1,
    )
    .await;
    let other = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-recorded-wt",
        &fixture.p1_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(!root.ok, "a recorded-worktree session must not switch to the project root");
    assert!(!other.ok, "a recorded-worktree session must not switch to another checkout");
}

#[tokio::test]
async fn reopen_refuses_a_missing_persistence_record_instead_of_treating_it_as_ephemeral() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );

    let resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-missing",
        &fixture.p1,
    )
    .await;
    let load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-missing",
        &fixture.p1,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        !resume.ok,
        "a missing persisted record must not be accepted as an ephemeral session"
    );
    let error = resume.err.expect("error envelope");
    assert!(
        error.message.to_lowercase().contains("relocat"),
        "{}",
        error.message
    );
    assert!(
        !load.ok,
        "load must refuse a missing persisted record too"
    );
    assert!(
        load.err
            .expect("error envelope")
            .message
            .to_lowercase()
            .contains("relocat"),
        "load must point at relocating the folder"
    );
}

#[tokio::test]
async fn reopen_refuses_a_live_non_ephemeral_session_without_persistence() {
    let fixture = reopen_fixture();
    let relay = Arc::new(WsRelaySink::new());
    let acp = Arc::new(crate::acp::AcpManager::new(vec![]));
    acp.install_test_agent_with_resume(
        crate::acp::AgentId("agent-1".to_string()),
        ["sess-live".to_string()].into_iter().collect(),
    );
    let (tx, _rx) = super::tests::test_outbound();
    let subs = Arc::new(Subscriptions::default());
    let env = super::tests::test_env(&acp, &relay, &fixture.registry, &tx, &subs);
    let frame = json!({
        "id": "r1",
        "type": "resume_session",
        "payload": {
            "agentId": "agent-1",
            "sessionId": "sess-live",
            "cwd": fixture.p1.to_string_lossy().to_string(),
        }
    })
    .to_string();
    let reply = super::tests::route(&frame, &env).await;

    assert!(
        !reply.ok,
        "without persistence only a proven ephemeral session may skip record validation"
    );
    let error = reply.err.expect("error envelope");
    assert!(
        error.message.to_lowercase().contains("relocat"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn reopen_allows_a_proven_ephemeral_session_only_at_its_live_root() {
    let fixture = reopen_fixture();
    let relay = Arc::new(WsRelaySink::new());
    let acp = Arc::new(crate::acp::AcpManager::new(vec![]));
    acp.install_test_agent_with_ephemeral_resume(
        crate::acp::AgentId("agent-1".to_string()),
        ["sess-eph".to_string()].into_iter().collect(),
        vec![("sess-eph".to_string(), fixture.p1.clone())],
    );
    let (tx, _rx) = super::tests::test_outbound();
    let subs = Arc::new(Subscriptions::default());
    let env = super::tests::test_env(&acp, &relay, &fixture.registry, &tx, &subs);

    let request = |request_type: &str, cwd: &std::path::Path| {
        json!({
            "id": "r1",
            "type": request_type,
            "payload": {
                "agentId": "agent-1",
                "sessionId": "sess-eph",
                "cwd": cwd.to_string_lossy().to_string(),
            }
        })
        .to_string()
    };

    let wrong = super::tests::route(&request("resume_session", &fixture.p2), &env).await;
    let load_wrong = super::tests::route(&request("load_session", &fixture.p2), &env).await;
    let own = super::tests::route(&request("resume_session", &fixture.p1), &env).await;

    assert!(
        !wrong.ok,
        "a proven ephemeral session must not resume at a mismatched live root"
    );
    assert!(
        wrong
            .err
            .expect("error envelope")
            .message
            .contains("live working directory"),
        "the refusal must come from live-root validation"
    );
    assert!(
        !load_wrong.ok,
        "load must also validate the ephemeral session's live root"
    );
    assert!(
        own.ok,
        "a proven ephemeral session resumes at its live root: {:?}",
        own.err
    );
}

#[tokio::test]
async fn reopen_refuses_a_corrupt_record_with_an_empty_persisted_cwd() {
    let fixture = reopen_fixture();
    let persistence = std::sync::Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-empty", &fixture.p1, Some("p-1"), None).await;
    let mut corrupt = persistence.metadata("sess-empty").unwrap();
    corrupt.cwd.clear();

    let project = super::lifecycle::resolve_persisted_cwd(
        &fixture.registry,
        &corrupt,
        &fixture.p2.to_string_lossy(),
    )
    .await;
    corrupt.project_id = Some(crate::acp::session_persistence::UNASSIGNED_PROJECT_ID.to_string());
    let unassigned = super::lifecycle::resolve_persisted_cwd(
        &fixture.registry,
        &corrupt,
        &fixture.p1.to_string_lossy(),
    )
    .await;
    persistence.shutdown().await.unwrap();

    for (label, result) in [("project", project), ("unassigned", unassigned)] {
        let error = result.expect_err(label);
        assert!(
            error.to_lowercase().contains("relocat"),
            "{label}: {error}"
        );
    }
}

#[tokio::test]
async fn reopen_refuses_switching_from_worktree_a_to_sibling_worktree_b() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-wt-legacy",
        &fixture.p1_worktree,
        Some("p-1"),
        None,
    )
    .await;

    let own_resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-wt-legacy",
        &fixture.p1_worktree,
    )
    .await;
    let own_load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-wt-legacy",
        &fixture.p1_worktree,
    )
    .await;
    let sibling_resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-wt-legacy",
        &fixture.p1_worktree_other,
    )
    .await;
    let sibling_load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-wt-legacy",
        &fixture.p1_worktree_other,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert!(
        own_resume.ok,
        "the legacy worktree session keeps resuming in its own worktree: {:?}",
        own_resume.err
    );
    assert!(
        own_load.ok,
        "the legacy worktree session keeps loading in its own worktree: {:?}",
        own_load.err
    );
    assert!(
        !sibling_resume.ok,
        "a legacy session persisted in worktree A must not resume in sibling worktree B"
    );
    assert!(
        sibling_resume
            .err
            .expect("error envelope")
            .message
            .to_lowercase()
            .contains("worktree"),
        "the sibling refusal must explain the worktree mismatch"
    );
    assert!(
        !sibling_load.ok,
        "load must not switch a worktree A session to sibling worktree B"
    );
    assert!(
        sibling_load
            .err
            .expect("error envelope")
            .message
            .to_lowercase()
            .contains("worktree"),
        "the load sibling refusal must come from worktree validation"
    );
}

#[tokio::test]
async fn reopen_refuses_the_worktrees_container_and_non_worktree_directories() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(&persistence, "sess-root", &fixture.p1, Some("p-1"), None).await;
    register_reopen_session(
        &persistence,
        "sess-plain",
        &fixture.plain_worktree_dir,
        Some("p-1"),
        None,
    )
    .await;

    let container_resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-root",
        &fixture.worktrees_container,
    )
    .await;
    let container_load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-root",
        &fixture.worktrees_container,
    )
    .await;
    let plain_resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-root",
        &fixture.plain_worktree_dir,
    )
    .await;
    let plain_load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-root",
        &fixture.plain_worktree_dir,
    )
    .await;
    let persisted_plain_resume = route_reopen(
        &fixture,
        &persistence,
        "resume_session",
        "sess-plain",
        &fixture.plain_worktree_dir,
    )
    .await;
    let persisted_plain_load = route_reopen(
        &fixture,
        &persistence,
        "load_session",
        "sess-plain",
        &fixture.plain_worktree_dir,
    )
    .await;
    persistence.shutdown().await.unwrap();

    for (label, reply) in [
        ("container resume", container_resume),
        ("container load", container_load),
        ("plain dir resume", plain_resume),
        ("plain dir load", plain_load),
        ("persisted plain dir resume", persisted_plain_resume),
        ("persisted plain dir load", persisted_plain_load),
    ] {
        assert!(!reply.ok, "{label} must be refused");
        let error = reply.err.expect("error envelope");
        assert!(
            error.message.to_lowercase().contains("worktree"),
            "{label}: {}",
            error.message
        );
    }
}

#[tokio::test]
async fn reopen_refuses_recorded_worktree_moved_without_prune_when_old_path_is_a_plain_directory() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-recorded-moved-plain",
        &fixture.outside_worktree,
        Some("p-1"),
        Some(&fixture.outside_worktree),
    )
    .await;
    let relocated = fixture._root.path().join("relocated-external-worktree");
    relocate_worktree_without_prune(&fixture.outside_worktree, &relocated);
    replace_with_plain_directory(&fixture.outside_worktree);

    let (resume, resume_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "resume_session",
        "sess-recorded-moved-plain",
        &fixture.outside_worktree,
    )
    .await;
    let (load, load_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "load_session",
        "sess-recorded-moved-plain",
        &fixture.outside_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert_reopen_refused_without_starting_agent(
        "recorded worktree moved, old path plain resume",
        resume,
        resume_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "recorded worktree moved, old path plain load",
        load,
        load_sent,
    );
}

#[tokio::test]
async fn reopen_refuses_recorded_worktree_moved_without_prune_when_old_path_is_another_repository() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-recorded-moved-foreign",
        &fixture.outside_worktree,
        Some("p-1"),
        Some(&fixture.outside_worktree),
    )
    .await;
    let relocated = fixture._root.path().join("relocated-external-foreign");
    relocate_worktree_without_prune(&fixture.outside_worktree, &relocated);
    replace_with_foreign_repository(&fixture.outside_worktree);

    let (resume, resume_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "resume_session",
        "sess-recorded-moved-foreign",
        &fixture.outside_worktree,
    )
    .await;
    let (load, load_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "load_session",
        "sess-recorded-moved-foreign",
        &fixture.outside_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert_reopen_refused_without_starting_agent(
        "recorded worktree moved, old path foreign repo resume",
        resume,
        resume_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "recorded worktree moved, old path foreign repo load",
        load,
        load_sent,
    );
}

#[tokio::test]
async fn reopen_refuses_managed_worktree_moved_without_prune_when_old_path_is_a_plain_directory() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-managed-moved-plain",
        &fixture.p1_worktree,
        Some("p-1"),
        None,
    )
    .await;
    register_reopen_session(&persistence, "sess-root-moved-plain", &fixture.p1, Some("p-1"), None)
        .await;
    let relocated = fixture._root.path().join("relocated-managed-plain");
    relocate_worktree_without_prune(&fixture.p1_worktree, &relocated);
    replace_with_plain_directory(&fixture.p1_worktree);

    let (persisted_resume, persisted_resume_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "resume_session",
        "sess-managed-moved-plain",
        &fixture.p1_worktree,
    )
    .await;
    let (persisted_load, persisted_load_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "load_session",
        "sess-managed-moved-plain",
        &fixture.p1_worktree,
    )
    .await;
    let (switch_resume, switch_resume_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "resume_session",
        "sess-root-moved-plain",
        &fixture.p1_worktree,
    )
    .await;
    let (switch_load, switch_load_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "load_session",
        "sess-root-moved-plain",
        &fixture.p1_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, persisted plain resume",
        persisted_resume,
        persisted_resume_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, persisted plain load",
        persisted_load,
        persisted_load_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, root switch to plain resume",
        switch_resume,
        switch_resume_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, root switch to plain load",
        switch_load,
        switch_load_sent,
    );
}

#[tokio::test]
async fn reopen_refuses_managed_worktree_moved_without_prune_when_old_path_is_another_repository() {
    let fixture = reopen_fixture();
    let persistence = Arc::new(
        crate::acp::SessionPersistence::open(fixture._root.path().join("sessions"))
            .await
            .unwrap(),
    );
    register_reopen_session(
        &persistence,
        "sess-managed-moved-foreign",
        &fixture.p1_worktree,
        Some("p-1"),
        None,
    )
    .await;
    register_reopen_session(
        &persistence,
        "sess-root-moved-foreign",
        &fixture.p1,
        Some("p-1"),
        None,
    )
    .await;
    let relocated = fixture._root.path().join("relocated-managed-foreign");
    relocate_worktree_without_prune(&fixture.p1_worktree, &relocated);
    replace_with_foreign_repository(&fixture.p1_worktree);

    let (persisted_resume, persisted_resume_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "resume_session",
        "sess-managed-moved-foreign",
        &fixture.p1_worktree,
    )
    .await;
    let (persisted_load, persisted_load_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "load_session",
        "sess-managed-moved-foreign",
        &fixture.p1_worktree,
    )
    .await;
    let (switch_resume, switch_resume_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "resume_session",
        "sess-root-moved-foreign",
        &fixture.p1_worktree,
    )
    .await;
    let (switch_load, switch_load_sent) = route_reopen_observing_agent(
        &fixture,
        &persistence,
        "load_session",
        "sess-root-moved-foreign",
        &fixture.p1_worktree,
    )
    .await;
    persistence.shutdown().await.unwrap();

    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, persisted foreign resume",
        persisted_resume,
        persisted_resume_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, persisted foreign load",
        persisted_load,
        persisted_load_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, root switch to foreign resume",
        switch_resume,
        switch_resume_sent,
    );
    assert_reopen_refused_without_starting_agent(
        "managed worktree moved, root switch to foreign load",
        switch_load,
        switch_load_sent,
    );
}
