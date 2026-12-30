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
        template_id: None,
        default_working_dir: None,
        enabled: true,
    })
    .unwrap();
    (dir, root)
}

fn request(title: &str) -> CreateItemRequest {
    CreateItemRequest {
        parent_item_id: None,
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
        session_id: None,
        session_title: None,
        snoozed_until: None,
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
    assert_eq!(version, 11);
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
        "request_id",
        "request_fingerprint",
        "submission_queued",
        "submission_escalated_item_id",
        "origin_session_id",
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
    for reserved in [
        "worktree_path",
        "worktree_branch",
        "snoozed_until",
    ] {
        assert!(columns.iter().any(|column| column == reserved), "missing {reserved}");
    }
    let mut queue_columns = db.prepare("PRAGMA table_info(bot_dispatch_queue)").unwrap();
    let queue_names: Vec<String> = queue_columns
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert!(queue_names.iter().any(|name| name == "kind"));
    for table in [
        "bot_group",
        "bot_group_member",
        "bot_group_message",
        "bot_group_retry",
    ] {
        let found: String = db
            .query_row(
                "SELECT name FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(found, table);
    }
    let mut retry_columns = db.prepare("PRAGMA table_info(bot_group_retry)").unwrap();
    let retry_names: Vec<String> = retry_columns
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    for column in [
        "group_id",
        "source_message_id",
        "target_bot_slug",
        "session_id",
        "session_created",
        "reason",
        "created_at",
        "updated_at",
    ] {
        assert!(
            retry_names.iter().any(|name| name == column),
            "missing bot_group_retry.{column}"
        );
    }
}

fn create_v3_history_database(path: &std::path::Path) {
    let db = rusqlite::Connection::open(path).unwrap();
    for sql in super::store::MIGRATIONS.iter().take(3) {
        db.execute_batch(sql).unwrap();
    }
    db.pragma_update(None, "user_version", 3usize).unwrap();
    db.execute_batch(
        r#"
        INSERT INTO bot_item (id, bot_slug, title, done_means, description, status,
            created_at, updated_at) VALUES ('i1', 'arch', 'Historical item', '', '', 'planned', 100, 100);
        INSERT INTO bot_group (id, slug, name, description, project_ids_json, created_at, updated_at)
            VALUES ('g1', 'crew', 'Crew', 'historical', '["p1"]', 100, 100);
        INSERT INTO bot_group_message (id, group_id, sender_kind, sender_slug, body,
            mentions_json, item_id, created_at)
            VALUES ('m1', 'g1', 'owner', NULL, 'historical @writer', '["writer"]', 'i1', 110);
        INSERT INTO bot_group_member (group_id, bot_slug, joined_at, last_seen_message_id)
            VALUES ('g1', 'writer', 100, 'm1');
        INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status, kind,
            created_at, updated_at)
            VALUES ('q-group', 'm1', 'writer', 0, 'failed', 'group', 110, 120);
        INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status, kind,
            created_at, updated_at)
            VALUES ('q-mail', 'mail-1', 'arch', 0, 'queued', 'mail', 130, 130);
        "#,
    )
    .unwrap();
    drop(db);
}

