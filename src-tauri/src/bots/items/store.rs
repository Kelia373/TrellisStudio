//! SQLite persistence for bot items and their event stream.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use chrono::TimeZone;
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde_json::Value;

use super::journal;
use super::types::{
    AnswerRequest, BotItem, BotItemDetail, BotItemEvent, CreateItemRequest, ItemAsk,
    ItemAuthorKind, ItemError, ItemEventKind, ItemStatus, SetStatusRequest, UpdateItemRequest,
};

pub const DB_FILE_NAME: &str = "bot_items.sqlite";

/// Append-only schema migrations, one per `user_version`.
pub(super) const MIGRATIONS: &[&str] = &[r#"
CREATE TABLE bot_item (
    id TEXT PRIMARY KEY,
    bot_slug TEXT NOT NULL,
    title TEXT NOT NULL,
    done_means TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    waiting_note TEXT,
    pending_ask_json TEXT,
    links_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    group_id TEXT,
    parent_item_id INTEGER,
    locked_bot_slug TEXT
);
CREATE INDEX idx_bot_item_slug ON bot_item(bot_slug, updated_at);
CREATE INDEX idx_bot_item_slug_status ON bot_item(bot_slug, status);
CREATE TABLE bot_item_event (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL REFERENCES bot_item(id) ON DELETE CASCADE,
    author_kind TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_bot_item_event_item ON bot_item_event(item_id, created_at);
"#, r#"
CREATE TABLE bot_mail (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    item_id TEXT,
    from_bot_slug TEXT NOT NULL,
    to_bot_slug TEXT NOT NULL,
    msg_type TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    reply_to_id TEXT,
    hop_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    session_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    worktree_path TEXT,
    diff_only INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_bot_mail_thread ON bot_mail(thread_id, created_at);
CREATE INDEX idx_bot_mail_from ON bot_mail(from_bot_slug, updated_at);
CREATE INDEX idx_bot_mail_to ON bot_mail(to_bot_slug, updated_at);
CREATE INDEX idx_bot_mail_item ON bot_mail(item_id);
CREATE TABLE bot_dispatch_queue (
    id TEXT PRIMARY KEY,
    mail_id TEXT NOT NULL REFERENCES bot_mail(id) ON DELETE CASCADE,
    target_bot_slug TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_bot_dispatch_queue_pending
    ON bot_dispatch_queue(status, priority, created_at);
"#, r#"
ALTER TABLE bot_item ADD COLUMN worktree_path TEXT;
ALTER TABLE bot_item ADD COLUMN worktree_branch TEXT;
CREATE TABLE bot_group (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    project_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE bot_group_member (
    group_id TEXT NOT NULL REFERENCES bot_group(id) ON DELETE CASCADE,
    bot_slug TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    last_seen_message_id TEXT,
    PRIMARY KEY (group_id, bot_slug)
);
CREATE TABLE bot_group_message (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES bot_group(id) ON DELETE CASCADE,
    sender_kind TEXT NOT NULL,
    sender_slug TEXT,
    body TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    item_id TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_bot_group_message_group ON bot_group_message(group_id, created_at);
CREATE TABLE bot_dispatch_queue_v3 (
    id TEXT PRIMARY KEY,
    mail_id TEXT NOT NULL,
    target_bot_slug TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'mail',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
INSERT INTO bot_dispatch_queue_v3 (id, mail_id, target_bot_slug, priority, status, kind, created_at, updated_at)
    SELECT id, mail_id, target_bot_slug, priority, status, 'mail', created_at, updated_at
    FROM bot_dispatch_queue;
DROP TABLE bot_dispatch_queue;
ALTER TABLE bot_dispatch_queue_v3 RENAME TO bot_dispatch_queue;
CREATE INDEX idx_bot_dispatch_queue_pending
    ON bot_dispatch_queue(status, priority, created_at);
CREATE INDEX idx_bot_group_message_item ON bot_group_message(item_id);
"#, r#"
CREATE TABLE bot_group_retry (
    group_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    target_bot_slug TEXT NOT NULL,
    session_id TEXT,
    session_created INTEGER NOT NULL DEFAULT 0 CHECK (session_created IN (0, 1)),
    reason TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, source_message_id, target_bot_slug),
    CHECK (
        (session_created = 1 AND session_id IS NOT NULL AND length(session_id) > 0)
        OR (session_created = 0 AND session_id IS NULL)
    )
);
CREATE INDEX idx_bot_group_retry_source
    ON bot_group_retry(source_message_id, target_bot_slug);
"#, r#"
ALTER TABLE bot_mail ADD COLUMN request_id TEXT;
ALTER TABLE bot_mail ADD COLUMN request_fingerprint TEXT;
ALTER TABLE bot_mail ADD COLUMN submission_queued INTEGER;
ALTER TABLE bot_mail ADD COLUMN submission_escalated_item_id TEXT;
CREATE UNIQUE INDEX idx_bot_mail_request_id
    ON bot_mail(from_bot_slug, request_id)
    WHERE request_id IS NOT NULL;
"#, r#"
ALTER TABLE bot_mail ADD COLUMN origin_session_id TEXT;
"#, r#"
ALTER TABLE bot_mail ADD COLUMN target_chat_mode TEXT;
ALTER TABLE bot_mail ADD COLUMN target_session_id TEXT;
"#, r#"
ALTER TABLE bot_dispatch_queue ADD COLUMN not_before_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bot_mail ADD COLUMN cancel_reason TEXT;
"#, r#"
ALTER TABLE bot_item ADD COLUMN number INTEGER;
ALTER TABLE bot_item ADD COLUMN session_id TEXT;
ALTER TABLE bot_item ADD COLUMN session_title TEXT;
ALTER TABLE bot_item ADD COLUMN cancel_reason TEXT;
UPDATE bot_item SET number = (
    SELECT COUNT(*) FROM bot_item AS earlier
    WHERE earlier.created_at < bot_item.created_at
       OR (earlier.created_at = bot_item.created_at AND earlier.id <= bot_item.id)
);
UPDATE bot_item SET number = 1 WHERE number IS NULL;
CREATE UNIQUE INDEX idx_bot_item_number ON bot_item(number);
ALTER TABLE bot_item_event ADD COLUMN author_name TEXT;
ALTER TABLE bot_item_event ADD COLUMN author_slug TEXT;
"#, r#"
ALTER TABLE bot_item ADD COLUMN snoozed_until INTEGER;
"#, r#"
ALTER TABLE bot_item ADD COLUMN handoff_to_bot_slug TEXT;
"#];

/// Open (or create) the shared `bot_items.sqlite` database, configuring WAL
/// and running every migration. Bot items, peer mail and the dispatch queue
/// all live in this one database so item closure and mail updates share a
/// transaction boundary.
pub(crate) fn open_shared_db(app_data: &Path) -> Result<Connection, ItemError> {
    let path = app_data.join(DB_FILE_NAME);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let db = Connection::open(&path)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    migrate(&db)?;
    Ok(db)
}

/// Open an in-memory database with the shared schema. Used by unit tests of
/// the mail and dispatch modules.
pub(crate) fn open_shared_in_memory() -> Result<Connection, ItemError> {
    let db = Connection::open_in_memory()?;
    db.pragma_update(None, "foreign_keys", "ON")?;
    migrate(&db)?;
    Ok(db)
}

/// The host's bot item store, opened per app-data directory.
pub struct BotItems {
    db: Mutex<Connection>,
    bots_root: std::path::PathBuf,
}

impl BotItems {
    /// Open (or create) `<app_data>/bot_items.sqlite`.
    pub fn open(app_data: &Path) -> Result<Self, ItemError> {
        let db = open_shared_db(app_data)?;
        Ok(Self {
            db: Mutex::new(db),
            bots_root: app_data.join(crate::bots::BOTS_DIR),
        })
    }

    /// In-memory store for tests; `app_data` still locates journal archives.
    pub fn open_in_memory(app_data: &Path) -> Result<Self, ItemError> {
        let db = open_shared_in_memory()?;
        Ok(Self {
            db: Mutex::new(db),
            bots_root: app_data.join(crate::bots::BOTS_DIR),
        })
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>, ItemError> {
        self.db
            .lock()
            .map_err(|_| ItemError::Db("bot item store lock poisoned".to_string()))
    }

    /// Event author identity: bot events carry the bot's display name + slug;
    /// owner events name the owner; system events stay anonymous.
    fn author_identity(
        &self,
        author: ItemAuthorKind,
        slug: &str,
    ) -> (Option<String>, Option<String>) {
        match author {
            ItemAuthorKind::Bot => {
                let app_data = self.bots_root.parent().unwrap_or(&self.bots_root);
                let name = crate::bots::Bots::new(app_data)
                    .get(slug)
                    .ok()
                    .map(|view| view.meta.name.trim().to_string())
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| slug.to_string());
                (Some(name), Some(slug.to_string()))
            }
            ItemAuthorKind::Owner => (Some("Owner".to_string()), None),
            ItemAuthorKind::System => (None, None),
        }
    }

    /// Verify the slug is well formed and its bot directory exists.
    pub fn ensure_bot(&self, slug: &str) -> Result<String, ItemError> {
        let slug = crate::bots::BotSlug::parse(slug.trim())
            .map_err(|error| ItemError::InvalidInput(error.to_string()))?;
        let slug = slug.to_string();
        if !self.bots_root.join(&slug).is_dir() {
            return Err(ItemError::NotFound(format!("no bot named {slug}")));
        }
        Ok(slug)
    }

    /// Create one item. Initial status defaults to `needs_you` when an ask is
    /// supplied, otherwise `planned`.
    pub fn create(
        &self,
        slug: &str,
        request: CreateItemRequest,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItem, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let title = validate_title(&request.title)?;
        let done_means = validate_optional_text("done_means", &request.done_means, 500)?;
        let description = validate_optional_text("description", &request.description, 20_000)?;
        let waiting_note = request
            .waiting_note
            .as_deref()
            .map(|text| validate_optional_text("waiting_note", text, 2000))
            .transpose()?;

        let status = request.status.unwrap_or(if request.pending_ask.is_some() {
            ItemStatus::NeedsYou
        } else {
            ItemStatus::Planned
        });
        let pending_ask = request.pending_ask;
        if let Some(ask) = &pending_ask {
            ask.validate()?;
            if status != ItemStatus::NeedsYou {
                return Err(ItemError::InvalidInput(
                    "an ask can only be attached to a needs_you item".to_string(),
                ));
            }
        } else if status == ItemStatus::NeedsYou {
            return Err(ItemError::InvalidInput(
                "a needs_you item needs an ask".to_string(),
            ));
        }
        let snoozed_until = if status == ItemStatus::Snoozed {
            let until = request.snoozed_until.filter(|until| *until > now_ms);
            if until.is_none() {
                log::warn!(
                    "[bots::items] create rejected code={} reason=snooze_without_future_time",
                    ItemError::InvalidInput(String::new()).code()
                );
                return Err(ItemError::InvalidInput(
                    "a snoozed item needs a future snoozedUntil timestamp".to_string(),
                ));
            }
            until
        } else {
            None
        };
        validate_links(&request.links)?;
        let closed_at = status.is_closed().then_some(now_ms);
        let id = new_id();
        let pending_json = pending_ask
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let links_json = serde_json::to_string(&request.links)?;
        let group_id = request
            .group_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let parent_item_id = request.parent_item_id;
        if parent_item_id.is_some_and(|number| number <= 0) {
            return Err(ItemError::InvalidInput(
                "parentItemId must be a positive item number".to_string(),
            ));
        }
        let worktree_path = request
            .worktree_path
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let worktree_branch = request
            .worktree_branch
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let session_id = request
            .session_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let session_title = request
            .session_title
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let (author_name, author_slug) = self.author_identity(author, &slug);

        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let number: i64 = tx.query_row(
            "SELECT COALESCE(MAX(number), 0) + 1 FROM bot_item",
            [],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO bot_item (id, number, bot_slug, title, done_means, description, status,
                waiting_note, pending_ask_json, links_json, session_id, session_title,
                group_id, parent_item_id, worktree_path, worktree_branch, snoozed_until,
                created_at, updated_at, closed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18, ?19)",
            params![
                id,
                number,
                slug,
                title,
                done_means,
                description,
                status.as_str(),
                waiting_note,
                pending_json,
                links_json,
                session_id,
                session_title,
                group_id,
                parent_item_id,
                worktree_path,
                worktree_branch,
                snoozed_until,
                now_ms,
                closed_at,
            ],
        )?;
        insert_event(
            &tx,
            &id,
            author,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Created,
            "created",
            now_ms,
        )?;
        if let Some(ask) = &pending_ask {
            let body = serde_json::to_string(ask)?;
            insert_event(
                &tx,
                &id,
                author,
                author_name.as_deref(),
                author_slug.as_deref(),
                ItemEventKind::Ask,
                &body,
                now_ms,
            )?;
        }
        if let Some(until) = snoozed_until {
            insert_event(
                &tx,
                &id,
                author,
                author_name.as_deref(),
                author_slug.as_deref(),
                ItemEventKind::Status,
                &format!("created -> snoozed / 暂缓至 {}", format_snooze_time(until)),
                now_ms,
            )?;
        }
        tx.commit()?;
        drop(conn);
        log::info!(
            "[bots::items] created #{number} {id} bot={slug} status={} author={}",
            status.as_str(),
            author.as_str()
        );
        let item = self
            .get(&slug, &id)?
            .map(|detail| detail.item)
            .ok_or_else(|| ItemError::NotFound(id.clone()))?;
        Ok(item)
    }

    /// Items of one bot, open first then closed, newest activity first.
    pub fn list(
        &self,
        slug: &str,
        status: Option<ItemStatus>,
    ) -> Result<Vec<BotItem>, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let conn = self.conn()?;
        let mut stmt = if status.is_some() {
            conn.prepare(
                "SELECT * FROM bot_item WHERE bot_slug = ?1 AND status = ?2
                 ORDER BY (closed_at IS NOT NULL), updated_at DESC, id",
            )?
        } else {
            conn.prepare(
                "SELECT * FROM bot_item WHERE bot_slug = ?1
                 ORDER BY (closed_at IS NOT NULL), updated_at DESC, id",
            )?
        };
        let rows = match status {
            Some(status) => stmt.query_map(params![slug, status.as_str()], read_item)?,
            None => stmt.query_map(params![slug], read_item)?,
        };
        let list: Vec<BotItem> = rows
            .map(|row| row?)
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|item| status != Some(ItemStatus::NeedsYou) || !item.is_handed_off())
            .collect();
        log::debug!(
            "[bots::items] list bot={} filter={} count={}",
            slug,
            status.map_or("all", ItemStatus::as_str),
            list.len()
        );
        Ok(list)
    }

    /// All items belonging to a collaboration group across every bot.
    pub fn list_by_group(&self, group_id: &str) -> Result<Vec<BotItem>, ItemError> {
        let group_id = group_id.trim();
        if group_id.is_empty() {
            return Err(ItemError::InvalidInput(
                "a group id cannot be empty".to_string(),
            ));
        }
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM bot_item WHERE group_id = ?1
             ORDER BY (closed_at IS NOT NULL), updated_at DESC, id",
        )?;
        let rows = stmt.query_map(params![group_id], read_item)?;
        rows.map(|row| row?).collect()
    }

    /// One item by id for any owner bot (group aggregation bridge).
    pub fn find_item_for_group(
        &self,
        group_id: &str,
        id: &str,
    ) -> Result<Option<BotItem>, ItemError> {
        let item = self.find_item(id)?;
        Ok(item.filter(|item| item.group_id.as_deref() == Some(group_id)))
    }

    /// Find one item by id without naming its owner bot. Used by peer mail
    /// escalation and cross-bot links.
    pub fn find_item(&self, id: &str) -> Result<Option<BotItem>, ItemError> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT * FROM bot_item WHERE id = ?1",
            params![id],
            read_item,
        )
        .optional()?
        .transpose()
    }

    /// Whether a dispatch queue or mail row still carries in-flight work for
    /// this item. Used by the live preamble to flag stale `in_progress` items.
    pub fn has_active_task_for_item(&self, item_id: &str) -> Result<bool, ItemError> {
        let conn = self.conn()?;
        let active: i64 = conn.query_row(
            "SELECT (
                EXISTS(
                    SELECT 1 FROM bot_dispatch_queue q
                    LEFT JOIN bot_mail m ON m.id = q.mail_id
                    WHERE q.status IN ('queued', 'claimed')
                      AND (m.item_id = ?1
                        OR EXISTS(
                            SELECT 1 FROM bot_group_message gm
                            WHERE gm.id = q.mail_id AND gm.item_id = ?1
                        ))
                )
                OR EXISTS(
                    SELECT 1 FROM bot_mail m
                    WHERE m.item_id = ?1 AND m.status IN ('queued', 'delivered')
                )
            )",
            params![item_id],
            |row| row.get(0),
        )?;
        Ok(active != 0)
    }

    /// One item and its event stream.
    pub fn get(&self, slug: &str, id: &str) -> Result<Option<BotItemDetail>, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let conn = self.conn()?;
        let item = live_item(&conn, &slug, id)?;
        let Some(item) = item else {
            return Ok(None);
        };
        let events = events_for(&conn, id)?;
        Ok(Some(BotItemDetail { item, events }))
    }

    /// Change item status following the small state machine: open items may
    /// move to any open state, done or cancelled; closed items may only be
    /// reopened as planned/in_progress. Cancelling always needs a non-empty
    /// `cancelReason`. Optional `comment` appends a comment event.
    pub fn set_status(
        &self,
        slug: &str,
        id: &str,
        request: SetStatusRequest,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let status = request.status;
        if status == ItemStatus::Done {
            return Err(ItemError::InvalidInput(
                "use the done action to close an item".to_string(),
            ));
        }
        if status == ItemStatus::NeedsYou && request.pending_ask.is_none() {
            return Err(ItemError::InvalidInput(
                "a needs_you item needs an ask".to_string(),
            ));
        }
        if let Some(ask) = &request.pending_ask {
            ask.validate()?;
            if status != ItemStatus::NeedsYou {
                return Err(ItemError::InvalidInput(
                    "an ask can only be attached to a needs_you item".to_string(),
                ));
            }
        }
        let waiting_note = request
            .waiting_note
            .as_deref()
            .map(|text| validate_optional_text("waiting_note", text, 2000))
            .transpose()?;
        let pending_json = request
            .pending_ask
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let group_id = request
            .group_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let worktree_path = request
            .worktree_path
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let worktree_branch = request
            .worktree_branch
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let comment = request
            .comment
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| validate_optional_text("comment", text, 4000))
            .transpose()?;
        let cancel_reason = request
            .cancel_reason
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| validate_optional_text("cancel_reason", text, 2000))
            .transpose()?;
        if status == ItemStatus::Cancelled && cancel_reason.is_none() {
            return Err(ItemError::InvalidInput(
                "cancelling an item needs a non-empty cancelReason".to_string(),
            ));
        }
        let snoozed_until = if status == ItemStatus::Snoozed {
            let until = request.snoozed_until.filter(|until| *until > now_ms);
            if until.is_none() {
                log::warn!(
                    "[bots::items] status rejected item={id} code={} reason=snooze_without_future_time",
                    ItemError::InvalidInput(String::new()).code()
                );
                return Err(ItemError::InvalidInput(
                    "a snoozed item needs a future snoozedUntil timestamp".to_string(),
                ));
            }
            until
        } else {
            None
        };
        let (author_name, author_slug) = self.author_identity(author, &slug);
        let clear_handoff = matches!(
            status,
            ItemStatus::Planned | ItemStatus::InProgress | ItemStatus::NeedsYou
        );
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        let closed_at = status.is_closed().then_some(now_ms);
        let mut reopened = false;
        let mut newly_cancelled = false;
        let mut changed = current.status != status || request.pending_ask.is_some();

        if current.status.is_closed() {
            if !matches!(status, ItemStatus::Planned | ItemStatus::InProgress) {
                return Err(ItemError::Closed(format!(
                    "item {id} is closed ({}); reopen it as planned or in_progress first",
                    current.status.as_str()
                )));
            }
            tx.execute(
                "UPDATE bot_item SET status = ?1, snoozed_until = NULL, waiting_note = ?2, pending_ask_json = NULL,
                    closed_at = NULL, cancel_reason = NULL, updated_at = ?3,
                    group_id = COALESCE(?4, group_id),
                    worktree_path = COALESCE(?5, worktree_path),
                    worktree_branch = COALESCE(?6, worktree_branch),
                    handoff_to_bot_slug = NULL
                 WHERE id = ?7",
                params![
                    status.as_str(),
                    waiting_note,
                    now_ms,
                    group_id,
                    worktree_path,
                    worktree_branch,
                    id
                ],
            )?;
            let body = format!("{} -> {}", current.status.as_str(), status.as_str());
            insert_event(
                &tx,
                id,
                author,
                author_name.as_deref(),
                author_slug.as_deref(),
                ItemEventKind::Status,
                &body,
                now_ms,
            )?;
            if let Some(comment) = comment.as_deref() {
                insert_event(
                    &tx,
                    id,
                    author,
                    author_name.as_deref(),
                    author_slug.as_deref(),
                    ItemEventKind::Comment,
                    comment,
                    now_ms,
                )?;
            }
            reopened = true;
            changed = true;
        } else if current.status == status
            && request.pending_ask.is_none()
            && status != ItemStatus::Snoozed
        {
            // Idempotent status write still refreshes waiting note and optional binding.
            tx.execute(
                "UPDATE bot_item SET waiting_note = ?1, snoozed_until = NULL, updated_at = ?2,
                    group_id = COALESCE(?3, group_id),
                    worktree_path = COALESCE(?4, worktree_path),
                    worktree_branch = COALESCE(?5, worktree_branch)
                 WHERE id = ?6",
                params![
                    waiting_note,
                    now_ms,
                    group_id,
                    worktree_path,
                    worktree_branch,
                    id
                ],
            )?;
            if let Some(comment) = comment.as_deref() {
                insert_event(
                    &tx,
                    id,
                    author,
                    author_name.as_deref(),
                    author_slug.as_deref(),
                    ItemEventKind::Comment,
                    comment,
                    now_ms,
                )?;
            }
        } else {
            if current.status == ItemStatus::NeedsYou
                && current.pending_ask.is_some()
                && status == ItemStatus::Waiting
            {
                return Err(ItemError::InvalidInput(
                    "Item waits on the owner's answer and stays needs_you; post a comment instead."
                        .to_string(),
                ));
            }
            tx.execute(
                "UPDATE bot_item SET status = ?1, snoozed_until = ?11, waiting_note = ?2, pending_ask_json = ?3,
                    closed_at = ?4, cancel_reason = ?5, updated_at = ?6,
                    group_id = COALESCE(?7, group_id),
                    worktree_path = COALESCE(?8, worktree_path),
                    worktree_branch = COALESCE(?9, worktree_branch),
                    handoff_to_bot_slug = CASE WHEN ?12 THEN NULL ELSE handoff_to_bot_slug END
                 WHERE id = ?10",
                params![
                    status.as_str(),
                    waiting_note,
                    pending_json,
                    closed_at,
                    cancel_reason,
                    now_ms,
                    group_id,
                    worktree_path,
                    worktree_branch,
                    id,
                    snoozed_until,
                    clear_handoff,
                ],
            )?;
            let body = if status == ItemStatus::Cancelled {
                format!(
                    "{} -> cancelled: {}",
                    current.status.as_str(),
                    cancel_reason.as_deref().unwrap_or("")
                )
            } else if status == ItemStatus::Snoozed {
                format!(
                    "{} -> snoozed / 暂缓至 {}",
                    current.status.as_str(),
                    format_snooze_time(snoozed_until.unwrap_or(now_ms))
                )
            } else {
                format!("{} -> {}", current.status.as_str(), status.as_str())
            };
            insert_event(
                &tx,
                id,
                author,
                author_name.as_deref(),
                author_slug.as_deref(),
                ItemEventKind::Status,
                &body,
                now_ms,
            )?;
            if let Some(ask) = &request.pending_ask {
                insert_event(
                    &tx,
                    id,
                    author,
                    author_name.as_deref(),
                    author_slug.as_deref(),
                    ItemEventKind::Ask,
                    &serde_json::to_string(ask)?,
                    now_ms,
                )?;
            }
            if let Some(comment) = comment.as_deref() {
                insert_event(
                    &tx,
                    id,
                    author,
                    author_name.as_deref(),
                    author_slug.as_deref(),
                    ItemEventKind::Comment,
                    comment,
                    now_ms,
                )?;
            }
            newly_cancelled = status == ItemStatus::Cancelled;
            changed = true;
        }
        tx.commit()?;
        drop(conn);
        let detail = self
            .get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        log::info!(
            "[bots::items] status item={} bot={} {} -> {} author={} snoozed_until={:?}",
            detail.item.id,
            slug,
            current.status.as_str(),
            detail.item.status.as_str(),
            author.as_str(),
            detail.item.snoozed_until
        );
        if newly_cancelled {
            journal::archive_closed(
                &self.bots_root,
                &slug,
                &detail.item,
                ItemStatus::Cancelled,
                now_ms,
            )?;
            crate::bots::worktree_lifecycle::cleanup_after_item_close(&detail.item);
            if author == ItemAuthorKind::Owner {
                crate::bots::dispatch::notify_item_action(
                    &self.bots_root,
                    &slug,
                    id,
                    &detail.item.title,
                    "cancel",
                    cancel_reason.as_deref(),
                    false,
                    now_ms,
                );
            }
            crate::bots::dispatch::notify_item_closed(&slug, id, now_ms);
        } else if reopened || (changed && author == ItemAuthorKind::Owner) {
            let transition = format!(
                "{} -> {}",
                current.status.as_str(),
                detail.item.status.as_str()
            );
            if author == ItemAuthorKind::Owner && detail.item.status != ItemStatus::Snoozed {
                crate::bots::dispatch::notify_item_action(
                    &self.bots_root,
                    &slug,
                    id,
                    &detail.item.title,
                    "set_status",
                    Some(&transition),
                    detail.item.status != ItemStatus::NeedsYou,
                    now_ms,
                );
            }
        } else if comment.is_some() && author == ItemAuthorKind::Owner {
            crate::bots::dispatch::notify_item_action(
                &self.bots_root,
                &slug,
                id,
                &detail.item.title,
                "comment",
                comment.as_deref(),
                detail.item.status != ItemStatus::Snoozed,
                now_ms,
            );
        }
        Ok(detail)
    }

    /// Bind (or clear) the managed worktree attached to an open item.
    pub fn bind_worktree(
        &self,
        slug: &str,
        id: &str,
        worktree_path: Option<&str>,
        worktree_branch: Option<&str>,
        now_ms: i64,
    ) -> Result<crate::bots::items::BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let path = worktree_path
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let branch = worktree_branch
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if let Some(path) = path.as_deref() {
            if path.chars().count() > 4000 {
                return Err(ItemError::InvalidInput(
                    "worktree_path is too long".to_string(),
                ));
            }
        }
        let conn = self.conn()?;
        let existing = live_item(&conn, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        if existing.status.is_closed() {
            return Err(ItemError::Closed(format!(
                "item {id} is closed ({})",
                existing.status.as_str()
            )));
        }
        conn.execute(
            "UPDATE bot_item SET worktree_path = ?1, worktree_branch = ?2, updated_at = ?3
             WHERE id = ?4",
            params![path, branch, now_ms, id],
        )?;
        let detail = self
            .get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        Ok(detail)
    }

    /// Append a comment event.
    pub fn comment(
        &self,
        slug: &str,
        id: &str,
        body: &str,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let body = body.trim();
        if body.is_empty() {
            return Err(ItemError::InvalidInput(
                "a comment needs a body".to_string(),
            ));
        }
        if body.chars().count() > 4000 {
            return Err(ItemError::InvalidInput(
                "a comment is at most 4000 characters".to_string(),
            ));
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        let _ = current;
        let (author_name, author_slug) = self.author_identity(author, &slug);
        insert_event(
            &tx,
            id,
            author,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Comment,
            body,
            now_ms,
        )?;
        tx.execute(
            "UPDATE bot_item SET updated_at = ?1 WHERE id = ?2",
            params![now_ms, id],
        )?;
        tx.commit()?;
        drop(conn);
        log::info!(
            "[bots::items] comment item={id} bot={slug} author={} chars={}",
            author.as_str(),
            body.chars().count()
        );
        if author == ItemAuthorKind::Owner {
            crate::bots::dispatch::notify_item_action(
                &self.bots_root,
                &slug,
                id,
                &current.title,
                "comment",
                Some(body),
                true,
                now_ms,
            );
        }
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Edit an open item's title, description or completion criteria. Closed
    /// items refuse direct edits until reopened as planned/in_progress.
    pub fn update(
        &self,
        slug: &str,
        id: &str,
        request: UpdateItemRequest,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let title = request
            .title
            .as_deref()
            .map(validate_title)
            .transpose()?;
        let done_means = request
            .done_means
            .as_deref()
            .map(|text| validate_optional_text("done_means", text, 500))
            .transpose()?;
        let description = request
            .description
            .as_deref()
            .map(|text| validate_optional_text("description", text, 20_000))
            .transpose()?;
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        if current.status.is_closed() {
            return Err(ItemError::Closed(format!(
                "item {id} is closed ({}); reopen it as planned or in_progress before editing",
                current.status.as_str()
            )));
        }
        tx.execute(
            "UPDATE bot_item SET title = COALESCE(?1, title),
                done_means = COALESCE(?2, done_means),
                description = COALESCE(?3, description),
                updated_at = ?4
             WHERE id = ?5",
            params![title, done_means, description, now_ms, id],
        )?;
        tx.commit()?;
        drop(conn);
        log::info!("[bots::items] updated item={id} bot={slug}");
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Append links to an item and record a `linked` audit event.
    pub fn link(
        &self,
        slug: &str,
        id: &str,
        links: Vec<Value>,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        if links.is_empty() {
            return Err(ItemError::InvalidInput(
                "linking an item needs at least one link".to_string(),
            ));
        }
        validate_links(&links)?;
        let (author_name, author_slug) = self.author_identity(author, &slug);
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        if current.status.is_closed() {
            return Err(ItemError::Closed(format!(
                "item {id} is closed ({}); reopen it before linking resources",
                current.status.as_str()
            )));
        }
        let mut all_links = current.links.clone();
        all_links.extend(links.iter().cloned());
        validate_links(&all_links)?;
        let link_total = all_links.len();
        let links_json = serde_json::to_string(&all_links)?;
        let event_body = serde_json::to_string(&links)?;
        tx.execute(
            "UPDATE bot_item SET links_json = ?1, updated_at = ?2 WHERE id = ?3",
            params![links_json, now_ms, id],
        )?;
        insert_event(
            &tx,
            id,
            author,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Linked,
            &event_body,
            now_ms,
        )?;
        tx.commit()?;
        drop(conn);
        log::info!(
            "[bots::items] linked item={id} bot={slug} author={} links={}",
            author.as_str(),
            link_total
        );
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Answer the pending ask, write an `answer` event and move the item back
    /// to `in_progress`. A parked automation approval linked to this item is
    /// decided (Allow/Deny) and its run resumes.
    ///
    /// A trusted group-chat round-limit escalation item is an action:
    /// Keep going appends a context note carrying the original trigger body
    /// and enqueues only the still-member original targets; Stop closes the
    /// item and records a no-mention system note. Never touches unrelated
    /// queued work, member cursors or a bot's enabled/paused setting. The item
    /// transition, audit events, group note and queue rows commit in one
    /// IMMEDIATE transaction, so a retry or restart can never replay a partial
    /// action. Ordinary items that happen to carry a `bot_group` link keep the
    /// normal answer path, and only an explicit Keep going / Stop choice
    /// triggers the action.
    pub fn answer(
        &self,
        slug: &str,
        id: &str,
        request: AnswerRequest,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        if current.status.is_closed() {
            return Err(ItemError::Closed(format!(
                "item {id} is closed ({})",
                current.status.as_str()
            )));
        }
        if current.status != ItemStatus::NeedsYou {
            return Err(ItemError::InvalidInput(format!(
                "item {id} is not waiting on an answer"
            )));
        }
        let ask = current.pending_ask.as_ref();
        let (answer_text, option_index) = resolve_answer(ask, &request)?;
        let pending_decision = match approval_link(&current.links) {
            Some(link) => Some((link, approval_decision(ask, option_index, &answer_text)?)),
            None => None,
        };

        let escalation_link = trusted_group_escalation(&tx, &current, ask)?;
        let escalation_action = escalation_link.as_ref().and_then(|_| {
            explicit_group_escalation_action(ask, option_index, &answer_text)
        });
        let handled_by_group_action = escalation_action.is_some();
        let mut notify_group: Option<String> = None;
        let mut stopped_item: Option<BotItem> = None;

        match escalation_action {
            Some(GroupEscalationAction::Stop) => {
                let link = escalation_link.as_ref().expect("action came from link");
                if link.group_id.is_empty() {
                    return Err(ItemError::InvalidInput(
                        "this group escalation link is missing its group_id; cannot stop it safely"
                            .to_string(),
                    ));
                }
                let group_exists: i64 = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM bot_group WHERE id = ?1)",
                    params![link.group_id],
                    |row| row.get(0),
                )?;
                if group_exists != 0 {
                    let message_time = next_group_message_time(&tx, &link.group_id, now_ms)?;
                    let body = format!(
                        "Owner stopped group escalation item {id}. This escalation is closed; no further bot wake-ups were scheduled for it."
                    );
                    crate::bots::groups::store::insert_message_raw(
                        &tx,
                        &link.group_id,
                        crate::bots::groups::GroupSenderKind::System,
                        None,
                        &body,
                        &[],
                        Some(id),
                        message_time,
                    )
                    .map_err(|error| ItemError::Db(error.detail()))?;
                    notify_group = Some(link.group_id.clone());
                }
                insert_event(
                    &tx,
                    id,
                    author,
                    None,
                    None,
                    ItemEventKind::Answer,
                    &answer_text,
                    now_ms,
                )?;
                tx.execute(
                    "UPDATE bot_item SET status = ?1, pending_ask_json = NULL, waiting_note = NULL,
                        closed_at = ?2, updated_at = ?2, cancel_reason = ?4 WHERE id = ?3",
                    params![
                        ItemStatus::Cancelled.as_str(),
                        now_ms,
                        id,
                        "Owner stopped group escalation"
                    ],
                )?;
                insert_event(
                    &tx,
                    id,
                    ItemAuthorKind::System,
                    None,
                    None,
                    ItemEventKind::Status,
                    &format!(
                        "{} -> {}",
                        ItemStatus::NeedsYou.as_str(),
                        ItemStatus::Cancelled.as_str()
                    ),
                    now_ms,
                )?;
                let mut closed = current.clone();
                closed.status = ItemStatus::Cancelled;
                closed.pending_ask = None;
                closed.waiting_note = None;
                closed.cancel_reason = Some("Owner stopped group escalation".to_string());
                closed.closed_at = Some(now_ms);
                closed.updated_at = now_ms;
                stopped_item = Some(closed);
            }
            Some(GroupEscalationAction::KeepGoing) => {
                let link = escalation_link.as_ref().expect("action came from link");
                let plan = prepare_group_keep_going(&tx, &current, link)?;
                let message_time = next_group_message_time(&tx, &link.group_id, now_ms)?;
                let body = format!(
                    "{}\n\n[Owner answered group escalation {id}: {}. Continue the group conversation.]",
                    plan.source_body,
                    answer_text.trim()
                );
                let note = crate::bots::groups::store::insert_message_raw(
                    &tx,
                    &link.group_id,
                    crate::bots::groups::GroupSenderKind::System,
                    None,
                    &body,
                    &plan.targets,
                    Some(id),
                    message_time,
                )
                .map_err(|error| ItemError::Db(error.detail()))?;
                for target in &plan.targets {
                    crate::bots::dispatch::store::insert_queue_tx(
                        &tx,
                        crate::bots::dispatch::DispatchKind::Group,
                        &note.id,
                        target,
                        0,
                        message_time,
                    )
                    .map_err(|error| ItemError::Db(error.detail()))?;
                }
                insert_event(
                    &tx,
                    id,
                    author,
                    None,
                    None,
                    ItemEventKind::Answer,
                    &answer_text,
                    now_ms,
                )?;
                tx.execute(
                    "UPDATE bot_item SET status = ?1, pending_ask_json = NULL, waiting_note = NULL,
                        updated_at = ?2 WHERE id = ?3",
                    params![ItemStatus::InProgress.as_str(), now_ms, id],
                )?;
                insert_event(
                    &tx,
                    id,
                    ItemAuthorKind::System,
                    None,
                    None,
                    ItemEventKind::Status,
                    &format!(
                        "{} -> {}",
                        ItemStatus::NeedsYou.as_str(),
                        ItemStatus::InProgress.as_str()
                    ),
                    now_ms,
                )?;
                notify_group = Some(link.group_id.clone());
            }
            None => {
                insert_event(
                    &tx,
                    id,
                    author,
                    None,
                    None,
                    ItemEventKind::Answer,
                    &answer_text,
                    now_ms,
                )?;
                tx.execute(
                    "UPDATE bot_item SET status = ?1, pending_ask_json = NULL, waiting_note = NULL,
                        updated_at = ?2 WHERE id = ?3",
                    params![ItemStatus::InProgress.as_str(), now_ms, id],
                )?;
                insert_event(
                    &tx,
                    id,
                    ItemAuthorKind::System,
                    None,
                    None,
                    ItemEventKind::Status,
                    &format!(
                        "{} -> {}",
                        ItemStatus::NeedsYou.as_str(),
                        ItemStatus::InProgress.as_str()
                    ),
                    now_ms,
                )?;
            }
        }
        tx.commit()?;
        drop(conn);
        log::info!(
            "[bots::items] answered item={id} bot={slug} author={} chars={}",
            author.as_str(),
            answer_text.chars().count()
        );
        // Resolve a parked automation approval outside the item transaction.
        if let Some(((run_id, node_id), approved)) = pending_decision {
            if let Some(service) = crate::automation::service::installed() {
                match crate::automation::model::NodeId::parse(node_id) {
                    Ok(node) => {
                        if let Err(error) = service.decide_approval(
                            &crate::automation::model::RunId::from(run_id),
                            &node,
                            approved,
                        ) {
                            log::warn!(
                                "[bots::items] item {id} answer could not resume automation approval: {error}"
                            );
                        }
                    }
                    Err(error) => {
                        log::warn!("[bots::items] item {id} has an invalid approval node id: {error}");
                    }
                }
            }
        }
        if let Some(closed) = stopped_item {
            crate::bots::worktree_lifecycle::cleanup_after_item_close(&closed);
            crate::bots::dispatch::notify_item_closed(&slug, id, now_ms);
        }
        if let Some(group_id) = notify_group {
            crate::bots::dispatch::notify_group_escalation_answered(&group_id, now_ms);
        }
        if author == ItemAuthorKind::Owner && !handled_by_group_action {
            crate::bots::dispatch::notify_item_action(
                &self.bots_root,
                &slug,
                id,
                &current.title,
                "answer",
                Some(&answer_text),
                true,
                now_ms,
            );
        }
        let detail = self
            .get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        Ok(detail)
    }

    /// Snooze an item until a future epoch-millisecond timestamp. The item
    /// automatically returns to `in_progress` and wakes its bot when due.
    pub fn snooze(
        &self,
        slug: &str,
        id: &str,
        snoozed_until: i64,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        self.set_status(
            slug,
            id,
            SetStatusRequest {
                status: ItemStatus::Snoozed,
                snoozed_until: Some(snoozed_until),
                waiting_note: None,
                pending_ask: None,
                group_id: None,
                worktree_path: None,
                worktree_branch: None,
                cancel_reason: None,
                comment: None,
            },
            author,
            now_ms,
        )
    }

    /// Return every due `snoozed` item to `in_progress`, record a status event
    /// and wake its bot through the installed dispatcher (`[Orca:ITEMS]`).
    pub fn wake_due_snoozed(&self, now_ms: i64) -> Result<Vec<BotItem>, ItemError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let due: Vec<BotItem> = {
            let mut stmt = tx.prepare(
                "SELECT * FROM bot_item
                 WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?1
                 ORDER BY snoozed_until, id",
            )?;
            let rows = stmt.query_map(params![now_ms], read_item)?;
            rows.map(|row| row?).collect::<Result<Vec<_>, _>>()?
        };
        let mut woken = Vec::new();
        for item in due {
            tx.execute(
                "UPDATE bot_item SET status = ?1, snoozed_until = NULL, updated_at = ?2
                 WHERE id = ?3 AND status = 'snoozed'",
                params![ItemStatus::InProgress.as_str(), now_ms, item.id],
            )?;
            insert_event(
                &tx,
                &item.id,
                ItemAuthorKind::System,
                None,
                None,
                ItemEventKind::Status,
                "snoozed -> in_progress / 暂缓到期自动唤醒",
                now_ms,
            )?;
            let mut next = item;
            next.status = ItemStatus::InProgress;
            next.snoozed_until = None;
            next.updated_at = now_ms;
            woken.push(next);
        }
        tx.commit()?;
        drop(conn);
        for item in &woken {
            log::info!(
                "[bots::items] snooze due woke #{} {} bot={} at={}",
                item.number,
                item.id,
                item.bot_slug,
                now_ms
            );
            crate::bots::dispatch::notify_item_action(
                &self.bots_root,
                &item.bot_slug,
                &item.id,
                &item.title,
                "snooze_due",
                Some("暂缓到期，自动恢复执行"),
                true,
                now_ms,
            );
        }
        Ok(woken)
    }

    /// Close an item as done, archive a dated journal line, and return it.
    pub fn done(
        &self,
        slug: &str,
        id: &str,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        self.done_with_session(slug, id, author, now_ms, None)
    }

    /// Close an item as done. `closing_session_id` is the bot's live turn
    /// session when the bot itself closed the item, and must stay alive.
    pub fn done_with_session(
        &self,
        slug: &str,
        id: &str,
        author: ItemAuthorKind,
        now_ms: i64,
        closing_session_id: Option<&str>,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let (author_name, author_slug) = self.author_identity(author, &slug);
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        if current.status.is_closed() {
            return Err(ItemError::Closed(format!(
                "item {id} is closed ({})",
                current.status.as_str()
            )));
        }
        tx.execute(
            "UPDATE bot_item SET status = ?1, snoozed_until = NULL, pending_ask_json = NULL, waiting_note = NULL,
                closed_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![ItemStatus::Done.as_str(), now_ms, id],
        )?;
        let body = format!("{} -> {}", current.status.as_str(), ItemStatus::Done.as_str());
        insert_event(
            &tx,
            id,
            author,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Status,
            &body,
            now_ms,
        )?;
        tx.commit()?;
        drop(conn);
        let mut item = current;
        item.status = ItemStatus::Done;
        item.pending_ask = None;
        item.waiting_note = None;
        item.closed_at = Some(now_ms);
        item.updated_at = now_ms;
        journal::archive_closed(&self.bots_root, &slug, &item, ItemStatus::Done, now_ms)?;
        crate::bots::worktree_lifecycle::cleanup_after_item_close(&item);
        log::info!(
            "[bots::items] closed item={} bot={slug} status=done author={}",
            item.id,
            author.as_str()
        );
        if author == ItemAuthorKind::Owner {
            crate::bots::dispatch::notify_item_action(
                &self.bots_root,
                &slug,
                id,
                &item.title,
                "done",
                None,
                false,
                now_ms,
            );
        }
        crate::bots::dispatch::notify_item_closed_from(
            &slug,
            id,
            now_ms,
            closing_session_id.map(str::to_string),
        );
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Record that a delegated child item was handed back to the upstream
    /// dispatching bot. Exposes `handoff_to_bot_slug` on the child and writes a
    /// comment onto the parent item's timeline when the parent still exists.
    pub fn record_handoff(
        &self,
        slug: &str,
        id: &str,
        to_bot_slug: &str,
        summary: Option<&str>,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let to_bot_slug = to_bot_slug.trim();
        if to_bot_slug.is_empty() {
            return Err(ItemError::InvalidInput(
                "a handoff needs an upstream bot slug".to_string(),
            ));
        }
        let summary = summary
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| validate_optional_text("handoff_summary", text, 2000))
            .transpose()?;
        let (author_name, author_slug) = self.author_identity(author, &slug);
        let to_display_name = self.bot_display_name(to_bot_slug);
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        tx.execute(
            "UPDATE bot_item SET handoff_to_bot_slug = ?1, updated_at = ?2 WHERE id = ?3",
            params![to_bot_slug, now_ms, id],
        )?;
        let handoff_line = match summary.as_deref() {
            Some(summary) => format!("已转交 @{to_display_name}：{summary}"),
            None => format!("已转交 @{to_display_name}"),
        };
        insert_event(
            &tx,
            id,
            author,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Comment,
            &handoff_line,
            now_ms,
        )?;
        if let Some(parent_number) = current.parent_item_id {
            let parent = tx
                .query_row(
                    "SELECT * FROM bot_item WHERE number = ?1",
                    params![parent_number],
                    read_item,
                )
                .optional()?
                .transpose()?;
            if let Some(parent) = parent {
                let parent_line =
                    format!("子事项 #{} {} {handoff_line}", current.number, current.title);
                insert_event(
                    &tx,
                    &parent.id,
                    author,
                    author_name.as_deref(),
                    author_slug.as_deref(),
                    ItemEventKind::Comment,
                    &parent_line,
                    now_ms,
                )?;
                tx.execute(
                    "UPDATE bot_item SET updated_at = ?1 WHERE id = ?2",
                    params![now_ms, parent.id],
                )?;
            }
        }
        tx.commit()?;
        drop(conn);
        log::info!(
            "[bots::items] handoff item={} bot={slug} to={to_bot_slug} parent={:?} author={}",
            current.id,
            current.parent_item_id,
            author.as_str()
        );
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Resolve a bot slug to its readable display name, falling back to slug.
    fn bot_display_name(&self, slug: &str) -> String {
        let app_data = self.bots_root.parent().unwrap_or(&self.bots_root);
        crate::bots::Bots::new(app_data)
            .get(slug)
            .ok()
            .map(|view| view.meta.name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| slug.to_string())
    }

    /// Record a concise receipt comment when a peer bot replies on a mail
    /// linked to an item. The timeline carries the replying bot's display name
    /// and a one-line summary instead of its raw slug.
    pub fn record_bot_reply(
        &self,
        item_id: &str,
        from_slug: &str,
        reply_body: &str,
        now_ms: i64,
    ) -> Result<Option<BotItemDetail>, ItemError> {
        let Some(item) = self.find_item(item_id)? else {
            return Ok(None);
        };
        if item.status.is_closed() {
            return Ok(None);
        }
        let from_slug = from_slug.trim();
        if from_slug.is_empty() {
            return Ok(None);
        }
        let display_name = self.bot_display_name(from_slug);
        let summary = reply_body.split_whitespace().collect::<Vec<_>>().join(" ");
        let summary = if summary.chars().count() > 240 {
            let mut text: String = summary.chars().take(240).collect();
            text.push('…');
            text
        } else {
            summary
        };
        let body = if summary.is_empty() {
            format!("{display_name} 已回复")
        } else {
            format!("{display_name} 已回复：{summary}")
        };
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let (author_name, author_slug) = self.author_identity(ItemAuthorKind::Bot, from_slug);
        insert_event(
            &tx,
            &item.id,
            ItemAuthorKind::Bot,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Comment,
            &body,
            now_ms,
        )?;
        tx.execute(
            "UPDATE bot_item SET updated_at = ?1 WHERE id = ?2",
            params![now_ms, item.id],
        )?;
        tx.commit()?;
        drop(conn);
        log::info!(
            "[bots::items] peer reply receipt item={} bot={} from={from_slug}",
            item.id,
            item.bot_slug
        );
        self.get(&item.bot_slug, &item.id)
    }

    /// Close an item as cancelled.
    pub fn cancel(
        &self,
        slug: &str,
        id: &str,
        author: ItemAuthorKind,
        now_ms: i64,
        note: Option<&str>,
    ) -> Result<BotItemDetail, ItemError> {
        self.cancel_with_session(slug, id, author, now_ms, note, None)
    }

    /// Close an item as cancelled. `closing_session_id` is the bot's live turn
    /// session when the bot itself cancelled the item, and must stay alive.
    pub fn cancel_with_session(
        &self,
        slug: &str,
        id: &str,
        author: ItemAuthorKind,
        now_ms: i64,
        note: Option<&str>,
        closing_session_id: Option<&str>,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
        let note = note
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .ok_or_else(|| {
                ItemError::InvalidInput("cancelling an item needs a non-empty cancelReason".to_string())
            })?;
        let note = validate_optional_text("cancel_reason", note, 2000)?;
        let (author_name, author_slug) = self.author_identity(author, &slug);
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let current = live_item(&tx, &slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))?;
        if current.status.is_closed() {
            return Err(ItemError::Closed(format!(
                "item {id} is closed ({})",
                current.status.as_str()
            )));
        }
        tx.execute(
            "UPDATE bot_item SET status = ?1, snoozed_until = NULL, pending_ask_json = NULL, waiting_note = NULL,
                closed_at = ?2, updated_at = ?2, cancel_reason = ?4 WHERE id = ?3",
            params![ItemStatus::Cancelled.as_str(), now_ms, id, note],
        )?;
        let body = format!("{} -> cancelled: {note}", current.status.as_str());
        insert_event(
            &tx,
            id,
            author,
            author_name.as_deref(),
            author_slug.as_deref(),
            ItemEventKind::Status,
            &body,
            now_ms,
        )?;
        tx.commit()?;
        drop(conn);
        let mut closed = current.clone();
        closed.status = ItemStatus::Cancelled;
        closed.pending_ask = None;
        closed.waiting_note = None;
        closed.cancel_reason = Some(note.clone());
        closed.closed_at = Some(now_ms);
        closed.updated_at = now_ms;
        journal::archive_closed(
            &self.bots_root,
            &slug,
            &closed,
            ItemStatus::Cancelled,
            now_ms,
        )?;
        crate::bots::worktree_lifecycle::cleanup_after_item_close(&closed);
        log::info!(
            "[bots::items] closed item={} bot={slug} status=cancelled author={}",
            closed.id,
            author.as_str()
        );
        if author == ItemAuthorKind::Owner {
            crate::bots::dispatch::notify_item_action(
                &self.bots_root,
                &slug,
                id,
                &closed.title,
                "cancel",
                Some(note.as_str()),
                false,
                now_ms,
            );
        }
        crate::bots::dispatch::notify_item_closed_from(
            &slug,
            id,
            now_ms,
            closing_session_id.map(str::to_string),
        );
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }
}

