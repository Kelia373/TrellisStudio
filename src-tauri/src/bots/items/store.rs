//! SQLite persistence for bot items and their event stream.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;

use super::journal;
use super::types::{
    AnswerRequest, BotItem, BotItemDetail, BotItemEvent, CreateItemRequest, ItemAsk,
    ItemAuthorKind, ItemError, ItemEventKind, ItemStatus, SetStatusRequest,
};

pub const DB_FILE_NAME: &str = "bot_items.sqlite";

/// Append-only schema migrations, one per `user_version`.
const MIGRATIONS: &[&str] = &[r#"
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
        let worktree_path = request
            .worktree_path
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let worktree_branch = request
            .worktree_branch
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO bot_item (id, bot_slug, title, done_means, description, status,
                waiting_note, pending_ask_json, links_json, group_id, worktree_path,
                worktree_branch, created_at, updated_at, closed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13, ?14)",
            params![
                id,
                slug,
                title,
                done_means,
                description,
                status.as_str(),
                waiting_note,
                pending_json,
                links_json,
                group_id,
                worktree_path,
                worktree_branch,
                now_ms,
                closed_at,
            ],
        )?;
        insert_event(
            &tx,
            &id,
            author,
            ItemEventKind::Status,
            "created",
            now_ms,
        )?;
        if let Some(ask) = &pending_ask {
            let body = serde_json::to_string(ask)?;
            insert_event(&tx, &id, author, ItemEventKind::Ask, &body, now_ms)?;
        }
        tx.commit()?;
        drop(conn);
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
        rows.map(|row| row?).collect()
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

    /// Change item status following the small state machine: closed items are
    /// immutable; open items may move to any open state, done or cancelled.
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
        if status.is_closed() {
            return Err(ItemError::InvalidInput(
                "use the done or cancel action to close an item".to_string(),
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
        let closed_at = status.is_closed().then_some(now_ms);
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
        if current.status == status && request.pending_ask.is_none() {
            // Idempotent status write still refreshes waiting note and optional binding.
            tx.execute(
                "UPDATE bot_item SET waiting_note = ?1, updated_at = ?2,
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
        } else {
            tx.execute(
                "UPDATE bot_item SET status = ?1, waiting_note = ?2, pending_ask_json = ?3,
                    closed_at = ?4, updated_at = ?5,
                    group_id = COALESCE(?6, group_id),
                    worktree_path = COALESCE(?7, worktree_path),
                    worktree_branch = COALESCE(?8, worktree_branch)
                 WHERE id = ?9",
                params![
                    status.as_str(),
                    waiting_note,
                    pending_json,
                    closed_at,
                    now_ms,
                    group_id,
                    worktree_path,
                    worktree_branch,
                    id
                ],
            )?;
            let body = format!("{} -> {}", current.status.as_str(), status.as_str());
            insert_event(&tx, id, author, ItemEventKind::Status, &body, now_ms)?;
            if let Some(ask) = &request.pending_ask {
                insert_event(
                    &tx,
                    id,
                    author,
                    ItemEventKind::Ask,
                    &serde_json::to_string(ask)?,
                    now_ms,
                )?;
            }
        }
        tx.commit()?;
        drop(conn);
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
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
        insert_event(&tx, id, author, ItemEventKind::Comment, body, now_ms)?;
        tx.execute(
            "UPDATE bot_item SET updated_at = ?1 WHERE id = ?2",
            params![now_ms, id],
        )?;
        tx.commit()?;
        drop(conn);
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Answer the pending ask, write an `answer` event and move the item back
    /// to `in_progress`. A parked automation approval linked to this item is
    /// decided (Allow/Deny) and its run resumes.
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
        let tx = conn.transaction()?;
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
        insert_event(
            &tx,
            id,
            author,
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
            ItemEventKind::Status,
            &format!(
                "{} -> {}",
                ItemStatus::NeedsYou.as_str(),
                ItemStatus::InProgress.as_str()
            ),
            now_ms,
        )?;
        tx.commit()?;
        drop(conn);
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
                                "[bots] item {id} answer could not resume automation approval: {error}"
                            );
                        }
                    }
                    Err(error) => {
                        log::warn!("[bots] item {id} has an invalid approval node id: {error}");
                    }
                }
            }
        }
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
    }

    /// Close an item as done, archive a dated journal line, and return it.
    pub fn done(
        &self,
        slug: &str,
        id: &str,
        author: ItemAuthorKind,
        now_ms: i64,
    ) -> Result<BotItemDetail, ItemError> {
        let slug = self.ensure_bot(slug)?;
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
            "UPDATE bot_item SET status = ?1, pending_ask_json = NULL, waiting_note = NULL,
                closed_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![ItemStatus::Done.as_str(), now_ms, id],
        )?;
        let body = format!("{} -> {}", current.status.as_str(), ItemStatus::Done.as_str());
        insert_event(&tx, id, author, ItemEventKind::Status, &body, now_ms)?;
        tx.commit()?;
        drop(conn);
        let mut item = current;
        item.status = ItemStatus::Done;
        item.pending_ask = None;
        item.waiting_note = None;
        item.closed_at = Some(now_ms);
        item.updated_at = now_ms;
        journal::archive_done(&self.bots_root, &slug, &item, now_ms)?;
        crate::bots::worktree_lifecycle::cleanup_after_item_close(&item);
        crate::bots::dispatch::notify_item_closed(&slug, id, now_ms);
        self.get(&slug, id)?
            .ok_or_else(|| ItemError::NotFound(format!("no item {id}")))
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
        let slug = self.ensure_bot(slug)?;
        let note = note
            .map(|text| validate_optional_text("cancel_note", text, 2000))
            .transpose()?;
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
            "UPDATE bot_item SET status = ?1, pending_ask_json = NULL, waiting_note = NULL,
                closed_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![ItemStatus::Cancelled.as_str(), now_ms, id],
        )?;
        let body = note
            .filter(|text| !text.is_empty())
            .map(|text| format!("{} -> cancelled: {text}", current.status.as_str()))
            .unwrap_or_else(|| {
                format!("{} -> {}", current.status.as_str(), ItemStatus::Cancelled.as_str())
            });
        insert_event(&tx, id, author, ItemEventKind::Status, &body, now_ms)?;
        tx.commit()?;
        drop(conn);
        crate::bots::worktree_lifecycle::cleanup_after_item_close(&current);
        crate::bots::dispatch::notify_item_closed(&slug, id, now_ms);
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

