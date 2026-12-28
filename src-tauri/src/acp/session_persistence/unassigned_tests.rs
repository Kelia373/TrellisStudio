use super::*;

fn temp_dir(label: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "termul-sessions-{label}-{}-{}",
        std::process::id(),
        Uuid::new_v4()
    ));
    fs::create_dir_all(&path).unwrap();
    path
}

fn registration(session_id: &str, project_id: Option<&str>, cwd: &Path) -> SessionRegistration {
    SessionRegistration {
        bot_slug: None,
        bot_home: None,
        bot_session_kind: None,
        ref_id: None,
        archived_at: None,
        session_id: session_id.to_string(),
        stable_agent_namespace: Some("config:test".to_string()),
        runtime_agent_id: Some("agent-1".to_string()),
        project_id: project_id.map(str::to_string),
        cwd: cwd.to_path_buf(),
        ..Default::default()
    }
}

/// Rewrites a persisted session's metadata without `projectId`, the shape a
/// record written before project attribution has.
fn strip_project_id(store: &Path, storage_key: &str) {
    let path = store.join(storage_key).join("metadata.json");
    let mut value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    value.as_object_mut().unwrap().remove("projectId");
    fs::write(&path, serde_json::to_vec_pretty(&value).unwrap()).unwrap();
}

