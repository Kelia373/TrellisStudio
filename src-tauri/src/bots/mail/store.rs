//! SQLite persistence for peer-to-peer bot mail.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;
use uuid::Uuid;

use super::types::{
    BotMail, BotMailThread, MailError, MailFilter, MailMessageType, MailStatus, SendMailRequest,
    MAX_MAIL_BODY_CHARS,
};
use crate::bots::dispatch::store::insert_queue_tx;
use crate::bots::dispatch::DispatchKind;
use crate::bots::items::{open_shared_db, open_shared_in_memory};

/// A mail store bound to one app-data directory.
pub struct MailStore {
    db: Mutex<Connection>,
    bots_root: PathBuf,
}

/// Parameters for a host-authored system reply (reply or NACK).
pub struct NewSystemMail<'a> {
    pub from_bot_slug: &'a str,
    pub original_id: &'a str,
    pub msg_type: MailMessageType,
    pub body: &'a str,
    pub status: MailStatus,
    /// Session in which `from_bot_slug` authored this reply/receipt (its
    /// current chat or home chat). Stored so a later response can be routed
    /// back to that bot's session instead of opening a fresh task chat.
    pub origin_session_id: Option<&'a str>,
}

/// Fully validated/normalized bot_send input, ready for one DB transaction.
struct PreparedSend {
    from_slug: String,
    to_slug: String,
    msg_type: MailMessageType,
    subject: String,
    body: String,
    item_id: Option<String>,
    thread_id: Option<String>,
    worktree_path: Option<String>,
    diff_only: bool,
    target_chat_mode: Option<String>,
    target_session_id: Option<String>,
    request_id: Option<String>,
    fingerprint: Option<String>,
}

/// Result of the atomic bot_send path used by dispatch. `replayed` means the
/// existing mail/result was returned without writing a new mail or wake row.
pub(crate) struct AtomicMailSubmission {
    pub mail: BotMail,
    pub queued: bool,
    pub escalated_item_id: Option<String>,
    pub replayed: bool,
}

struct ExistingRequest {
    mail: BotMail,
    fingerprint: Option<String>,
    queued: bool,
    escalated_item_id: Option<String>,
}

#[derive(Serialize)]
struct SendFingerprint<'a> {
    to_bot_slug: &'a str,
    msg_type: &'a str,
    subject: &'a str,
    body: &'a str,
    item_id: Option<&'a str>,
    thread_id: Option<&'a str>,
    worktree_path: Option<&'a str>,
    diff_only: bool,
    target_chat_mode: Option<&'a str>,
    target_session_id: Option<&'a str>,
}

fn parse_chat_target(
    chat: Option<String>,
) -> Result<(Option<String>, Option<String>), MailError> {
    let Some(chat) = normalize_optional(chat) else {
        return Ok((None, None));
    };
    if chat.chars().any(char::is_control) {
        return Err(MailError::InvalidInput(
            "bot_send chat cannot contain control characters".to_string(),
        ));
    }
    match chat.as_str() {
        "home" => Ok((Some("home".to_string()), None)),
        "new" => Ok((Some("new".to_string()), None)),
        session_id => Ok((Some("session".to_string()), Some(session_id.to_string()))),
    }
}

impl MailStore {
    pub fn open(app_data: &Path) -> Result<Self, MailError> {
        let db = open_shared_db(app_data)?;
        Ok(Self {
            db: Mutex::new(db),
            bots_root: app_data.join(crate::bots::BOTS_DIR),
        })
    }