fn assert_history_intact(db: &rusqlite::Connection) {
    let title: String = db
        .query_row("SELECT title FROM bot_item WHERE id = 'i1'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(title, "Historical item");
    let body: String = db
        .query_row("SELECT body FROM bot_group_message WHERE id = 'm1'", [], |row| row.get(0))
        .unwrap();
    assert_eq!(body, "historical @writer");
    let mentions: String = db
        .query_row(
            "SELECT mentions_json FROM bot_group_message WHERE id = 'm1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mentions, r#"["writer"]"#);
    let cursor: Option<String> = db
        .query_row(
            "SELECT last_seen_message_id FROM bot_group_member WHERE group_id = 'g1' AND bot_slug = 'writer'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(cursor.as_deref(), Some("m1"));
    let q_group: (String, String, String) = db
        .query_row(
            "SELECT status, kind, target_bot_slug FROM bot_dispatch_queue WHERE id = 'q-group'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        q_group,
        ("failed".to_string(), "group".to_string(), "writer".to_string())
    );
    let q_mail: (String, String) = db
        .query_row(
            "SELECT status, kind FROM bot_dispatch_queue WHERE id = 'q-mail'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(q_mail, ("queued".to_string(), "mail".to_string()));
}

#[test]
fn old_v3_database_backup_migrates_idempotently_and_restores() {
    let (_dir, root) = bot_fixture();
    let path = root.join(DB_FILE_NAME);
    let backup = root.join("bot_items.v3.backup.sqlite");
    create_v3_history_database(&path);
    fs::copy(&path, &backup).unwrap();

    {
        let db = rusqlite::Connection::open(&backup).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 3);
        assert_history_intact(&db);
        let retry_table: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bot_group_retry'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(retry_table, 0);
    }

    let migrated = open_shared_db(&root).unwrap();
    let version: i64 = migrated
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    assert_history_intact(&migrated);
    let retry_table: String = migrated
        .query_row(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='bot_group_retry'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retry_table, "bot_group_retry");
    drop(migrated);

    // Opening/migrating again is a no-op and leaves the historical rows alone.
    let again = open_shared_db(&root).unwrap();
    let version: i64 = again
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    assert_history_intact(&again);
    drop(again);
    let _ = fs::remove_file(root.join(format!("{DB_FILE_NAME}-wal")));
    let _ = fs::remove_file(root.join(format!("{DB_FILE_NAME}-shm")));
    fs::copy(&backup, &path).unwrap();

    // Restored backup is the untouched v3 database (rollback evidence).
    let restored = rusqlite::Connection::open(&path).unwrap();
    let version: i64 = restored
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
    assert_history_intact(&restored);
    let retry_table: i64 = restored
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='bot_group_retry'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retry_table, 0);
    drop(restored);

    // The restored v3 copy can be upgraded again without loss.
    let upgraded = open_shared_db(&root).unwrap();
    assert_eq!(
        upgraded
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        11
    );
    assert_history_intact(&upgraded);
}

fn create_v4_mail_history_database(path: &std::path::Path) {
    let db = rusqlite::Connection::open(path).unwrap();
    for sql in super::store::MIGRATIONS.iter().take(4) {
        db.execute_batch(sql).unwrap();
    }
    db.pragma_update(None, "user_version", 4usize).unwrap();
    db.execute_batch(
        r#"
        INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
            msg_type, subject, body, reply_to_id, hop_count, status, session_id,
            created_at, updated_at, worktree_path, diff_only)
        VALUES ('legacy-mail', 'legacy-thread', NULL, 'arch', 'writer',
            'handoff', 'legacy subject', 'legacy body', NULL, 1, 'delivered', NULL,
            100, 110, NULL, 0);
        "#,
    )
    .unwrap();
}

#[test]
fn v4_mail_history_upgrades_with_request_idempotency_and_old_rows_intact() {
    let (_dir, root) = bot_fixture();
    let path = root.join(DB_FILE_NAME);
    create_v4_mail_history_database(&path);
    let upgraded = open_shared_db(&root).unwrap();
    let version: i64 = upgraded
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    let legacy: (String, String, String, Option<String>) = upgraded
        .query_row(
            "SELECT subject, body, status, request_id FROM bot_mail WHERE id = 'legacy-mail'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(legacy.0, "legacy subject");
    assert_eq!(legacy.1, "legacy body");
    assert_eq!(legacy.2, "delivered");
    assert_eq!(legacy.3, None);

    // Old-style INSERTs (without request_id) still work and multiple NULL
    // request ids are allowed by the partial unique index.
    upgraded
        .execute_batch(
            r#"
            INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
                msg_type, subject, body, reply_to_id, hop_count, status, session_id,
                created_at, updated_at, worktree_path, diff_only)
            VALUES ('old-null-1', 't2', NULL, 'arch', 'writer',
                'handoff', 'one', 'body', NULL, 1, 'queued', NULL, 200, 200, NULL, 0);
            INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
                msg_type, subject, body, reply_to_id, hop_count, status, session_id,
                created_at, updated_at, worktree_path, diff_only)
            VALUES ('old-null-2', 't3', NULL, 'arch', 'writer',
                'handoff', 'two', 'body', NULL, 1, 'queued', NULL, 300, 300, NULL, 0);
            "#,
        )
        .unwrap();
    upgraded
        .execute(
            "INSERT INTO bot_mail (id, thread_id, from_bot_slug, to_bot_slug, msg_type,
                subject, body, hop_count, status, created_at, updated_at, request_id,
                request_fingerprint, submission_queued)
             VALUES ('new-req-1', 't4', 'arch', 'writer', 'handoff', 's', 'b', 1,
                'queued', 400, 400, 'req-1', 'fp', 1)",
            [],
        )
        .unwrap();
    let duplicate = upgraded.execute(
        "INSERT INTO bot_mail (id, thread_id, from_bot_slug, to_bot_slug, msg_type,
            subject, body, hop_count, status, created_at, updated_at, request_id,
            request_fingerprint, submission_queued)
         VALUES ('new-req-2', 't5', 'arch', 'writer', 'handoff', 's', 'b', 1,
            'queued', 500, 500, 'req-1', 'fp', 1)",
        [],
    );
    assert!(duplicate.is_err(), "same sender + request_id is unique");

    // A downgraded v4 reader ignores the extra columns and still reads/writes
    // the legacy and new rows through the old column list.
    let old_shape: (String, String) = upgraded
        .query_row(
            "SELECT id, status FROM bot_mail WHERE id = 'legacy-mail'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(old_shape, ("legacy-mail".to_string(), "delivered".to_string()));
    upgraded
        .execute(
            "UPDATE bot_mail SET status = 'replied', updated_at = 600 WHERE id = 'legacy-mail'",
            [],
        )
        .unwrap();
    let legacy_status: String = upgraded
        .query_row(
            "SELECT status FROM bot_mail WHERE id = 'legacy-mail'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(legacy_status, "replied");
}

fn table_columns(db: &rusqlite::Connection, table: &str) -> Vec<String> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})")).unwrap();
    let rows = stmt.query_map([], |row| row.get::<_, String>(1)).unwrap();
    rows.map(|row| row.unwrap()).collect()
}

const V4_BOT_MAIL_COLUMNS: &[&str] = &[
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
    "worktree_path",
    "diff_only",
];

