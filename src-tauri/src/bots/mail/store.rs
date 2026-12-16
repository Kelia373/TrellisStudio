//! SQLite persistence for peer-to-peer bot mail.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, Row};
use uuid::Uuid;

use super::types::{
    BotMail, BotMailThread, MailError, MailFilter, MailMessageType, MailStatus, SendMailRequest,
    MAX_MAIL_BODY_CHARS,
};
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
    /// inherited from the thread when not supplied.
    pub fn create_from_bot(
        &self,
        from_slug: &str,
        request: SendMailRequest,
        now_ms: i64,
    ) -> Result<BotMail, MailError> {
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
        let explicit_item = normalize_optional(request.item_id);
        let explicit_thread = normalize_optional(request.thread_id);
        let worktree_path = normalize_optional(request.worktree_path);
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let (thread_id, item_id, hop_count) = if let Some(thread_id) = explicit_thread {
            let latest: Option<(Option<String>, i64)> = tx
                .query_row(
                    "SELECT item_id, MAX(hop_count) FROM bot_mail WHERE thread_id = ?1",
                    params![thread_id],
                    |row| Ok((row.get(0)?, row.get::<_, Option<i64>>(1)?.unwrap_or(0))),
                )
                .optional()?;
            let inherited_item = latest.as_ref().and_then(|(item, _)| item.clone());
            let next_hop = latest.map(|(_, max)| max as u32 + 1).unwrap_or(1);
            (thread_id, explicit_item.or(inherited_item), next_hop)
        } else {
            (new_id(), explicit_item, 1)
        };
        let id = new_id();
        tx.execute(
            "INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
                msg_type, subject, body, reply_to_id, hop_count, status, session_id,
                created_at, updated_at, worktree_path, diff_only)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10, NULL, ?11, ?11, ?12, ?13)",
            params![
                id,
                thread_id,
                item_id,
                from_slug,
                to_slug,
                request.msg_type.as_str(),
                subject,
                body,
                hop_count,
                MailStatus::Queued.as_str(),
                now_ms,
                worktree_path,
                request.diff_only as i64,
            ],
        )?;
        tx.commit()?;
        drop(conn);
        self.get(&id)?
            .ok_or_else(|| MailError::Db("inserted mail row disappeared".to_string()))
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
        let max_hop: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(hop_count), 0) FROM bot_mail WHERE thread_id = ?1",
                params![original.thread_id],
                |row| row.get(0),
            )?;
        let hop_count = max_hop as u32 + 1;
        let id = new_id();
        let subject = reply_subject(mail.msg_type, &original.subject);
        tx.execute(
            "INSERT INTO bot_mail (id, thread_id, item_id, from_bot_slug, to_bot_slug,
                msg_type, subject, body, reply_to_id, hop_count, status, session_id,
                created_at, updated_at, worktree_path, diff_only)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, ?12, ?12, ?13, 0)",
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

    pub fn mark_delivered(
        &self,
        id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_mail SET
                status = CASE WHEN status = 'queued' THEN 'delivered' ELSE status END,
                session_id = COALESCE(session_id, ?1),
                updated_at = ?2
             WHERE id = ?3",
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
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    let worktree_path: Option<String> = row.get("worktree_path")?;
    let diff_only: i64 = row.get("diff_only")?;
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
            created_at,
            updated_at,
            worktree_path,
            diff_only: diff_only != 0,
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