fn migrate(db: &Connection) -> Result<(), ItemError> {
    let version: usize = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= MIGRATIONS.len() {
        return Ok(());
    }
    db.execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| -> Result<(), ItemError> {
        let version: usize = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        for (index, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            let target = index + 1;
            db.execute_batch(sql)?;
            db.pragma_update(None, "user_version", target)?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            db.execute_batch("COMMIT")?;
            Ok(())
        }
        Err(error) => {
            let _ = db.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn live_item(conn: &Connection, slug: &str, id: &str) -> Result<Option<BotItem>, ItemError> {
    conn.query_row(
        "SELECT * FROM bot_item WHERE id = ?1 AND bot_slug = ?2",
        params![id, slug],
        read_item,
    )
    .optional()?
    .transpose()
}

fn events_for(conn: &Connection, item_id: &str) -> Result<Vec<BotItemEvent>, ItemError> {
    let mut stmt = conn.prepare(
        "SELECT * FROM bot_item_event WHERE item_id = ?1 ORDER BY created_at, rowid",
    )?;
    let rows = stmt.query_map(params![item_id], read_event)?;
    rows.map(|row| row?).collect()
}

#[allow(clippy::too_many_arguments)]
fn insert_event(
    conn: &Connection,
    item_id: &str,
    author: ItemAuthorKind,
    author_name: Option<&str>,
    author_slug: Option<&str>,
    kind: ItemEventKind,
    body: &str,
    now_ms: i64,
) -> Result<(), ItemError> {
    conn.execute(
        "INSERT INTO bot_item_event
         (id, item_id, author_kind, author_name, author_slug, kind, body, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            new_id(),
            item_id,
            author.as_str(),
            author_name,
            author_slug,
            kind.as_str(),
            body,
            now_ms
        ],
    )?;
    Ok(())
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn validate_title(title: &str) -> Result<String, ItemError> {
    let title = title.trim();
    if title.is_empty() {
        return Err(ItemError::InvalidInput(
            "an item needs a title".to_string(),
        ));
    }
    if title.chars().count() > 200 {
        return Err(ItemError::InvalidInput(
            "an item title is at most 200 characters".to_string(),
        ));
    }
    Ok(title.to_string())
}

fn validate_optional_text(field: &str, text: &str, max: usize) -> Result<String, ItemError> {
    let text = text.trim();
    if text.chars().count() > max {
        return Err(ItemError::InvalidInput(format!(
            "{field} is at most {max} characters"
        )));
    }
    Ok(text.to_string())
}

/// Human-readable local `YYYY-MM-DD HH:mm` for a snooze deadline/event.
fn format_snooze_time(timestamp_ms: i64) -> String {
    chrono::Local
        .timestamp_millis_opt(timestamp_ms)
        .single()
        .map(|time| time.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| timestamp_ms.to_string())
}

fn validate_links(links: &[Value]) -> Result<(), ItemError> {
    if links.len() > 50 {
        return Err(ItemError::InvalidInput(
            "an item has at most 50 links".to_string(),
        ));
    }
    Ok(())
}

fn resolve_answer(
    ask: Option<&ItemAsk>,
    request: &AnswerRequest,
) -> Result<(String, Option<u32>), ItemError> {
    if let Some(index) = request.option_index {
        let Some(ask) = ask else {
            return Err(ItemError::InvalidInput(
                "this item has no options to pick from".to_string(),
            ));
        };
        let option = ask
            .options
            .get(index as usize)
            .ok_or_else(|| ItemError::InvalidInput("option_index is out of range".to_string()))?;
        return Ok((option.clone(), Some(index)));
    }
    let answer = request.answer.trim();
    if answer.is_empty() {
        return Err(ItemError::InvalidInput(
            "an answer needs text or an option_index".to_string(),
        ));
    }
    if answer.chars().count() > 2000 {
        return Err(ItemError::InvalidInput(
            "an answer is at most 2000 characters".to_string(),
        ));
    }
    if let Some(ask) = ask {
        if let Some(index) = ask.options.iter().position(|option| option == answer) {
            return Ok((answer.to_string(), Some(index as u32)));
        }
    }
    Ok((answer.to_string(), None))
}

fn approval_link(links: &[Value]) -> Option<(String, String)> {
    for link in links {
        if link.get("kind").and_then(Value::as_str) != Some("automation_approval") {
            continue;
        }
        let run_id = link.get("run_id").and_then(Value::as_str)?;
        let node_id = link.get("node_id").and_then(Value::as_str)?;
        return Some((run_id.to_string(), node_id.to_string()));
    }
    None
}

fn approval_decision(
    ask: Option<&ItemAsk>,
    option_index: Option<u32>,
    answer: &str,
) -> Result<bool, ItemError> {
    if let Some(index) = option_index {
        if let Some(ask) = ask {
            if let Some(option) = ask.options.get(index as usize) {
                if let Some(decision) = parse_decision_word(option) {
                    return Ok(decision);
                }
            }
        }
        return Ok(index == 0);
    }
    parse_decision_word(answer).ok_or_else(|| {
        ItemError::InvalidInput(
            "answer an approval with Allow or Deny (or choose an option)".to_string(),
        )
    })
}

struct GroupEscalationLink {
    group_id: String,
    source_message_id: Option<String>,
    targets: Option<Vec<String>>,
    marked_round_limit: bool,
}

struct KeepGoingPlan {
    targets: Vec<String>,
    source_body: String,
}

enum GroupEscalationAction {
    KeepGoing,
    Stop,
}

fn group_escalation_link(links: &[Value]) -> Option<GroupEscalationLink> {
    let link = links.iter().find(|link| {
        link.get("kind").and_then(Value::as_str) == Some("bot_group")
    })?;
    let group_id = link
        .get("group_id")
        .or_else(|| link.get("groupId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let source_message_id = link
        .get("source_message_id")
        .or_else(|| link.get("sourceMessageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let targets = link
        .get("targets")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .map(|item| item.as_str().map(str::to_string))
                .collect::<Option<Vec<_>>>()
        });
    let marked_round_limit = link
        .get("escalation")
        .and_then(Value::as_str)
        == Some("group_round_limit");
    Some(GroupEscalationLink {
        group_id,
        source_message_id,
        targets,
        marked_round_limit,
    })
}

/// Keep an escalation answer note after every existing message in the group
/// even if the caller's clock moved backwards or a test uses a small timestamp;
/// the member cursors still point at the escalation note and must see the new
/// answer note in their incremental feed.
fn next_group_message_time(
    tx: &Connection,
    group_id: &str,
    now_ms: i64,
) -> Result<i64, ItemError> {
    let latest: Option<i64> = tx.query_row(
        "SELECT MAX(created_at) FROM bot_group_message WHERE group_id = ?1",
        params![group_id],
        |row| row.get(0),
    )?;
    Ok(latest
        .map(|latest| now_ms.max(latest.saturating_add(1)))
        .unwrap_or(now_ms))
}

fn option_action(text: &str) -> Option<GroupEscalationAction> {
    match text.trim().to_ascii_lowercase().as_str() {
        "keep going" | "continue" | "继续" => Some(GroupEscalationAction::KeepGoing),
        "stop" | "stop thread" | "停止" => Some(GroupEscalationAction::Stop),
        _ => None,
    }
}

fn ask_has_round_limit_options(ask: &ItemAsk) -> bool {
    let keep = ask
        .options
        .iter()
        .any(|option| matches!(option_action(option), Some(GroupEscalationAction::KeepGoing)));
    let stop = ask
        .options
        .iter()
        .any(|option| matches!(option_action(option), Some(GroupEscalationAction::Stop)));
    keep && stop
}

/// Only a system-created immediate round-limit item with the explicit Keep
/// going / Stop choices may run group side effects. Ordinary items that carry
/// a `bot_group` link (or a link with missing evidence) stay on the normal
/// answer path. Older real escalation items are still recognizable by the
/// system-created question text, and their missing evidence is then refused
/// instead of guessed.
fn trusted_group_escalation(
    tx: &Connection,
    item: &BotItem,
    ask: Option<&ItemAsk>,
) -> Result<Option<GroupEscalationLink>, ItemError> {
    let Some(link) = group_escalation_link(&item.links) else {
        return Ok(None);
    };
    let created_by_system: i64 = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_item_event
                       WHERE item_id = ?1
                         AND ((kind = 'created' AND body = 'created'
                               AND author_kind = 'system')
                           OR (kind = 'status' AND body = 'created'
                               AND author_kind = 'system')))",
        params![item.id],
        |row| row.get(0),
    )?;
    if created_by_system == 0 {
        return Ok(None);
    }
    let Some(ask) = ask else {
        return Ok(None);
    };
    if !ask_has_round_limit_options(ask) {
        return Ok(None);
    }
    let question = ask.question.to_ascii_lowercase();
    let legacy_round_limit =
        question.contains("consecutive bot replies") && question.contains("continue the group or stop");
    if link.marked_round_limit || legacy_round_limit {
        Ok(Some(link))
    } else {
        Ok(None)
    }
}

/// An action requires an explicit Keep going / Stop choice (option index or an
/// answer equal to one of the ask's options ignoring case). Arbitrary free
/// text never acts as "continue".
fn explicit_group_escalation_action(
    ask: Option<&ItemAsk>,
    option_index: Option<u32>,
    answer_text: &str,
) -> Option<GroupEscalationAction> {
    let ask = ask?;
    let chosen = if let Some(index) = option_index {
        ask.options.get(index as usize)
    } else {
        let answer = answer_text.trim();
        ask.options
            .iter()
            .find(|option| option.trim().eq_ignore_ascii_case(answer))
    }?;
    option_action(chosen)
}

/// Validate that a group escalation item carries explicit source/target
/// evidence, then narrow the stored targets to members that are still in the
/// group and fetch the exact trigger body for the resumed context. Missing
/// evidence is refused instead of inferred from group history.
fn prepare_group_keep_going(
    tx: &Connection,
    item: &BotItem,
    link: &GroupEscalationLink,
) -> Result<KeepGoingPlan, ItemError> {
    if link.group_id.is_empty() {
        return Err(ItemError::InvalidInput(
            "this group escalation link is missing its group_id; cannot resume it safely"
                .to_string(),
        ));
    }
    if let Some(item_group) = item.group_id.as_deref() {
        if item_group != link.group_id {
            return Err(ItemError::InvalidInput(
                "this group escalation link no longer matches the item's group; refusing to guess"
                    .to_string(),
            ));
        }
    }
    let group_exists: i64 = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_group WHERE id = ?1)",
        params![link.group_id],
        |row| row.get(0),
    )?;
    if group_exists == 0 {
        return Err(ItemError::InvalidInput(format!(
            "group {} no longer exists; cannot resume this escalation",
            link.group_id
        )));
    }
    let Some(source_message_id) = link.source_message_id.as_deref() else {
        return Err(ItemError::InvalidInput(
            "this group escalation link is missing its trigger message; refusing to guess which targets to wake"
                .to_string(),
        ));
    };
    let source: Option<(String, String)> = tx
        .query_row(
            "SELECT group_id, body FROM bot_group_message WHERE id = ?1",
            params![source_message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (source_body, source_group) = match source {
        Some((group_id, body)) if group_id == link.group_id => (body, group_id),
        _ => {
            return Err(ItemError::InvalidInput(
                "the trigger message for this group escalation is missing or belongs to another group; refusing to guess"
                    .to_string(),
            ));
        }
    };
    debug_assert_eq!(source_group, link.group_id);
    let Some(raw_targets) = link.targets.as_ref() else {
        return Err(ItemError::InvalidInput(
            "this group escalation link is missing its original target list; refusing to guess whom to wake"
                .to_string(),
        ));
    };
    let mut valid = Vec::new();
    for raw in raw_targets {
        let target = raw.trim().trim_start_matches('@');
        if target.is_empty() || valid.iter().any(|existing| existing == target) {
            continue;
        }
        let is_member: i64 = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM bot_group_member WHERE group_id = ?1 AND bot_slug = ?2)",
            params![link.group_id, target],
            |row| row.get(0),
        )?;
        if is_member != 0 {
            valid.push(target.to_string());
        }
    }
    Ok(KeepGoingPlan {
        targets: valid,
        source_body,
    })
}

fn parse_decision_word(text: &str) -> Option<bool> {
    let normalized = text.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "allow" | "approve" | "approved" | "yes" | "ok" | "允许" | "同意" | "批准" => Some(true),
        "deny" | "reject" | "rejected" | "no" | "拒绝" | "不允许" | "不同意" => Some(false),
        _ => None,
    }
}

fn read_item(row: &Row<'_>) -> rusqlite::Result<Result<BotItem, ItemError>> {
    let id: String = row.get("id")?;
    let number: Option<i64> = row.get("number").unwrap_or(None);
    let bot_slug: String = row.get("bot_slug")?;
    let title: String = row.get("title")?;
    let done_means: String = row.get("done_means")?;
    let description: String = row.get("description")?;
    let status: String = row.get("status")?;
    let snoozed_until: Option<i64> = row.get("snoozed_until").unwrap_or(None);
    let waiting_note: Option<String> = row.get("waiting_note")?;
    let pending_ask_json: Option<String> = row.get("pending_ask_json")?;
    let links_json: String = row.get("links_json")?;
    let session_id: Option<String> = row.get("session_id").unwrap_or(None);
    let session_title: Option<String> = row.get("session_title").unwrap_or(None);
    let cancel_reason: Option<String> = row.get("cancel_reason").unwrap_or(None);
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    let closed_at: Option<i64> = row.get("closed_at")?;
    let group_id: Option<String> = row.get("group_id")?;
    let parent_item_id: Option<i64> = row.get("parent_item_id")?;
    let locked_bot_slug: Option<String> = row.get("locked_bot_slug")?;
    let handoff_to_bot_slug: Option<String> = row.get("handoff_to_bot_slug").unwrap_or(None);
    let worktree_path: Option<String> = row.get("worktree_path")?;
    let worktree_branch: Option<String> = row.get("worktree_branch")?;
    Ok((|| {
        let status = ItemStatus::parse(&status)?;
        let pending_ask = pending_ask_json
            .map(|text| serde_json::from_str::<ItemAsk>(&text))
            .transpose()?;
        let links = serde_json::from_str::<Vec<Value>>(&links_json)?;
        Ok(BotItem {
            id,
            number: number.unwrap_or(0),
            bot_slug,
            title,
            done_means,
            description,
            status,
            snoozed_until,
            waiting_note,
            pending_ask,
            links,
            session_id,
            session_title,
            cancel_reason,
            created_at,
            updated_at,
            closed_at,
            group_id,
            parent_item_id,
            locked_bot_slug,
            handoff_to_bot_slug,
            worktree_path,
            worktree_branch,
        })
    })())
}

fn read_event(row: &Row<'_>) -> rusqlite::Result<Result<BotItemEvent, ItemError>> {
    let id: String = row.get("id")?;
    let item_id: String = row.get("item_id")?;
    let author_kind: String = row.get("author_kind")?;
    let author_name: Option<String> = row.get("author_name").unwrap_or(None);
    let author_slug: Option<String> = row.get("author_slug").unwrap_or(None);
    let kind: String = row.get("kind")?;
    let body: String = row.get("body")?;
    let created_at: i64 = row.get("created_at")?;
    Ok((|| {
        Ok(BotItemEvent {
            id,
            item_id,
            author_kind: ItemAuthorKind::parse(&author_kind)?,
            author_name,
            author_slug,
            kind: ItemEventKind::parse(&kind)?,
            body,
            created_at,
        })
    })())
}