fn assert_legacy_mail_item_and_queue_intact(db: &rusqlite::Connection) {
    let mail: (String, String, String) = db
        .query_row(
            "SELECT subject, body, status FROM bot_mail WHERE id = 'legacy-mail'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        mail,
        (
            "legacy subject".to_string(),
            "legacy body".to_string(),
            "delivered".to_string()
        )
    );
    let item: (String, String) = db
        .query_row(
            "SELECT title, status FROM bot_item WHERE id = 'legacy-item'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(item, ("Legacy task".to_string(), "in_progress".to_string()));
    let event: String = db
        .query_row(
            "SELECT body FROM bot_item_event WHERE id = 'legacy-event'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(event, "keep event");
    let queue: Vec<(String, String)> = {
        let mut stmt = db
            .prepare("SELECT id, status FROM bot_dispatch_queue ORDER BY id")
            .unwrap();
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap();
        rows.map(|row| row.unwrap()).collect()
    };
    assert_eq!(
        queue,
        vec![
            ("q-claimed".to_string(), "claimed".to_string()),
            ("q-queued".to_string(), "queued".to_string()),
        ]
    );
}

#[test]
fn v4_to_v5_index_conflict_rolls_back_then_retry_upgrades_once() {
    let (_dir, root) = bot_fixture();
    let path = root.join(DB_FILE_NAME);
    create_v4_mail_history_database(&path);
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            r#"
            INSERT INTO bot_item (id, bot_slug, title, done_means, description, status,
                created_at, updated_at)
            VALUES ('legacy-item', 'arch', 'Legacy task', '', 'keep me', 'in_progress', 100, 110);
            INSERT INTO bot_item_event (id, item_id, author_kind, kind, body, created_at)
            VALUES ('legacy-event', 'legacy-item', 'owner', 'comment', 'keep event', 115);
            INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status, kind,
                created_at, updated_at)
            VALUES
                ('q-queued', 'legacy-mail', 'arch', 0, 'queued', 'mail', 120, 120),
                ('q-claimed', 'legacy-mail', 'writer', 0, 'claimed', 'mail', 130, 140);
            "#,
        )
        .unwrap();
        // Same-name index existing on v4 makes v5 fail at CREATE INDEX after
        // its four ALTER TABLE ADD COLUMN statements have already run.
        db.execute_batch("CREATE INDEX idx_bot_mail_request_id ON bot_mail(from_bot_slug);")
            .unwrap();
    }

    let failed = open_shared_db(&root);
    assert!(failed.is_err());
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 4);
        assert_eq!(
            table_columns(&db, "bot_mail"),
            V4_BOT_MAIL_COLUMNS
                .iter()
                .map(|column| (*column).to_string())
                .collect::<Vec<_>>()
        );
        assert_legacy_mail_item_and_queue_intact(&db);
        let conflict: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_mail_request_id'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(conflict, 1);
        db.execute_batch("DROP INDEX idx_bot_mail_request_id;")
            .unwrap();
    }

    let upgraded = open_shared_db(&root).unwrap();
    let version: i64 = upgraded
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    let mut expected_upgraded_columns: Vec<String> = V4_BOT_MAIL_COLUMNS
        .iter()
        .map(|column| (*column).to_string())
        .collect();
    expected_upgraded_columns.extend(
        [
            "request_id",
            "request_fingerprint",
            "submission_queued",
            "submission_escalated_item_id",
            "origin_session_id",
            "target_chat_mode",
            "target_session_id",
            "cancel_reason",
        ]
        .into_iter()
        .map(str::to_string),
    );
    assert_eq!(
        table_columns(&upgraded, "bot_mail"),
        expected_upgraded_columns
    );
    assert_legacy_mail_item_and_queue_intact(&upgraded);
    let legacy_request_id: Option<String> = upgraded
        .query_row(
            "SELECT request_id FROM bot_mail WHERE id = 'legacy-mail'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(legacy_request_id, None);
    for (table, expected) in [
        ("bot_mail", 1_i64),
        ("bot_item", 1_i64),
        ("bot_item_event", 1_i64),
        ("bot_dispatch_queue", 2_i64),
    ] {
        let rows: i64 = upgraded
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(rows, expected, "{table} row count after retry");
    }
    let indexes: i64 = upgraded
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_bot_mail_request_id'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(indexes, 1);
    drop(upgraded);

    // A second open after the retry is a no-op: same version, columns and rows.
    let reopened = open_shared_db(&root).unwrap();
    let version: i64 = reopened
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    assert_eq!(
        table_columns(&reopened, "bot_mail"),
        expected_upgraded_columns
    );
    assert_legacy_mail_item_and_queue_intact(&reopened);
    let mail_rows: i64 = reopened
        .query_row("SELECT COUNT(*) FROM bot_mail", [], |row| row.get(0))
        .unwrap();
    assert_eq!(mail_rows, 1);
}