    pub fn open_in_memory(app_data: &Path) -> Result<Self, MailError> {
        let db = open_shared_in_memory()?;
        Ok(Self {
            db: Mutex::new(db),
            bots_root: app_data.join(crate::bots::BOTS_DIR),
        })
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>, MailError> {
        self.db
            .lock()
            .map_err(|_| MailError::Db("bot mail store lock poisoned".to_string()))
    }

    fn ensure_bot(&self, slug: &str) -> Result<String, MailError> {
        let slug = crate::bots::BotSlug::parse(slug.trim())
            .map_err(|error| MailError::InvalidInput(error.to_string()))?;
        let slug = slug.to_string();
        if !self.bots_root.join(&slug).is_dir() {
            return Err(MailError::NotFound(format!("no bot named {slug}")));
        }
        Ok(slug)
    }

    /// Create a bot-authored peer mail. Thread hop count and item linkage are
    /// inherited from the thread when not supplied. When `request_id` is set,
    /// the same sender + id + content returns the original row; reusing the id
    /// for different content is rejected.
    pub fn create_from_bot(
        &self,
        from_slug: &str,
        request: SendMailRequest,
        now_ms: i64,
    ) -> Result<BotMail, MailError> {
        let prepared = self.prepare_send(from_slug, request)?;
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(request_id) = prepared.request_id.as_deref() {
            if let Some(existing) =
                find_existing_request(&tx, &prepared.from_slug, request_id)?
            {
                check_request_fingerprint(&existing, &prepared, request_id)?;
                return Ok(existing.mail);
            }
        }
        let (mail, _queued) = insert_prepared_tx(&tx, &prepared, now_ms, None, None)?;
        tx.commit()?;
        Ok(mail)
    }

    /// Validate and normalize one bot_send request before opening the shared
    /// transaction. Bot directories are checked here so a bad target never
    /// reaches the database.
    fn prepare_send(
        &self,
        from_slug: &str,
        request: SendMailRequest,
    ) -> Result<PreparedSend, MailError> {
        let from_slug = self.ensure_bot(from_slug)?;
        let to_slug = self.ensure_bot(&request.to_bot_slug)?;
        if !request.msg_type.is_bot_initiated() {
            return Err(MailError::InvalidInput(
                "bot_send accepts handoff, question or status".to_string(),
            ));
        }
        let subject = request.subject.trim();
        if subject.is_empty() {
            return Err(MailError::InvalidInput(
                "a mail needs a subject".to_string(),
            ));
        }
        if subject.chars().count() > 200 {
            return Err(MailError::InvalidInput(
                "a mail subject is at most 200 characters".to_string(),
            ));
        }
        let body = validate_body(&request.body)?;
        let item_id = normalize_optional(request.item_id);
        let thread_id = normalize_optional(request.thread_id);
        let worktree_path = normalize_optional(request.worktree_path);
        let (target_chat_mode, target_session_id) = parse_chat_target(request.chat)?;
        let request_id = normalize_request_id(request.request_id)?;
        let fingerprint = request_id.as_ref().map(|_| {
            serde_json::to_string(&SendFingerprint {
                to_bot_slug: &to_slug,
                msg_type: request.msg_type.as_str(),
                subject,
                body: &body,
                item_id: item_id.as_deref(),
                thread_id: thread_id.as_deref(),
                worktree_path: worktree_path.as_deref(),
                diff_only: request.diff_only,
                target_chat_mode: target_chat_mode.as_deref(),
                target_session_id: target_session_id.as_deref(),
            })
        })
        .transpose()?;
        Ok(PreparedSend {
            from_slug,
            to_slug,
            msg_type: request.msg_type,
            subject: subject.to_string(),
            body,
            item_id,
            thread_id,
            worktree_path,
            diff_only: request.diff_only,
            target_chat_mode,
            target_session_id,
            request_id,
            fingerprint,
        })
    }

    /// Atomic bot_send path for `BotDispatch`: idempotency lookup/create,
    /// mail row and wake row (or hop-ceiling NACK) commit in one IMMEDIATE
    /// transaction. Replays return the stored original result without adding
    /// a mail or queue row.
    pub(crate) fn submit_from_bot_atomic(
        &self,
        from_slug: &str,
        request: SendMailRequest,
        now_ms: i64,
        max_hops: u32,
        origin_session_id: Option<&str>,
    ) -> Result<AtomicMailSubmission, MailError> {
        let prepared = self.prepare_send(from_slug, request)?;
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(request_id) = prepared.request_id.as_deref() {
            if let Some(existing) =
                find_existing_request(&tx, &prepared.from_slug, request_id)?
            {
                check_request_fingerprint(&existing, &prepared, request_id)?;
                let mut mail = existing.mail;
                mail.status = if existing.queued {
                    MailStatus::Queued
                } else {
                    MailStatus::Nacked
                };
                return Ok(AtomicMailSubmission {
                    mail,
                    queued: existing.queued,
                    escalated_item_id: existing.escalated_item_id,
                    replayed: true,
                });
            }
        }
        let (mail, queued) =
            insert_prepared_tx(&tx, &prepared, now_ms, Some(max_hops), origin_session_id)?;
        tx.commit()?;
        Ok(AtomicMailSubmission {
            mail,
            queued,
            escalated_item_id: None,
            replayed: false,
        })
    }

    /// Persist the fuse item id on the original submission row so an
    /// idempotent replay returns the same original result after restart.
    pub(crate) fn set_submission_escalated_item_id(
        &self,
        mail_id: &str,
        item_id: &str,
    ) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_mail SET submission_escalated_item_id = ?1 WHERE id = ?2",
            params![item_id, mail_id],
        )?;
        Ok(())
    }

    /// Insert a host-authored or bot-authored reply/NACK against an existing
    /// mail and update the original's status.
    pub fn insert_system_mail(
        &self,
        mail: NewSystemMail<'_>,
        now_ms: i64,
    ) -> Result<BotMail, MailError> {
        let from_slug = self.ensure_bot(mail.from_bot_slug)?;
        let body = validate_body(mail.body)?;
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let original = tx
            .query_row(
                "SELECT * FROM bot_mail WHERE id = ?1",
                params![mail.original_id],
                read_mail,
            )
            .optional()?
            .transpose()?
            .ok_or_else(|| MailError::NotFound(format!("no mail {}", mail.original_id)))?;
        if original.to_bot_slug != from_slug {
            return Err(MailError::Forbidden(format!(
                "bot {from_slug} is not the recipient of mail {}",
                original.id
            )));
        }
        let max_hop: i64 = tx.query_row(
            "SELECT COALESCE(MAX(hop_count), 0) FROM bot_mail WHERE thread_id = ?1",
            params![original.thread_id],
            |row| row.get(0),
        )?;
        // A NACK is a terminal one-way receipt: it must not consume the
        // thread's collaboration hop budget (otherwise system notices exhaust
        // max_hops by themselves). Real replies still count as one hop.
        let hop_count = match mail.msg_type {
            MailMessageType::Nack => original.hop_count,
            _ => max_hop as u32 + 1,
        };
        let origin_session_id = normalize_optional(
            mail.origin_session_id.map(str::to_string),
        )
        .or_else(|| original.origin_session_id.clone());
        let id = new_id();
        let subject = reply_subject(mail.msg_type, &original.subject);
        tx.execute(
            "INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
                msg_type, subject, body, reply_to_id, hop_count, status, session_id,
                origin_session_id, created_at, updated_at, worktree_path, diff_only)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12, ?13, ?13, ?14, 0)",
            params![
                id,
                original.thread_id,
                original.item_id,
                from_slug,
                original.from_bot_slug,
                mail.msg_type.as_str(),
                subject,
                body,
                original.id,
                hop_count,
                mail.status.as_str(),
                origin_session_id,
                now_ms,
                original.worktree_path,
            ],
        )?;
        let original_status = match mail.msg_type {
            MailMessageType::Reply => MailStatus::Replied,
            MailMessageType::Nack => MailStatus::Nacked,
            _ => original.status,
        };
        tx.execute(
            "UPDATE bot_mail SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![original_status.as_str(), now_ms, original.id],
        )?;
        tx.commit()?;
        drop(conn);
        self.get(&id)?
            .ok_or_else(|| MailError::Db("inserted reply row disappeared".to_string()))
    }

    pub fn get(&self, id: &str) -> Result<Option<BotMail>, MailError> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT * FROM bot_mail WHERE id = ?1",
            params![id],
            read_mail,
        )
        .optional()?
        .transpose()
    }

    pub fn mark_status(
        &self,
        id: &str,
        status: MailStatus,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_mail SET status = ?1, updated_at = ?2 WHERE id = ?3",
            params![status.as_str(), now_ms, id],
        )?;
        Ok(())
    }

    /// Cancel a queued or running mail, recording why the dispatching bot
    /// stopped it. Terminal mails are left untouched and returned as they are.
    pub fn mark_cancelled(
        &self,
        id: &str,
        reason: Option<&str>,
        now_ms: i64,
    ) -> Result<BotMail, MailError> {
        let reason = normalize_optional(reason.map(str::to_string));
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_mail SET status = 'cancelled', cancel_reason = ?1, updated_at = ?2
             WHERE id = ?3 AND status NOT IN ('replied', 'nacked', 'cancelled')",
            params![reason, now_ms, id],
        )?;
        drop(conn);
        self.get(id)?
            .ok_or_else(|| MailError::NotFound(format!("no mail {id}")))
    }

    /// Cancel a mail even if it was already cancelled, refreshing the reason.
    pub fn mark_cancelled_with_reason(
        &self,
        id: &str,
        reason: Option<&str>,
        now_ms: i64,
    ) -> Result<BotMail, MailError> {
        let reason = normalize_optional(reason.map(str::to_string));
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_mail SET status = 'cancelled', cancel_reason = ?1, updated_at = ?2
             WHERE id = ?3 AND status NOT IN ('replied', 'nacked')",
            params![reason, now_ms, id],
        )?;
        drop(conn);
        self.get(id)?
            .ok_or_else(|| MailError::NotFound(format!("no mail {id}")))
    }

    /// Every mail linked to one item, newest first.
    pub fn list_by_item(&self, item_id: &str) -> Result<Vec<BotMail>, MailError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM bot_mail WHERE item_id = ?1
             ORDER BY updated_at DESC, created_at DESC, rowid DESC",
        )?;
        let rows = stmt.query_map(params![item_id], read_mail)?;
        let mut mails = Vec::new();
        for row in rows {
            mails.push(row??);
        }
        Ok(mails)
    }

    /// Atomically claim the one-way `queued` → `delivered` transition before
    /// invoking the driver. Returns `true` only when exactly one queued row
    /// changed. Callers must not deliver on `false` or error.
    pub fn mark_delivered(
        &self,
        id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<bool, MailError> {
        let conn = self.conn()?;
        let changed = conn.execute(
            "UPDATE bot_mail SET
                status = 'delivered',
                session_id = COALESCE(session_id, ?1),
                updated_at = ?2
             WHERE id = ?3 AND status = 'queued'",
            params![session_id, now_ms, id],
        )?;
        Ok(changed == 1)
    }

    /// Point a delivered mail at the replacement session created after its
    /// original session went stale (`session not found` recovery).
    pub fn update_delivered_session(
        &self,
        id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_mail SET session_id = ?1, updated_at = ?2 WHERE id = ?3",
            params![session_id, now_ms, id],
        )?;
        Ok(())
    }

    /// List mails involving `slug` (sent or received), newest first.
    pub fn list_for_bot(
        &self,
        slug: &str,
        filter: &MailFilter,
    ) -> Result<Vec<BotMail>, MailError> {
        let slug = self.ensure_bot(slug)?;
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM bot_mail
             WHERE from_bot_slug = ?1 OR to_bot_slug = ?1
             ORDER BY created_at DESC, rowid DESC",
        )?;
        let rows = stmt.query_map(params![slug], read_mail)?;
        let mut mails = Vec::new();
        for row in rows {
            let mail = row??;
            if let Some(thread) = &filter.thread_id {
                if &mail.thread_id != thread {
                    continue;
                }
            }
            if let Some(item) = &filter.item_id {
                if mail.item_id.as_deref() != Some(item.as_str()) {
                    continue;
                }
            }
            if let Some(status) = filter.status {
                if mail.status != status {
                    continue;
                }
            }
            mails.push(mail);
            if let Some(limit) = filter.limit {
                if mails.len() >= limit {
                    break;
                }
            }
        }
        Ok(mails)
    }

    /// Every mail in one thread, oldest first.
    pub fn thread_messages(&self, thread_id: &str) -> Result<Vec<BotMail>, MailError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM bot_mail WHERE thread_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map(params![thread_id], read_mail)?;
        let mut mails = Vec::new();
        for row in rows {
            mails.push(row??);
        }
        Ok(mails)
    }

    /// A full thread, provided `slug` participates in it.
    pub fn thread_for_bot(
        &self,
        slug: &str,
        thread_id: &str,
    ) -> Result<BotMailThread, MailError> {
        let slug = self.ensure_bot(slug)?;
        let messages = self.thread_messages(thread_id)?;
        if !messages
            .iter()
            .any(|mail| mail.from_bot_slug == slug || mail.to_bot_slug == slug)
        {
            return Err(MailError::NotFound(format!(
                "thread {thread_id} has no mail for bot {slug}"
            )));
        }
        let item_id = messages.iter().find_map(|mail| mail.item_id.clone());
        Ok(BotMailThread {
            thread_id: thread_id.to_string(),
            item_id,
            messages,
        })
    }
}

