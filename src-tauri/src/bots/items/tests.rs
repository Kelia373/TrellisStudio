use std::fs;

use super::*;
use crate::bots::{Bots, SaveBotRequest};

fn bot_fixture() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let bots = Bots::new(&root);
    bots.save(SaveBotRequest {
        slug: None,
        name: "Arch".to_string(),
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
        default_working_dir: None,
        enabled: true,
    })
    .unwrap();
    (dir, root)
}

fn request(title: &str) -> CreateItemRequest {
    CreateItemRequest {
        title: title.to_string(),
        done_means: "A passing build".to_string(),
        description: "Track release readiness".to_string(),
        status: None,
        waiting_note: None,
        pending_ask: None,
        links: Vec::new(),
        group_id: None,
        worktree_path: None,
        worktree_branch: None,
    }
}

#[test]
fn schema_upgrades_cleanly_and_reopens() {
    let (_dir, root) = bot_fixture();
    let path = root.join(DB_FILE_NAME);
    {
        let store = BotItems::open(&root).unwrap();
        store
            .create(
                "arch",
                request("Ship release notes"),
                ItemAuthorKind::Owner,
                1_000,
            )
            .unwrap();
    }
    let reopened = BotItems::open(&root).unwrap();
    let version: i64 = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
    assert_eq!(reopened.list("arch", None).unwrap().len(), 1);
    let db = rusqlite::Connection::open(&path).unwrap();
    let mut stmt = db.prepare("PRAGMA table_info(bot_item)").unwrap();
    let columns: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    for reserved in ["group_id", "parent_item_id", "locked_bot_slug"] {
        assert!(columns.iter().any(|column| column == reserved), "missing {reserved}");
    }
    let mut mail_columns = db.prepare("PRAGMA table_info(bot_mail)").unwrap();
    let mail_names: Vec<String> = mail_columns
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    for column in [
        "id",
        "thread_id",
        "item_id",
        "from_bot_slug",
        "to_bot_slug",
        "msg_type",
        "subject",
        "body",
        "reply_to_id",
        "hop_count",
        "status",
        "session_id",
        "created_at",
        "updated_at",
    ] {
        assert!(mail_names.iter().any(|name| name == column), "missing bot_mail.{column}");
    }
    let queue_exists: String = db
        .query_row(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='bot_dispatch_queue'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(queue_exists, "bot_dispatch_queue");
    for reserved in ["worktree_path", "worktree_branch"] {
        assert!(columns.iter().any(|column| column == reserved), "missing {reserved}");
    }
    let mut queue_columns = db.prepare("PRAGMA table_info(bot_dispatch_queue)").unwrap();
    let queue_names: Vec<String> = queue_columns
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert!(queue_names.iter().any(|name| name == "kind"));
    for table in ["bot_group", "bot_group_member", "bot_group_message"] {
        let found: String = db
            .query_row(
                "SELECT name FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(found, table);
    }
}

#[test]
fn create_list_comment_and_state_machine() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let item = store
        .create(
            "arch",
            request("Ship release notes"),
            ItemAuthorKind::Owner,
            1_000,
        )
        .unwrap();
    assert_eq!(item.status, ItemStatus::Planned);
    store
        .comment(
            "arch",
            &item.id,
            "Waiting on QA",
            ItemAuthorKind::Owner,
            1_100,
        )
        .unwrap();
    let started = store
        .set_status(
            "arch",
            &item.id,
            SetStatusRequest {
                status: ItemStatus::InProgress,
                waiting_note: None,
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
            },
            ItemAuthorKind::Bot,
            1_200,
        )
        .unwrap();
    assert_eq!(started.item.status, ItemStatus::InProgress);
    assert!(started
        .events
        .iter()
        .any(|event| event.kind == ItemEventKind::Comment && event.body == "Waiting on QA"));

    let cancelled = store
        .cancel("arch", &item.id, ItemAuthorKind::Owner, 1_300, Some("no longer needed"))
        .unwrap();
    assert_eq!(cancelled.item.status, ItemStatus::Cancelled);
    assert_eq!(cancelled.item.closed_at, Some(1_300));
    let closed = store.set_status(
        "arch",
        &item.id,
        SetStatusRequest {
            status: ItemStatus::Planned,
            waiting_note: None,
            pending_ask: None,
            group_id: None,
            worktree_path: None,
            worktree_branch: None,
        },
        ItemAuthorKind::Owner,
        1_400,
    );
    assert!(matches!(closed, Err(ItemError::Closed(_))));
}

#[test]
fn needs_you_ask_answer_transitions_back_to_in_progress() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let ask = ItemAsk {
        question: "Ship now?".to_string(),
        options: vec!["Allow".to_string(), "Deny".to_string()],
        recommended: Some(0),
    };
    let item = store
        .create(
            "arch",
            CreateItemRequest {
                pending_ask: Some(ask.clone()),
                ..request("Approve release")
            },
            ItemAuthorKind::Bot,
            1_000,
        )
        .unwrap();
    assert_eq!(item.status, ItemStatus::NeedsYou);
    let answered = store
        .answer(
            "arch",
            &item.id,
            AnswerRequest {
                answer: String::new(),
                option_index: Some(0),
            },
            ItemAuthorKind::Owner,
            2_000,
        )
        .unwrap();
    assert_eq!(answered.item.status, ItemStatus::InProgress);
    assert!(answered.item.pending_ask.is_none());
    assert!(answered
        .events
        .iter()
        .any(|event| event.kind == ItemEventKind::Answer && event.body == "Allow"));
}

#[test]
fn done_archives_a_dated_journal_line_without_touching_memory() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let memory_before = fs::read_to_string(root.join("bots").join("arch").join("MEMORY.md")).unwrap();
    let item = store
        .create(
            "arch",
            request("Ship release notes"),
            ItemAuthorKind::Owner,
            1_775_000_000_000,
        )
        .unwrap();
    let done = store
        .done("arch", &item.id, ItemAuthorKind::Owner, 1_775_000_000_000)
        .unwrap();
    assert_eq!(done.item.status, ItemStatus::Done);
    let expected = chrono::DateTime::from_timestamp_millis(1_775_000_000_000).unwrap();
    let expected_month = expected.format("%Y-%m").to_string();
    let expected_date = expected.format("%Y-%m-%d").to_string();
    let journal = root
        .join("bots")
        .join("arch")
        .join("memory")
        .join("journal")
        .join(format!("{expected_month}.md"));
    let text = fs::read_to_string(&journal).unwrap();
    assert!(text.contains(&expected_date));
    assert!(text.contains("Ship release notes"));
    assert_eq!(
        fs::read_to_string(root.join("bots").join("arch").join("MEMORY.md")).unwrap(),
        memory_before
    );
}