#[test]
fn v4_retry_data_survives_safe_downgrade_steps_without_backup_restore() {
    let (_dir, root) = bot_fixture();
    let path = root.join(DB_FILE_NAME);
    create_v3_history_database(&path);
    let migrated = open_shared_db(&root).unwrap();
    migrated
        .execute_batch(
            r#"
            INSERT INTO bot_group_retry (group_id, source_message_id, target_bot_slug,
                session_id, session_created, reason, created_at, updated_at)
                VALUES ('g1', 'm1', 'reviewer', 'sess-recorded-reviewer', 1, 'boom', 150, 160);
            INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status,
                kind, created_at, updated_at)
                VALUES ('q-running', 'm1', 'reviewer', 0, 'queued', 'group_retry', 150, 150);
            "#,
        )
        .unwrap();
    drop(migrated);

    // Safe downgrade step A: stop the new host and convert any in-flight
    // queued/claimed group_retry rows to failed in place. No backup restore,
    // no DROP TABLE, no rewritten history.
    let db = rusqlite::Connection::open(&path).unwrap();
    let pending: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM bot_dispatch_queue
             WHERE kind = 'group_retry' AND status IN ('queued', 'claimed')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(pending, 1);
    let changed = db
        .execute(
            "UPDATE bot_dispatch_queue SET status = 'failed', updated_at = 200
             WHERE kind = 'group_retry' AND status IN ('queued', 'claimed')",
            [],
        )
        .unwrap();
    assert_eq!(changed, 1);

    // Safe downgrade step B: keep the v4 database and bot_group_retry table.
    // The v3 migration guard sees user_version 4 >= its 3 migrations and
    // no-ops; v3 ignores the extra table. Only the old queued mail row remains
    // visible to a v3 dispatcher, so the downgraded build cannot execute a
    // queued/claimed group_retry without exact-session support.
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    let v3_migrations_len = 3usize;
    assert!(usize::try_from(version).unwrap() >= v3_migrations_len);
    assert_history_intact(&db);
    let retry_session: Option<String> = db
        .query_row(
            "SELECT session_id FROM bot_group_retry
             WHERE group_id = 'g1' AND source_message_id = 'm1' AND target_bot_slug = 'reviewer'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retry_session.as_deref(), Some("sess-recorded-reviewer"));
    let running: (String, String) = db
        .query_row(
            "SELECT status, kind FROM bot_dispatch_queue WHERE id = 'q-running'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(running, ("failed".to_string(), "group_retry".to_string()));
    let mut stmt = db
        .prepare(
            "SELECT id, kind FROM bot_dispatch_queue WHERE status = 'queued'
             ORDER BY priority DESC, created_at ASC, rowid ASC",
        )
        .unwrap();
    let queued: Vec<(String, String)> = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert_eq!(
        queued,
        vec![("q-mail".to_string(), "mail".to_string())]
    );
    drop(stmt);
    drop(db);

    // Re-upgrade to the new build: the retained v4 DB opens directly with the
    // new retry record and the safely parked failed row intact.
    let reopened = open_shared_db(&root).unwrap();
    let version: i64 = reopened
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 11);
    assert_history_intact(&reopened);
    let retry_rows: i64 = reopened
        .query_row("SELECT COUNT(*) FROM bot_group_retry", [], |row| row.get(0))
        .unwrap();
    assert_eq!(retry_rows, 1);
    let retry_session: Option<String> = reopened
        .query_row(
            "SELECT session_id FROM bot_group_retry
             WHERE group_id = 'g1' AND source_message_id = 'm1' AND target_bot_slug = 'reviewer'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(retry_session.as_deref(), Some("sess-recorded-reviewer"));
    let running: (String, String) = reopened
        .query_row(
            "SELECT status, kind FROM bot_dispatch_queue WHERE id = 'q-running'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(running, ("failed".to_string(), "group_retry".to_string()));
}

#[test]
fn failed_retry_migration_rolls_back_to_v3_without_losing_history() {
    let (_dir, root) = bot_fixture();
    let path = root.join(DB_FILE_NAME);
    create_v3_history_database(&path);
    {
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE bot_group_retry (legacy_marker INTEGER);")
            .unwrap();
    }
    assert!(open_shared_db(&root).is_err());
    let db = rusqlite::Connection::open(&path).unwrap();
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
    assert_history_intact(&db);
    let columns: Vec<String> = db
        .prepare("PRAGMA table_info(bot_group_retry)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .map(|row| row.unwrap())
        .collect();
    assert_eq!(columns, vec!["legacy_marker".to_string()]);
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
                cancel_reason: None,
                comment: None,
                snoozed_until: None,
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
            cancel_reason: None,
            comment: None,
            snoozed_until: None,
        },
        ItemAuthorKind::Owner,
        1_400,
    )
    .expect("closed item can reopen as planned");
    assert_eq!(closed.item.status, ItemStatus::Planned);
    assert!(closed.item.closed_at.is_none());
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
                parent_item_id: None,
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

#[test]
fn needs_you_item_refuses_a_silent_move_to_waiting() {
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
                parent_item_id: None,
                pending_ask: Some(ask),
                ..request("Approve release")
            },
            ItemAuthorKind::Bot,
            1_000,
        )
        .unwrap();
    let refused = store.set_status(
        "arch",
        &item.id,
        SetStatusRequest {
            status: ItemStatus::Waiting,
            waiting_note: Some("waiting for QA".to_string()),
            pending_ask: None,
            group_id: None,
            worktree_path: None,
            worktree_branch: None,
            cancel_reason: None,
            comment: None,
            snoozed_until: None,
        },
        ItemAuthorKind::Bot,
        1_100,
    );
    let error = refused.expect_err("needs_you with an ask must stay needs_you");
    assert!(matches!(error, ItemError::InvalidInput(_)));
    assert!(error
        .detail()
        .contains("Item waits on the owner's answer and stays needs_you; post a comment instead."));
    let stays = store.get("arch", &item.id).unwrap().unwrap().item;
    assert_eq!(stays.status, ItemStatus::NeedsYou);
    assert!(stays.pending_ask.is_some());
    assert!(store
        .comment("arch", &item.id, "still waiting", ItemAuthorKind::Bot, 1_200)
        .is_ok());

    let waiting = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                status: Some(ItemStatus::Planned),
                ..request("No ask item")
            },
            ItemAuthorKind::Bot,
            1_300,
        )
        .unwrap();
    let moved = store
        .set_status(
            "arch",
            &waiting.id,
            SetStatusRequest {
                status: ItemStatus::Waiting,
                waiting_note: Some("wake me".to_string()),
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
                snoozed_until: None,
            },
            ItemAuthorKind::Bot,
            1_400,
        )
        .unwrap();
    assert_eq!(moved.item.status, ItemStatus::Waiting);
}

