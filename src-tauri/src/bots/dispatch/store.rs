//! Durable wake queue for peer bot dispatch.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::bots::items::{open_shared_db, open_shared_in_memory};
use crate::bots::mail::MailError;

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum DispatchStatus {
    #[default]
    Queued,
    Claimed,
    Done,
    Failed,
}

impl DispatchStatus {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Claimed => "claimed",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }

    pub fn parse(value: &str) -> Result<Self, MailError> {
        match value {
            "queued" => Ok(Self::Queued),
            "claimed" => Ok(Self::Claimed),
            "done" => Ok(Self::Done),
            "failed" => Ok(Self::Failed),
            other => Err(MailError::InvalidInput(format!(
                "unknown dispatch status {other:?}"
            ))),
        }
    }
}

#[derive(
    Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub struct DispatchQueueEntry {
    pub id: String,
    pub mail_id: String,
    pub target_bot_slug: String,
    pub priority: i64,
    pub status: DispatchStatus,
    pub created_at: i64,
    pub updated_at: i64,
}

/// SQLite persistence for the dispatch queue table.
pub struct DispatchStore {
    db: Mutex<Connection>,
}

impl DispatchStore {
    pub fn open(app_data: &Path) -> Result<Self, MailError> {
        let db = open_shared_db(app_data)?;
        Ok(Self { db: Mutex::new(db) })
    }

    pub fn open_in_memory() -> Result<Self, MailError> {
        let db = open_shared_in_memory()?;
        Ok(Self { db: Mutex::new(db) })
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>, MailError> {
        self.db
            .lock()
            .map_err(|_| MailError::Db("dispatch queue lock poisoned".to_string()))
    }

    pub fn enqueue(
        &self,
        mail_id: &str,
        target_bot_slug: &str,
        priority: i64,
        now_ms: i64,
    ) -> Result<DispatchQueueEntry, MailError> {
        let id = Uuid::new_v4().to_string();
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status,
                created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'queued', ?5, ?5)",
            params![id, mail_id, target_bot_slug, priority, now_ms],
        )?;
        drop(conn);
        self.get(&id)?
            .ok_or_else(|| MailError::Db("inserted dispatch row disappeared".to_string()))
    }

    pub fn get(&self, id: &str) -> Result<Option<DispatchQueueEntry>, MailError> {
        let conn = self.conn()?;
        let entry = conn
            .query_row(
                "SELECT * FROM bot_dispatch_queue WHERE id = ?1",
                params![id],
                read_entry,
            )
            .ok();
        entry.transpose()
    }

    pub fn reset_claimed(&self, now_ms: i64) -> Result<usize, MailError> {
        let conn = self.conn()?;
        let changed = conn.execute(
            "UPDATE bot_dispatch_queue SET status = 'queued', updated_at = ?1
             WHERE status = 'claimed'",
            params![now_ms],
        )?;
        Ok(changed)
    }

    pub fn queued(&self) -> Result<Vec<DispatchQueueEntry>, MailError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT * FROM bot_dispatch_queue WHERE status = 'queued'
             ORDER BY priority DESC, created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map([], read_entry)?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row??);
        }
        Ok(entries)
    }

    pub fn queued_head(&self) -> Result<Option<DispatchQueueEntry>, MailError> {
        let conn = self.conn()?;
        conn.query_row(
            "SELECT * FROM bot_dispatch_queue WHERE status = 'queued'
             ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT 1",
            [],
            read_entry,
        )
        .ok()
        .transpose()
    }

    pub fn claim(&self, id: &str, now_ms: i64) -> Result<bool, MailError> {
        let conn = self.conn()?;
        let changed = conn.execute(
            "UPDATE bot_dispatch_queue SET status = 'claimed', updated_at = ?1
             WHERE id = ?2 AND status = 'queued'",
            params![now_ms, id],
        )?;
        Ok(changed == 1)
    }

    pub fn mark_done(&self, id: &str, now_ms: i64) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_dispatch_queue SET status = 'done', updated_at = ?1 WHERE id = ?2",
            params![now_ms, id],
        )?;
        Ok(())
    }

    pub fn mark_failed(&self, id: &str, now_ms: i64) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE bot_dispatch_queue SET status = 'failed', updated_at = ?1 WHERE id = ?2",
            params![now_ms, id],
        )?;
        Ok(())
    }

    pub fn pending_count(&self) -> Result<usize, MailError> {
        let conn = self.conn()?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM bot_dispatch_queue WHERE status IN ('queued', 'claimed')",
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    }
}

fn read_entry(row: &Row<'_>) -> rusqlite::Result<Result<DispatchQueueEntry, MailError>> {
    let id: String = row.get("id")?;
    let mail_id: String = row.get("mail_id")?;
    let target_bot_slug: String = row.get("target_bot_slug")?;
    let priority: i64 = row.get("priority")?;
    let status: String = row.get("status")?;
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    Ok((|| {
        Ok(DispatchQueueEntry {
            id,
            mail_id,
            target_bot_slug,
            priority,
            status: DispatchStatus::parse(&status)?,
            created_at,
            updated_at,
        })
    })())
}