#[tokio::test]
async fn new_sessions_are_stamped_with_the_given_project_or_the_unassigned_sentinel() {
    let root = temp_dir("stamp");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let persistence = SessionPersistence::open(root.join("store")).await.unwrap();

    let owned = persistence
        .register_session(registration("s-owned", Some("project-1"), &cwd))
        .await
        .unwrap();
    let orphan = persistence
        .register_session(registration("s-orphan", None, &cwd))
        .await
        .unwrap();
    let blank = persistence
        .register_session(registration("s-blank", Some("  "), &cwd))
        .await
        .unwrap();

    assert_eq!(owned.project_id.as_deref(), Some("project-1"));
    assert_eq!(orphan.project_id.as_deref(), Some(UNASSIGNED_PROJECT_ID));
    assert_eq!(blank.project_id.as_deref(), Some(UNASSIGNED_PROJECT_ID));
    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn re_registering_a_discovered_session_never_rebinds_its_project() {
    let root = temp_dir("discovered-immutable");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let persistence = SessionPersistence::open(root.join("store")).await.unwrap();

    let first = persistence
        .register_discovered_session(registration("d-1", Some("project-1"), &cwd), None, Some(1))
        .await
        .unwrap();
    let second = persistence
        .register_discovered_session(registration("d-1", Some("project-2"), &cwd), None, Some(2))
        .await
        .unwrap();
    let third = persistence
        .register_discovered_session(registration("d-1", None, &cwd), None, Some(3))
        .await
        .unwrap();

    assert_eq!(first.project_id.as_deref(), Some("project-1"));
    assert_eq!(second.project_id.as_deref(), Some("project-1"));
    assert_eq!(third.project_id.as_deref(), Some("project-1"));
    assert_eq!(
        persistence.metadata("d-1").unwrap().project_id.as_deref(),
        Some("project-1")
    );
    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn legacy_sessions_without_a_project_are_stamped_unassigned_exactly_once() {
    let root = temp_dir("migration");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let store = root.join("store");
    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    let legacy = persistence
        .register_session(registration("s-legacy", Some("project-1"), &cwd))
        .await
        .unwrap();
    let owned = persistence
        .register_session(registration("s-owned", Some("project-2"), &cwd))
        .await
        .unwrap();
    persistence.shutdown().await.unwrap();
    drop(persistence);

    // A store from before project attribution: no project on the record and
    // no migration marker.
    strip_project_id(&store, &legacy.storage_key);
    let _ = fs::remove_file(store.join(UNASSIGNED_MIGRATION_MARKER));

    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    assert_eq!(
        persistence
            .metadata("s-legacy")
            .unwrap()
            .project_id
            .as_deref(),
        Some(UNASSIGNED_PROJECT_ID)
    );
    assert_eq!(
        persistence
            .metadata("s-owned")
            .unwrap()
            .project_id
            .as_deref(),
        owned.project_id.as_deref(),
        "an attributed session keeps its project"
    );
    let index = persistence
        .list_sessions()
        .into_iter()
        .find(|entry| entry.session_id == "s-legacy")
        .unwrap();
    assert_eq!(index.project_id.as_deref(), Some(UNASSIGNED_PROJECT_ID));
    assert!(store.join(UNASSIGNED_MIGRATION_MARKER).is_file());
    persistence.shutdown().await.unwrap();
    drop(persistence);

    // The marker makes the migration one-shot: a record that loses its
    // project after the migration ran is not re-stamped.
    strip_project_id(&store, &legacy.storage_key);
    let persistence = SessionPersistence::open(store).await.unwrap();
    assert_eq!(persistence.metadata("s-legacy").unwrap().project_id, None);
    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[test]
fn the_sentinel_literal_matches_the_renderer_constant() {
    let renderer = include_str!("../../../../src/shared/types/web-projects.types.ts");
    assert!(
        renderer.contains(&format!(
            "export const UNASSIGNED_PROJECT_ID = '{UNASSIGNED_PROJECT_ID}'"
        )),
        "src/shared/types/web-projects.types.ts must declare the same sentinel"
    );
}

#[tokio::test]
async fn new_discovered_and_imported_records_are_stamped_like_created_ones() {
    let root = temp_dir("stamp-kinds");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let persistence = SessionPersistence::open(root.join("store")).await.unwrap();

    let discovered_bare = persistence
        .register_discovered_session(registration("d-bare", None, &cwd), None, Some(1))
        .await
        .unwrap();
    let discovered_owned = persistence
        .register_discovered_session(registration("d-owned", Some("p-1"), &cwd), None, Some(1))
        .await
        .unwrap();
    let imported_bare = persistence
        .register_imported_session(registration("i-bare", None, &cwd), 10, None)
        .await
        .unwrap();
    let imported_blank = persistence
        .register_imported_session(registration("i-blank", Some("  "), &cwd), 10, None)
        .await
        .unwrap();
    let imported_owned = persistence
        .register_imported_session(registration("i-owned", Some("p-2"), &cwd), 10, None)
        .await
        .unwrap();

    assert_eq!(
        discovered_bare.project_id.as_deref(),
        Some(UNASSIGNED_PROJECT_ID)
    );
    assert_eq!(discovered_owned.project_id.as_deref(), Some("p-1"));
    assert_eq!(
        imported_bare.project_id.as_deref(),
        Some(UNASSIGNED_PROJECT_ID)
    );
    assert_eq!(
        imported_blank.project_id.as_deref(),
        Some(UNASSIGNED_PROJECT_ID)
    );
    assert_eq!(imported_owned.project_id.as_deref(), Some("p-2"));
    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_skipped_session_keeps_the_migration_open_until_every_session_is_visited() {
    let root = temp_dir("migration-skipped");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let store = root.join("store");
    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    let legacy = persistence
        .register_session(registration("s-legacy", Some("project-1"), &cwd))
        .await
        .unwrap();
    persistence.shutdown().await.unwrap();
    drop(persistence);
    strip_project_id(&store, &legacy.storage_key);
    let _ = fs::remove_file(store.join(UNASSIGNED_MIGRATION_MARKER));

    // A second store directory whose metadata cannot be decoded: its session
    // is skipped by the recover loop.
    let broken = store.join(Uuid::new_v4().to_string());
    fs::create_dir_all(&broken).unwrap();
    fs::write(broken.join("metadata.json"), b"not json").unwrap();

    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    assert_eq!(
        persistence
            .metadata("s-legacy")
            .unwrap()
            .project_id
            .as_deref(),
        Some(UNASSIGNED_PROJECT_ID),
        "the readable legacy session is still stamped"
    );
    assert!(
        !store.join(UNASSIGNED_MIGRATION_MARKER).exists(),
        "a skipped session must not close the migration"
    );
    persistence.shutdown().await.unwrap();
    drop(persistence);

    fs::remove_dir_all(&broken).unwrap();
    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    assert!(store.join(UNASSIGNED_MIGRATION_MARKER).is_file());
    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn a_bot_session_records_its_bot_and_which_chat_is_the_home_one() {
    let root = temp_dir("bot-stamp");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let persistence = SessionPersistence::open(root.join("store")).await.unwrap();

    let mut bot = registration("s-bot", None, &cwd);
    bot.bot_slug = Some("dev".to_string());
    bot.bot_home = Some(true);
    bot.bot_session_kind = Some(BotSessionKind::Automation);
    bot.ref_id = Some("run-7".to_string());
    bot.archived_at = Some(42);
    let entry = persistence.register_session(bot).await.unwrap();
    let plain = persistence
        .register_session(registration("s-plain", None, &cwd))
        .await
        .unwrap();

    assert_eq!(entry.bot_slug.as_deref(), Some("dev"));
    assert_eq!(entry.bot_home, Some(true));
    assert_eq!(entry.bot_session_kind, Some(BotSessionKind::Automation));
    assert_eq!(entry.ref_id.as_deref(), Some("run-7"));
    assert_eq!(entry.archived_at, Some(42));
    assert_eq!(plain.bot_slug, None);
    assert_eq!(plain.bot_home, None);
    assert_eq!(plain.bot_session_kind, None);
    assert_eq!(plain.ref_id, None);
    assert_eq!(plain.archived_at, None);

    // The index the Rail reads carries the same layering fields.
    let listed = persistence.list_sessions();
    let recorded = listed
        .iter()
        .find(|item| item.session_id == "s-bot")
        .expect("the bot session is indexed");
    assert_eq!(recorded.bot_slug.as_deref(), Some("dev"));
    assert_eq!(recorded.bot_home, Some(true));
    assert_eq!(recorded.bot_session_kind, Some(BotSessionKind::Automation));
    assert_eq!(recorded.ref_id.as_deref(), Some("run-7"));
    assert_eq!(recorded.archived_at, Some(42));

    let metadata = persistence.metadata("s-bot").unwrap();
    assert_eq!(metadata.bot_session_kind, Some(BotSessionKind::Automation));
    assert_eq!(metadata.ref_id.as_deref(), Some("run-7"));
    assert_eq!(metadata.archived_at, Some(42));

    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn registering_a_new_bot_home_chat_demotes_only_the_previous_home() {
    let root = temp_dir("bot-home-unique");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let store = root.join("store");
    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    let mut old_home = registration("s-old-home", None, &cwd);
    old_home.bot_slug = Some("dev".to_string());
    old_home.bot_home = Some(true);
    persistence.register_session(old_home).await.unwrap();
    let mut side = registration("s-side", None, &cwd);
    side.bot_slug = Some("dev".to_string());
    side.bot_home = Some(false);
    persistence.register_session(side).await.unwrap();
    let mut other_home = registration("s-other-home", None, &cwd);
    other_home.bot_slug = Some("writer".to_string());
    other_home.bot_home = Some(true);
    persistence.register_session(other_home).await.unwrap();

    let mut new_home = registration("s-new-home", None, &cwd);
    new_home.bot_slug = Some("dev".to_string());
    new_home.bot_home = Some(true);
    persistence.register_session(new_home).await.unwrap();

    let demoted = persistence.metadata("s-old-home").unwrap();
    assert_eq!(demoted.bot_home, None);
    assert_eq!(demoted.bot_slug.as_deref(), Some("dev"));
    assert_eq!(
        persistence.metadata("s-new-home").unwrap().bot_home,
        Some(true)
    );
    assert_eq!(
        persistence.metadata("s-side").unwrap().bot_home,
        Some(false)
    );
    assert_eq!(
        persistence.metadata("s-other-home").unwrap().bot_home,
        Some(true)
    );
    let listed = persistence.list_sessions();
    let indexed_old = listed
        .iter()
        .find(|entry| entry.session_id == "s-old-home")
        .expect("the demoted home stays in the index");
    assert_eq!(indexed_old.bot_home, None);
    assert_eq!(indexed_old.bot_slug.as_deref(), Some("dev"));

    persistence.shutdown().await.unwrap();
    drop(persistence);
    let reopened = SessionPersistence::open(store).await.unwrap();
    assert_eq!(reopened.metadata("s-old-home").unwrap().bot_home, None);
    assert_eq!(
        reopened.metadata("s-new-home").unwrap().bot_home,
        Some(true)
    );
    reopened.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn clearing_a_deleted_bots_slug_unbinds_only_its_sessions() {
    let root = temp_dir("bot-clear");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let store = root.join("store");
    let persistence = SessionPersistence::open(store.clone()).await.unwrap();
    let mut dev = registration("s-dev", None, &cwd);
    dev.bot_slug = Some("dev".to_string());
    dev.bot_home = Some(true);
    dev.bot_session_kind = Some(BotSessionKind::Automation);
    dev.ref_id = Some("run-dev".to_string());
    dev.archived_at = Some(10);
    persistence.register_session(dev).await.unwrap();
    let mut other = registration("s-other", None, &cwd);
    other.bot_slug = Some("writer".to_string());
    other.bot_home = Some(true);
    other.bot_session_kind = Some(BotSessionKind::Task);
    other.ref_id = Some("item-9".to_string());
    other.archived_at = Some(20);
    persistence.register_session(other).await.unwrap();
    persistence
        .register_session(registration("s-plain", None, &cwd))
        .await
        .unwrap();

    let changed = persistence.clear_bot_slug("dev").await.unwrap();
    assert_eq!(changed, vec!["s-dev".to_string()]);
    let cleared = persistence.metadata("s-dev").unwrap();
    assert_eq!(cleared.bot_slug, None);
    assert_eq!(cleared.bot_home, None);
    assert_eq!(cleared.bot_session_kind, None);
    assert_eq!(cleared.ref_id, None);
    assert_eq!(cleared.archived_at, None);
    let kept = persistence.metadata("s-other").unwrap();
    assert_eq!(kept.bot_slug.as_deref(), Some("writer"));
    assert_eq!(kept.bot_home, Some(true));
    assert_eq!(kept.bot_session_kind, Some(BotSessionKind::Task));
    assert_eq!(kept.ref_id.as_deref(), Some("item-9"));
    assert_eq!(kept.archived_at, Some(20));
    // A second clear is a quiet no-op.
    assert!(persistence.clear_bot_slug("dev").await.unwrap().is_empty());

    persistence.shutdown().await.unwrap();
    drop(persistence);
    let reopened = SessionPersistence::open(store).await.unwrap();
    assert_eq!(reopened.metadata("s-dev").unwrap().bot_slug, None);
    assert_eq!(reopened.metadata("s-dev").unwrap().bot_session_kind, None);
    assert_eq!(reopened.metadata("s-dev").unwrap().ref_id, None);
    assert_eq!(reopened.metadata("s-dev").unwrap().archived_at, None);
    assert_eq!(
        reopened.metadata("s-other").unwrap().bot_slug.as_deref(),
        Some("writer")
    );
    reopened.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}

#[tokio::test]
async fn archiving_an_item_marks_only_its_task_sessions_read_only() {
    let root = temp_dir("task-archive");
    let cwd = root.join("cwd");
    fs::create_dir_all(&cwd).unwrap();
    let persistence = SessionPersistence::open(root.join("store")).await.unwrap();
    let mut task = registration("s-task", None, &cwd);
    task.bot_slug = Some("dev".to_string());
    task.bot_session_kind = Some(BotSessionKind::Task);
    task.ref_id = Some("item:item-7".to_string());
    persistence.register_session(task).await.unwrap();
    let mut other = registration("s-other", None, &cwd);
    other.bot_slug = Some("dev".to_string());
    other.bot_session_kind = Some(BotSessionKind::Task);
    other.ref_id = Some("item:item-8".to_string());
    persistence.register_session(other).await.unwrap();

    let mut main_chat = registration("s-main", None, &cwd);
    main_chat.bot_slug = Some("dev".to_string());
    main_chat.bot_home = Some(true);
    main_chat.bot_session_kind = Some(BotSessionKind::Task);
    main_chat.ref_id = Some("item:item-7".to_string());
    persistence.register_session(main_chat).await.unwrap();

    let mut ordinary = registration("s-ordinary", None, &cwd);
    ordinary.bot_slug = Some("dev".to_string());
    ordinary.bot_session_kind = Some(BotSessionKind::Chat);
    ordinary.ref_id = Some("item:item-7".to_string());
    persistence.register_session(ordinary).await.unwrap();

    let mut foreign = registration("s-foreign", None, &cwd);
    foreign.bot_slug = Some("reviewer".to_string());
    foreign.bot_session_kind = Some(BotSessionKind::Task);
    foreign.ref_id = Some("item:item-7".to_string());
    persistence.register_session(foreign).await.unwrap();

    let archived = persistence
        .archive_task_sessions("dev", "item-7", 9_000)
        .await
        .unwrap();
    assert_eq!(archived, vec!["s-task".to_string()]);
    let metadata = persistence.metadata("s-task").unwrap();
    assert_eq!(metadata.archived_at, Some(9_000));
    assert_eq!(
        persistence.metadata("s-other").unwrap().archived_at,
        None
    );
    assert_eq!(
        persistence.metadata("s-main").unwrap().archived_at,
        None,
        "a bot's main chat is never archived by closing an item"
    );
    assert_eq!(
        persistence.metadata("s-ordinary").unwrap().archived_at,
        None,
        "an ordinary chat is never archived by closing an item"
    );
    assert_eq!(
        persistence.metadata("s-foreign").unwrap().archived_at,
        None,
        "another bot's task session with the same item ref is untouched"
    );
    let listed = persistence.list_sessions();
    let recorded = listed
        .iter()
        .find(|entry| entry.session_id == "s-task")
        .expect("task entry is indexed");
    assert_eq!(recorded.archived_at, Some(9_000));
    assert!(persistence
        .archive_task_sessions("dev", "item-7", 9_001)
        .await
        .unwrap()
        .is_empty());
    persistence.shutdown().await.unwrap();
    let _ = fs::remove_dir_all(root);
}