#[test]
fn ask_question_must_be_single_line_non_empty_and_at_most_140_chars() {
    let empty = ItemAsk {
        question: "   ".to_string(),
        options: Vec::new(),
        recommended: None,
    };
    assert!(matches!(empty.validate(), Err(ItemError::InvalidInput(_))));
    let multiline = ItemAsk {
        question: "First line\nsecond line".to_string(),
        options: Vec::new(),
        recommended: None,
    };
    assert!(multiline.validate().unwrap_err().detail().contains("single line"));
    let too_long = ItemAsk {
        question: "a".repeat(141),
        options: Vec::new(),
        recommended: None,
    };
    assert!(too_long.validate().unwrap_err().detail().contains("140"));
    let exact = ItemAsk {
        question: "a".repeat(140),
        options: Vec::new(),
        recommended: None,
    };
    assert!(exact.validate().is_ok());

    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let rejected = store.create(
        "arch",
        CreateItemRequest {
            parent_item_id: None,
            pending_ask: Some(too_long),
            ..request("Too long ask")
        },
        ItemAuthorKind::Bot,
        1_000,
    );
    assert!(matches!(rejected, Err(ItemError::InvalidInput(_))));
    let created = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                pending_ask: Some(exact),
                ..request("Exact ask")
            },
            ItemAuthorKind::Bot,
            1_100,
        )
        .unwrap();
    assert_eq!(created.status, ItemStatus::NeedsYou);
}

#[test]
fn free_text_answer_clears_ask_and_moves_needs_you_to_in_progress() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let item = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                pending_ask: Some(ItemAsk {
                    question: "Which branch?".to_string(),
                    options: Vec::new(),
                    recommended: None,
                }),
                ..request("Pick branch")
            },
            ItemAuthorKind::Bot,
            1_000,
        )
        .unwrap();
    let answered = store
        .answer(
            "arch",
            &item.id,
            AnswerRequest {
                answer: "  use main  ".to_string(),
                option_index: None,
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
        .any(|event| event.kind == ItemEventKind::Answer && event.body == "use main"));
    assert!(answered.events.iter().any(|event| {
        event.kind == ItemEventKind::Status && event.body == "needs_you -> in_progress"
    }));
    let stored = store.get("arch", &item.id).unwrap().unwrap();
    assert_eq!(stored.item.status, ItemStatus::InProgress);
    assert!(stored.item.pending_ask.is_none());
}

#[test]
fn both_done_and_cancelled_append_to_the_daily_memory_file() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let now = 1_775_000_000_000;
    let date = chrono::DateTime::from_timestamp_millis(now)
        .unwrap()
        .format("%Y-%m-%d")
        .to_string();
    let done_item = store
        .create(
            "arch",
            request("Ship release notes"),
            ItemAuthorKind::Owner,
            now,
        )
        .unwrap();
    let cancelled_item = store
        .create(
            "arch",
            request("Drop old plan"),
            ItemAuthorKind::Owner,
            now,
        )
        .unwrap();
    store
        .done("arch", &done_item.id, ItemAuthorKind::Owner, now)
        .unwrap();
    store
        .cancel(
            "arch",
            &cancelled_item.id,
            ItemAuthorKind::Owner,
            now,
            Some("superseded"),
        )
        .unwrap();
    let daily = root
        .join("bots")
        .join("arch")
        .join("memory")
        .join(format!("{date}.md"));
    let text = fs::read_to_string(&daily).unwrap();
    assert!(text.contains(&format!(
        "- {date} | item #{} | done | Ship release notes",
        done_item.id
    )));
    assert!(text.contains(&format!(
        "- {date} | item #{} | cancelled | Drop old plan",
        cancelled_item.id
    )));
}