fn find_existing_request(
    tx: &Transaction<'_>,
    from_slug: &str,
    request_id: &str,
) -> Result<Option<ExistingRequest>, MailError> {
    let mail = tx
        .query_row(
            "SELECT * FROM bot_mail WHERE from_bot_slug = ?1 AND request_id = ?2",
            params![from_slug, request_id],
            read_mail,
        )
        .optional()?
        .transpose()?;
    let Some(mail) = mail else {
        return Ok(None);
    };
    let (fingerprint, queued, escalated_item_id): (
        Option<String>,
        Option<i64>,
        Option<String>,
    ) = tx
        .query_row(
            "SELECT request_fingerprint, submission_queued, submission_escalated_item_id
             FROM bot_mail WHERE id = ?1",
            params![mail.id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .unwrap_or((None, None, None));
    let queued = queued.map(|value| value != 0).unwrap_or(!matches!(
        mail.status,
        MailStatus::Nacked | MailStatus::Cancelled
    ));
    Ok(Some(ExistingRequest {
        mail,
        fingerprint,
        queued,
        escalated_item_id,
    }))
}

fn check_request_fingerprint(
    existing: &ExistingRequest,
    prepared: &PreparedSend,
    request_id: &str,
) -> Result<(), MailError> {
    if existing.fingerprint.as_deref() != prepared.fingerprint.as_deref() {
        return Err(MailError::InvalidInput(format!(
            "bot_send request_id {request_id:?} was already used with different content"
        )));
    }
    Ok(())
}

fn insert_prepared_tx(
    tx: &Transaction<'_>,
    prepared: &PreparedSend,
    now_ms: i64,
    route_max_hops: Option<u32>,
    origin_session_id: Option<&str>,
) -> Result<(BotMail, bool), MailError> {
    let (thread_id, item_id, hop_count) = if let Some(thread_id) = prepared.thread_id.clone() {
        let latest: Option<(Option<String>, i64)> = tx
            .query_row(
                "SELECT item_id, MAX(hop_count) FROM bot_mail WHERE thread_id = ?1",
                params![thread_id],
                |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?.unwrap_or(0))),
            )
            .optional()?;
        let inherited_item = latest.as_ref().and_then(|(item, _)| item.clone());
        let next_hop = latest.map(|(_, max)| max as u32 + 1).unwrap_or(1);
        (
            thread_id,
            prepared.item_id.clone().or(inherited_item),
            next_hop,
        )
    } else {
        (new_id(), prepared.item_id.clone(), 1)
    };
    let queued = match route_max_hops {
        Some(limit) => {
            let max = if limit == 0 { u32::MAX } else { limit };
            hop_count <= max
        }
        None => true,
    };
    let status = if queued {
        MailStatus::Queued
    } else {
        MailStatus::Nacked
    };
    let id = new_id();
    let origin_session_id = normalize_optional(origin_session_id.map(str::to_string));
    tx.execute(
        "INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
            msg_type, subject, body, reply_to_id, hop_count, status, session_id,
            origin_session_id, created_at, updated_at, worktree_path, diff_only,
            target_chat_mode, target_session_id, request_id, request_fingerprint,
            submission_queued, submission_escalated_item_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10, NULL, ?11, ?12, ?12, ?13, ?14,
            ?15, ?16, ?17, ?18, ?19, NULL)",
        params![
            id,
            thread_id,
            item_id,
            prepared.from_slug,
            prepared.to_slug,
            prepared.msg_type.as_str(),
            prepared.subject,
            prepared.body,
            hop_count,
            status.as_str(),
            origin_session_id,
            now_ms,
            prepared.worktree_path,
            prepared.diff_only as i64,
            prepared.target_chat_mode,
            prepared.target_session_id,
            prepared.request_id,
            prepared.fingerprint,
            i64::from(queued),
        ],
    )?;
    if route_max_hops.is_some() && queued {
        insert_queue_tx(
            tx,
            DispatchKind::Mail,
            &id,
            &prepared.to_slug,
            0,
            now_ms,
        )?;
    }
    let mail = BotMail {
        id,
        thread_id,
        item_id,
        from_bot_slug: prepared.from_slug.clone(),
        to_bot_slug: prepared.to_slug.clone(),
        msg_type: prepared.msg_type,
        subject: prepared.subject.clone(),
        body: prepared.body.clone(),
        reply_to_id: None,
        hop_count,
        status,
        session_id: None,
        origin_session_id,
        target_chat_mode: prepared.target_chat_mode.clone(),
        target_session_id: prepared.target_session_id.clone(),
        created_at: now_ms,
        updated_at: now_ms,
        worktree_path: prepared.worktree_path.clone(),
        diff_only: prepared.diff_only,
        request_id: prepared.request_id.clone(),
        cancel_reason: None,
    };
    Ok((mail, queued))
}