fn insert_event(
    conn: &Connection,
    item_id: &str,
    author: ItemAuthorKind,
    kind: ItemEventKind,
    body: &str,
    now_ms: i64,
) -> Result<(), ItemError> {
    conn.execute(
        "INSERT INTO bot_item_event (id, item_id, author_kind, kind, body, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            new_id(),
            item_id,
            author.as_str(),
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
    let bot_slug: String = row.get("bot_slug")?;
    let title: String = row.get("title")?;
    let done_means: String = row.get("done_means")?;
    let description: String = row.get("description")?;
    let status: String = row.get("status")?;
    let waiting_note: Option<String> = row.get("waiting_note")?;
    let pending_ask_json: Option<String> = row.get("pending_ask_json")?;
    let links_json: String = row.get("links_json")?;
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    let closed_at: Option<i64> = row.get("closed_at")?;
    let group_id: Option<String> = row.get("group_id")?;
    let parent_item_id: Option<i64> = row.get("parent_item_id")?;
    let locked_bot_slug: Option<String> = row.get("locked_bot_slug")?;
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
            bot_slug,
            title,
            done_means,
            description,
            status,
            waiting_note,
            pending_ask,
            links,
            created_at,
            updated_at,
            closed_at,
            group_id,
            parent_item_id,
            locked_bot_slug,
            worktree_path,
            worktree_branch,
        })
    })())
}

fn read_event(row: &Row<'_>) -> rusqlite::Result<Result<BotItemEvent, ItemError>> {
    let id: String = row.get("id")?;
    let item_id: String = row.get("item_id")?;
    let author_kind: String = row.get("author_kind")?;
    let kind: String = row.get("kind")?;
    let body: String = row.get("body")?;
    let created_at: i64 = row.get("created_at")?;
    Ok((|| {
        Ok(BotItemEvent {
            id,
            item_id,
            author_kind: ItemAuthorKind::parse(&author_kind)?,
            kind: ItemEventKind::parse(&kind)?,
            body,
            created_at,
        })
    })())
}