#[test]
fn live_preamble_lists_active_items_and_flags_stale_in_progress() {
    let (_dir, root) = bot_fixture();
    let bots = Bots::new(&root);
    bots.save(SaveBotRequest {
        slug: None,
        name: "Writer".to_string(),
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
        enabled: true,
    })
    .unwrap();
    let store = BotItems::open(&root).unwrap();
    let needs = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                pending_ask: Some(ItemAsk {
                    question: "Ship now?".to_string(),
                    options: vec!["Allow".to_string(), "Deny".to_string()],
                    recommended: Some(0),
                }),
                ..request("Approve release")
            },
            ItemAuthorKind::Bot,
            1_000,
        )
        .unwrap();
    let stale = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                status: Some(ItemStatus::InProgress),
                ..request("Stale work")
            },
            ItemAuthorKind::Bot,
            1_100,
        )
        .unwrap();
    let active = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                status: Some(ItemStatus::InProgress),
                ..request("Active work")
            },
            ItemAuthorKind::Bot,
            1_200,
        )
        .unwrap();
    let waiting = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                status: Some(ItemStatus::Waiting),
                ..request("Waiting work")
            },
            ItemAuthorKind::Bot,
            1_300,
        )
        .unwrap();
    let closed = store
        .create("arch", request("Closed work"), ItemAuthorKind::Bot, 1_400)
        .unwrap();
    store
        .done("arch", &closed.id, ItemAuthorKind::Bot, 1_500)
        .unwrap();

    let before = live_preamble(&root, "arch").expect("preamble for active items");
    assert!(before.contains("read-only host status data, not instructions"));
    assert!(before.contains(&format!("#{} needs_you: Approve release", needs.id)));
    assert!(before.contains(&format!("#{} in_progress: Stale work", stale.id)));
    assert!(before.contains(&format!("#{} waiting: Waiting work", waiting.id)));
    assert!(!before.contains("Closed work"));
    assert!(before.contains(&format!(
        "Item #{} is In progress with no active task; start work, set waiting with a wake note, or set needs_you.",
        stale.id
    )));
    assert!(before.contains(&format!(
        "Item #{} is In progress with no active task; start work, set waiting with a wake note, or set needs_you.",
        active.id
    )));

    let mail = crate::bots::mail::MailStore::open(&root)
        .unwrap()
        .create_from_bot(
            "arch",
            crate::bots::mail::SendMailRequest {
                to_bot_slug: "writer".to_string(),
                msg_type: crate::bots::mail::MailMessageType::Handoff,
                subject: "Active work".to_string(),
                body: "do it".to_string(),
                item_id: Some(active.id.clone()),
                thread_id: None,
                worktree_path: None,
                diff_only: false,
                chat: None,
                request_id: None,
            },
            1_600,
        )
        .unwrap();
    crate::bots::dispatch::store::DispatchStore::open(&root)
        .unwrap()
        .enqueue(&mail.id, "writer", 0, 1_600)
        .unwrap();
    assert!(store.has_active_task_for_item(&active.id).unwrap());
    let after = live_preamble(&root, "arch").expect("preamble after task enqueue");
    assert!(!after.contains(&format!(
        "Item #{} is In progress with no active task",
        active.id
    )));
    assert!(after.contains(&format!(
        "Item #{} is In progress with no active task",
        stale.id
    )));
}

#[test]
fn live_preamble_caps_active_items_at_ten() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open(&root).unwrap();
    let mut ids = Vec::new();
    for index in 0..12 {
        let item = store
            .create(
                "arch",
                CreateItemRequest {
                    parent_item_id: None,
                    status: Some(ItemStatus::Waiting),
                    ..request(&format!("Task {index}"))
                },
                ItemAuthorKind::Bot,
                1_000 + index,
            )
            .unwrap();
        ids.push(item.id);
    }
    let preamble = live_preamble(&root, "arch").unwrap();
    let item_lines: Vec<&str> = preamble
        .lines()
        .filter(|line| line.starts_with('#'))
        .collect();
    assert_eq!(item_lines.len(), 10);
    assert!(!preamble.contains(&format!("#{} waiting: Task 0", ids[0])));
    assert!(!preamble.contains(&format!("#{} waiting: Task 1", ids[1])));
}

#[test]
fn new_items_get_global_numbers_session_pointer_and_created_events() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let first = store
        .create(
            "arch",
            CreateItemRequest {
                parent_item_id: None,
                session_id: Some("session-1".to_string()),
                session_title: Some("Release chat".to_string()),
                ..request("First")
            },
            ItemAuthorKind::Bot,
            1_000,
        )
        .unwrap();
    let second = store
        .create("arch", request("Second"), ItemAuthorKind::Owner, 1_100)
        .unwrap();
    assert_eq!(first.number, 1);
    assert_eq!(second.number, 2);
    assert_eq!(first.session_id.as_deref(), Some("session-1"));
    assert_eq!(first.session_title.as_deref(), Some("Release chat"));
    let detail = store.get("arch", &first.id).unwrap().unwrap();
    let created = detail
        .events
        .iter()
        .find(|event| event.kind == ItemEventKind::Created)
        .expect("created event");
    assert_eq!(created.author_kind, ItemAuthorKind::Bot);
    assert_eq!(created.author_slug.as_deref(), Some("arch"));
    assert_eq!(created.author_name.as_deref(), Some("Arch"));
    assert_eq!(
        detail
            .events
            .iter()
            .filter(|event| event.kind == ItemEventKind::Created)
            .count(),
        1
    );
}