fn normalize_request_id(value: Option<String>) -> Result<Option<String>, MailError> {
    let Some(value) = normalize_optional(value) else {
        return Ok(None);
    };
    if value.chars().count() > 200 {
        return Err(MailError::InvalidInput(
            "a bot_send request_id is at most 200 characters".to_string(),
        ));
    }
    if value.chars().any(char::is_control) {
        return Err(MailError::InvalidInput(
            "a bot_send request_id cannot contain control characters".to_string(),
        ));
    }
    Ok(Some(value))
}

fn read_mail(row: &Row<'_>) -> rusqlite::Result<Result<BotMail, MailError>> {
    let id: String = row.get("id")?;
    let thread_id: String = row.get("thread_id")?;
    let item_id: Option<String> = row.get("item_id")?;
    let from_bot_slug: String = row.get("from_bot_slug")?;
    let to_bot_slug: String = row.get("to_bot_slug")?;
    let msg_type: String = row.get("msg_type")?;
    let subject: String = row.get("subject")?;
    let body: String = row.get("body")?;
    let reply_to_id: Option<String> = row.get("reply_to_id")?;
    let hop_count: i64 = row.get("hop_count")?;
    let status: String = row.get("status")?;
    let session_id: Option<String> = row.get("session_id")?;
    let origin_session_id = row
        .get::<_, Option<String>>("origin_session_id")
        .unwrap_or(None);
    let target_chat_mode = row
        .get::<_, Option<String>>("target_chat_mode")
        .unwrap_or(None);
    let target_session_id = row
        .get::<_, Option<String>>("target_session_id")
        .unwrap_or(None);
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    let worktree_path: Option<String> = row.get("worktree_path")?;
    let diff_only: i64 = row.get("diff_only")?;
    let request_id: Option<String> = row.get("request_id")?;
    let cancel_reason = row
        .get::<_, Option<String>>("cancel_reason")
        .unwrap_or(None);
    Ok((|| {
        let msg_type = MailMessageType::parse(&msg_type)?;
        let status = MailStatus::parse(&status)?;
        Ok(BotMail {
            id,
            thread_id,
            item_id,
            from_bot_slug,
            to_bot_slug,
            msg_type,
            subject,
            body,
            reply_to_id,
            hop_count: hop_count.max(0) as u32,
            status,
            session_id,
            origin_session_id,
            target_chat_mode,
            target_session_id,
            created_at,
            updated_at,
            worktree_path,
            diff_only: diff_only != 0,
            request_id,
            cancel_reason,
        })
    })())
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn normalize_optional(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

fn validate_body(body: &str) -> Result<String, MailError> {
    let body = body.trim();
    if body.is_empty() {
        return Err(MailError::InvalidInput("a mail needs a body".to_string()));
    }
    if body.chars().count() > MAX_MAIL_BODY_CHARS {
        return Err(MailError::InvalidInput(format!(
            "a mail body is at most {MAX_MAIL_BODY_CHARS} characters"
        )));
    }
    Ok(body.to_string())
}

fn reply_subject(kind: MailMessageType, original: &str) -> String {
    let prefix = match kind {
        MailMessageType::Nack => "NACK: ",
        _ => "Re: ",
    };
    let limit = 200usize.saturating_sub(prefix.chars().count());
    let body = if original.chars().count() > limit {
        original.chars().take(limit).collect::<String>()
    } else {
        original.to_string()
    };
    format!("{prefix}{body}")
}