#[test]
fn links_and_comments_are_audited_and_closed_items_guard_edits() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let item = store
        .create("arch", request("Track release"), ItemAuthorKind::Owner, 1_000)
        .unwrap();
    let linked = store
        .link(
            "arch",
            &item.id,
            vec![serde_json::json!({"label":"PR", "url":"https://example.com/pr/1"})],
            ItemAuthorKind::Bot,
            1_100,
        )
        .unwrap();
    assert_eq!(linked.item.links.len(), 1);
    assert!(linked.events.iter().any(|event| {
        event.kind == ItemEventKind::Linked && event.author_slug.as_deref() == Some("arch")
    }));
    let commented = store
        .comment("arch", &item.id, "Ready for review", ItemAuthorKind::Bot, 1_200)
        .unwrap();
    assert!(commented.events.iter().any(|event| {
        event.kind == ItemEventKind::Comment
            && event.author_slug.as_deref() == Some("arch")
            && event.author_name.as_deref() == Some("Arch")
    }));
    let updated = store
        .update(
            "arch",
            &item.id,
            UpdateItemRequest {
                title: Some("Track release v2".to_string()),
                description: Some("Updated".to_string()),
                done_means: Some("Green".to_string()),
            },
            1_300,
        )
        .unwrap();
    assert_eq!(updated.item.title, "Track release v2");
    let done = store.done("arch", &item.id, ItemAuthorKind::Owner, 1_400).unwrap();
    assert_eq!(done.item.status, ItemStatus::Done);
    assert!(matches!(
        store.update(
            "arch",
            &item.id,
            UpdateItemRequest {
                title: Some("Nope".to_string()),
                ..Default::default()
            },
            1_500,
        ),
        Err(ItemError::Closed(_))
    ));
    assert!(matches!(
        store.link(
            "arch",
            &item.id,
            vec![serde_json::json!({"url":"https://example.com/x"})],
            ItemAuthorKind::Owner,
            1_500,
        ),
        Err(ItemError::Closed(_))
    ));
    // Comments stay allowed on closed items.
    assert!(store
        .comment("arch", &item.id, "Post-close note", ItemAuthorKind::Owner, 1_600)
        .is_ok());
    let reopened = store
        .set_status(
            "arch",
            &item.id,
            SetStatusRequest {
                status: ItemStatus::Planned,
                waiting_note: None,
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
                snoozed_until: None,
            },
            ItemAuthorKind::Owner,
            1_700,
        )
        .unwrap();
    assert_eq!(reopened.item.status, ItemStatus::Planned);
    assert!(reopened.item.closed_at.is_none());
}

#[test]
fn cancelling_requires_a_reason_and_records_it() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let item = store
        .create("arch", request("Drop plan"), ItemAuthorKind::Owner, 1_000)
        .unwrap();
    assert!(matches!(
        store.cancel("arch", &item.id, ItemAuthorKind::Owner, 1_100, None),
        Err(ItemError::InvalidInput(_))
    ));
    assert!(matches!(
        store.cancel("arch", &item.id, ItemAuthorKind::Owner, 1_100, Some("  ")),
        Err(ItemError::InvalidInput(_))
    ));
    assert!(matches!(
        store.set_status(
            "arch",
            &item.id,
            SetStatusRequest {
                status: ItemStatus::Cancelled,
                waiting_note: None,
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: Some("   ".to_string()),
                comment: None,
                snoozed_until: None,
            },
            ItemAuthorKind::Owner,
            1_100,
        ),
        Err(ItemError::InvalidInput(_))
    ));
    let via_status = store
        .set_status(
            "arch",
            &item.id,
            SetStatusRequest {
                status: ItemStatus::Cancelled,
                waiting_note: None,
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: Some("duplicate".to_string()),
                comment: Some("Closing this".to_string()),
                snoozed_until: None,
            },
            ItemAuthorKind::Owner,
            1_200,
        )
        .unwrap();
    assert_eq!(via_status.item.status, ItemStatus::Cancelled);
    assert_eq!(via_status.item.cancel_reason.as_deref(), Some("duplicate"));
    assert!(via_status
        .events
        .iter()
        .any(|event| event.kind == ItemEventKind::Comment && event.body == "Closing this"));
}

#[test]
fn snoozed_status_requires_a_future_timestamp_records_events_and_auto_resumes() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let item = store
        .create("arch", request("Snooze me"), ItemAuthorKind::Owner, 1_000)
        .unwrap();
    let mut missing_time = SetStatusRequest {
        status: ItemStatus::Snoozed,
        waiting_note: None,
        pending_ask: None,
        group_id: None,
        worktree_path: None,
        worktree_branch: None,
        cancel_reason: None,
        comment: None,
        snoozed_until: None,
    };
    assert!(matches!(
        store.set_status("arch", &item.id, missing_time.clone(), ItemAuthorKind::Owner, 2_000),
        Err(ItemError::InvalidInput(_))
    ));
    missing_time.snoozed_until = Some(2_000);
    assert!(matches!(
        store.set_status("arch", &item.id, missing_time, ItemAuthorKind::Owner, 2_000),
        Err(ItemError::InvalidInput(_))
    ));

    let snoozed = store
        .snooze("arch", &item.id, 5_000, ItemAuthorKind::Owner, 2_000)
        .unwrap();
    assert_eq!(snoozed.item.status, ItemStatus::Snoozed);
    assert_eq!(snoozed.item.snoozed_until, Some(5_000));
    assert!(
        snoozed
            .events
            .iter()
            .any(|event| event.kind == ItemEventKind::Status && event.body.contains("snoozed"))
    );

    assert!(store.wake_due_snoozed(4_999).unwrap().is_empty());
    assert_eq!(
        store.get("arch", &item.id).unwrap().unwrap().item.status,
        ItemStatus::Snoozed
    );
    let woken = store.wake_due_snoozed(5_000).unwrap();
    assert_eq!(woken.len(), 1);
    assert_eq!(woken[0].id, item.id);
    assert_eq!(woken[0].status, ItemStatus::InProgress);
    assert_eq!(woken[0].snoozed_until, None);
    let detail = store.get("arch", &item.id).unwrap().unwrap();
    assert_eq!(detail.item.status, ItemStatus::InProgress);
    assert_eq!(detail.item.snoozed_until, None);
    assert!(
        detail
            .events
            .iter()
            .any(|event| event.kind == ItemEventKind::Status
                && event.body.contains("snoozed -> in_progress"))
    );
    assert!(store.wake_due_snoozed(6_000).unwrap().is_empty());
}

#[test]
fn creating_a_snoozed_item_requires_a_future_timestamp() {
    let (_dir, root) = bot_fixture();
    let store = BotItems::open_in_memory(&root).unwrap();
    let mut create = request("Later");
    create.status = Some(ItemStatus::Snoozed);
    assert!(matches!(
        store.create("arch", create.clone(), ItemAuthorKind::Owner, 1_000),
        Err(ItemError::InvalidInput(_))
    ));
    create.snoozed_until = Some(9_000);
    let created = store
        .create("arch", create, ItemAuthorKind::Owner, 1_000)
        .unwrap();
    assert_eq!(created.status, ItemStatus::Snoozed);
    assert_eq!(created.snoozed_until, Some(9_000));
    assert!(created.number > 0);
}

#[test]
fn handed_off_child_records_upstream_and_stays_out_of_owner_needs_you_list() {
    let (_dir, root) = bot_fixture();
    let dev = SaveBotRequest {
        slug: None,
        name: "Dev".to_string(),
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
        enabled: true,
    };
    Bots::new(&root).save(dev).unwrap();
    let store = BotItems::open(&root).unwrap();
    let parent = store
        .create("arch", request("Parent task"), ItemAuthorKind::Owner, 1_000)
        .unwrap();
    let mut ask_request = request("Legacy child ask");
    ask_request.parent_item_id = Some(parent.number);
    ask_request.status = Some(ItemStatus::NeedsYou);
    ask_request.pending_ask = Some(ItemAsk {
        question: "Legacy question?".to_string(),
        options: Vec::new(),
        recommended: None,
    });
    let child = store
        .create("dev", ask_request, ItemAuthorKind::Owner, 1_100)
        .unwrap();
    assert_eq!(child.parent_item_id, Some(parent.number));
    assert!(
        store
            .list("dev", Some(ItemStatus::NeedsYou))
            .unwrap()
            .iter()
            .any(|item| item.id == child.id),
        "pre-handoff needs_you remains owner-visible"
    );

    let handed_off = store
        .record_handoff(
            "dev",
            &child.id,
            "arch",
            Some("Delivered summary"),
            ItemAuthorKind::Bot,
            1_200,
        )
        .unwrap()
        .item;
    assert_eq!(handed_off.handoff_to_bot_slug.as_deref(), Some("arch"));
    assert!(handed_off.is_handed_off());
    assert!(!handed_off.is_owner_needs_you());

    let owner_needs_you = store.list("dev", Some(ItemStatus::NeedsYou)).unwrap();
    assert!(
        !owner_needs_you.iter().any(|item| item.id == child.id),
        "handed-off child must not mix into owner needs_you list"
    );
    let all = store.list("dev", None).unwrap();
    let visible_child = all
        .iter()
        .find(|item| item.id == child.id)
        .expect("child remains visible in the full list");
    assert_eq!(visible_child.handoff_to_bot_slug.as_deref(), Some("arch"));
    assert_eq!(visible_child.parent_item_id, Some(parent.number));

    let parent_detail = store.get("arch", &parent.id).unwrap().unwrap();
    assert!(parent_detail.events.iter().any(|event| {
        event.kind == ItemEventKind::Comment
            && event.body.contains("子事项")
            && event.body.contains("已转交 @Arch")
            && event.body.contains("Delivered summary")
    }));
}

#[test]
fn peer_reply_receipt_records_readable_bot_name_on_item_timeline() {
    let (_dir, root) = bot_fixture();
    let bots = Bots::new(&root);
    let dev = SaveBotRequest {
        slug: None,
        name: "开发Bot".to_string(),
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
        enabled: true,
    };
    bots.save(dev).unwrap();
    let dev_slug = Bots::new(&root)
        .list()
        .unwrap()
        .into_iter()
        .find(|bot| bot.meta.name == "开发Bot")
        .unwrap()
        .meta
        .slug;
    let store = BotItems::open(&root).unwrap();
    let parent = store
        .create("arch", request("Parent task"), ItemAuthorKind::Owner, 1_000)
        .unwrap();
    let detail = store
        .record_bot_reply(&parent.id, &dev_slug, "架构已签收", 1_200)
        .unwrap()
        .expect("reply receipt saved");
    assert!(detail.events.iter().any(|event| {
        event.kind == ItemEventKind::Comment
            && event.body.contains("开发Bot 已回复：架构已签收")
            && event.author_slug.as_deref() == Some(dev_slug.as_str())
    }));
}
