//! Durable wake queue for peer bot dispatch.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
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

/// What a queue row wakes: a peer-mail message or a group-chat message.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum DispatchKind {
    #[default]
    Mail,
    Group,
    /// A manually retried group delivery. It keeps the original message id as
    /// `mail_id`, but the runner builds a point-in-time prompt from that one
    /// message instead of reading the member's incremental cursor.
    GroupRetry,
}

impl DispatchKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mail => "mail",
            Self::Group => "group",
            Self::GroupRetry => "group_retry",
        }
    }

    pub fn parse(value: &str) -> Result<Self, MailError> {
        match value {
            "mail" => Ok(Self::Mail),
            "group" => Ok(Self::Group),
            "group_retry" => Ok(Self::GroupRetry),
            other => Err(MailError::InvalidInput(format!(
                "unknown dispatch kind {other:?}"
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
    #[serde(default)]
    pub kind: DispatchKind,
    pub created_at: i64,
    pub updated_at: i64,
    /// Earliest timestamp (epoch ms) this queued row may run. Zero means now.
    #[serde(default)]
    pub not_before_ms: i64,
}

/// Exact persistent context for one failed group-member delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupRetryRecord {
    pub group_id: String,
    pub source_message_id: String,
    pub target_bot_slug: String,
    /// Actual ACP session id created for the failed attempt, or `None` when
    /// failure happened before a session existed (must never be guessed from
    /// the newest group session).
    pub session_id: Option<String>,
    pub session_created: bool,
    pub reason: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Outcome of the transactional group retry requeue preflight. Scope checks
/// and the status transition happen under one IMMEDIATE transaction so a
/// concurrent member change, missing retry record, or second retry call cannot
/// widen or duplicate the requeue.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequeueGroupOutcome {
    Requeued(Vec<String>),
    Empty,
    TargetsChanged(Vec<String>),
    StaleMember(String),
    MissingRetryRecord(String),
}

/// Summary of restart reconciliation performed before the dispatcher starts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RecoveryReport {
    /// Pending mail queue rows whose mail is already Replied or Nacked.
    pub terminal_closed: usize,
    /// Pending mail queue rows whose mail is Delivered (outcome uncertain).
    pub uncertain_failed: usize,
    /// Claimed group/group_retry queue rows whose execution outcome is unknown.
    pub uncertain_group_failed: usize,
    /// Pending mail queue rows whose mail row no longer exists.
    pub missing_mail_failed: usize,
    /// Safe claimed mail rows reset to queued so they run after restart.
    pub requeued_claimed: usize,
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
        self.enqueue_job(DispatchKind::Mail, mail_id, target_bot_slug, priority, now_ms)
    }

    pub fn enqueue_job(
        &self,
        kind: DispatchKind,
        source_id: &str,
        target_bot_slug: &str,
        priority: i64,
        now_ms: i64,
    ) -> Result<DispatchQueueEntry, MailError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let entry = insert_queue_tx(&tx, kind, source_id, target_bot_slug, priority, now_ms)?;
        tx.commit()?;
        Ok(entry)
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

    /// Reconcile durable queue rows before a restarted dispatcher starts.
    ///
    /// This must run before any scheduler kick. Pending mail rows whose mail
    /// already reached a terminal state (`Replied` / `Nacked`) are closed
    /// without another bot turn. A `Delivered` mail has an uncertain outcome
    /// after a crash (the previous process may have delivered a prompt without
    /// recording its reply), so its queue row is parked `failed` and never
    /// re-sent automatically. Missing mail rows fail closed. Claimed group and
    /// group-retry jobs are also execution-uncertain (a crash may have landed
    /// anywhere after the driver ran, including after a reply/cursor write),
    /// so they are parked `failed` for visibility instead of being replayed;
    /// only still-queued group work is provably not executed and resumes.
    /// Remaining safe claimed mail rows reset to `queued`.
    pub fn reconcile_after_restart(&self, now_ms: i64) -> Result<RecoveryReport, MailError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let terminal_closed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'done', updated_at = ?1
             WHERE kind = 'mail' AND status IN ('queued', 'claimed')
               AND EXISTS (
                   SELECT 1 FROM bot_mail m
                   WHERE m.id = bot_dispatch_queue.mail_id
                     AND m.status IN ('replied', 'nacked')
               )",
            params![now_ms],
        )?;
        let uncertain_failed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'failed', updated_at = ?1
             WHERE kind = 'mail' AND status IN ('queued', 'claimed')
               AND EXISTS (
                   SELECT 1 FROM bot_mail m
                   WHERE m.id = bot_dispatch_queue.mail_id
                     AND m.status = 'delivered'
               )",
            params![now_ms],
        )?;
        let missing_mail_failed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'failed', updated_at = ?1
             WHERE kind = 'mail' AND status IN ('queued', 'claimed')
               AND NOT EXISTS (
                   SELECT 1 FROM bot_mail m
                   WHERE m.id = bot_dispatch_queue.mail_id
               )",
            params![now_ms],
        )?;
        let uncertain_group_failed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'failed', updated_at = ?1
             WHERE kind IN ('group', 'group_retry') AND status = 'claimed'",
            params![now_ms],
        )?;
        let requeued_claimed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'queued', updated_at = ?1
             WHERE status = 'claimed'",
            params![now_ms],
        )?;
        tx.commit()?;
        Ok(RecoveryReport {
            terminal_closed,
            uncertain_failed,
            uncertain_group_failed,
            missing_mail_failed,
            requeued_claimed,
        })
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

    /// Earliest delayed-only queued row later than `now_ms`, if any.
    pub fn next_delayed_due(&self, now_ms: i64) -> Result<Option<i64>, MailError> {
        let conn = self.conn()?;
        let due: Option<i64> = conn.query_row(
            "SELECT MIN(not_before_ms) FROM bot_dispatch_queue
             WHERE status = 'queued' AND not_before_ms > ?1",
            params![now_ms],
            |row| row.get(0),
        )?;
        Ok(due.filter(|value| *value > 0))
    }

    /// Return one claimed mail job to the durable queue at a later timestamp
    /// (quota-exhaustion auto recovery). The mail itself returns to `queued`
    /// so the same turn can run again when due.
    pub fn reschedule_mail_for_retry(
        &self,
        queue_id: &str,
        mail_id: &str,
        not_before_ms: i64,
        now_ms: i64,
    ) -> Result<bool, MailError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'queued', not_before_ms = ?1,
                updated_at = ?2
             WHERE id = ?3 AND status IN ('queued', 'claimed')",
            params![not_before_ms, now_ms, queue_id],
        )?;
        if changed > 0 {
            tx.execute(
                "UPDATE bot_mail SET status = 'queued', updated_at = ?1
                 WHERE id = ?2 AND status IN ('queued', 'delivered')",
                params![now_ms, mail_id],
            )?;
        }
        tx.commit()?;
        Ok(changed > 0)
    }

    /// Remove a not-yet-started mail from the dispatch queue.
    pub fn cancel_pending_mail(&self, mail_id: &str) -> Result<usize, MailError> {
        let conn = self.conn()?;
        let changed = conn.execute(
            "DELETE FROM bot_dispatch_queue
             WHERE mail_id = ?1 AND kind = 'mail' AND status IN ('queued', 'claimed')",
            params![mail_id],
        )?;
        Ok(changed)
    }

    /// Close every pending queue row for one mail (used by an interruption).
    pub fn finish_mail_rows(&self, mail_id: &str, now_ms: i64) -> Result<usize, MailError> {
        let conn = self.conn()?;
        let changed = conn.execute(
            "UPDATE bot_dispatch_queue SET status = 'done', updated_at = ?1
             WHERE mail_id = ?2 AND kind = 'mail' AND status IN ('queued', 'claimed')",
            params![now_ms, mail_id],
        )?;
        Ok(changed)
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

    /// The still-failed member targets for one group message, in queue order.
    pub fn failed_group_targets(&self, message_id: &str) -> Result<Vec<String>, MailError> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT target_bot_slug FROM bot_dispatch_queue
             WHERE mail_id = ?1 AND status = 'failed' AND kind IN ('group', 'group_retry')
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map(params![message_id], |row| row.get::<_, String>(0))?;
        let mut targets = Vec::new();
        for row in rows {
            let target = row?;
            if !targets.contains(&target) {
                targets.push(target);
            }
        }
        Ok(targets)
    }

    /// Atomically validate scope and move every still-failed group delivery
    /// for one original message back to queued as a point-in-time retry.
    ///
    /// Inside the IMMEDIATE transaction this verifies the original message
    /// still belongs to `group_id`, the actual still-failed target set equals
    /// the `expected_targets` set the panel displayed (order-insensitive, no
    /// additions/removals/swaps), every failed target is still a member, and
    /// every target has an exact persisted retry record. Any violation leaves
    /// all queue rows untouched. Returns the requeued targets, or `Empty` when
    /// another concurrent caller already claimed them.
    pub fn requeue_failed_group(
        &self,
        group_id: &str,
        message_id: &str,
        expected_targets: &[String],
        now_ms: i64,
    ) -> Result<RequeueGroupOutcome, MailError> {
        let mut conn = self.conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut targets = Vec::new();
        let mut stale_member: Option<String> = None;
        let mut missing_record: Option<String> = None;
        {
            let mut stmt = tx.prepare(
                "SELECT q.target_bot_slug,
                    EXISTS(SELECT 1 FROM bot_group_member gm
                           WHERE gm.group_id = ?2 AND gm.bot_slug = q.target_bot_slug),
                    EXISTS(SELECT 1 FROM bot_group_retry r
                           WHERE r.group_id = ?2 AND r.source_message_id = q.mail_id
                             AND r.target_bot_slug = q.target_bot_slug)
                 FROM bot_dispatch_queue q
                 JOIN bot_group_message m ON m.id = q.mail_id
                 WHERE q.mail_id = ?1 AND m.group_id = ?2
                   AND q.status = 'failed'
                   AND q.kind IN ('group', 'group_retry')
                 ORDER BY q.created_at ASC, q.rowid ASC",
            )?;
            let rows = stmt.query_map(params![message_id, group_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)? != 0,
                ))
            })?;
            for row in rows {
                let (target, is_member, has_record) = row?;
                if !is_member && stale_member.is_none() {
                    stale_member = Some(target.clone());
                }
                if !has_record && missing_record.is_none() {
                    missing_record = Some(target.clone());
                }
                if !targets.contains(&target) {
                    targets.push(target);
                }
            }
        }
        if targets.is_empty() {
            return Ok(RequeueGroupOutcome::Empty);
        }
        let expected: BTreeSet<String> = expected_targets
            .iter()
            .map(|target| target.trim().trim_start_matches('@').to_string())
            .filter(|target| !target.is_empty())
            .collect();
        let actual: BTreeSet<String> = targets.iter().cloned().collect();
        if actual != expected {
            return Ok(RequeueGroupOutcome::TargetsChanged(targets));
        }
        if let Some(stale) = stale_member {
            return Ok(RequeueGroupOutcome::StaleMember(stale));
        }
        if let Some(missing) = missing_record {
            return Ok(RequeueGroupOutcome::MissingRetryRecord(missing));
        }
        let changed = tx.execute(
            "UPDATE bot_dispatch_queue SET status = 'queued', kind = 'group_retry',
                updated_at = ?1
             WHERE mail_id = ?2 AND status = 'failed' AND kind IN ('group', 'group_retry')",
            params![now_ms, message_id],
        )?;
        if changed == 0 {
            return Ok(RequeueGroupOutcome::Empty);
        }
        tx.commit()?;
        Ok(RequeueGroupOutcome::Requeued(targets))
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

    /// Remember the exact failed-delivery context for one group message and
    /// member. A later failure for the same tuple updates the record in place
    /// (for example after a retry created/failed a new session).
    pub fn upsert_group_retry(
        &self,
        group_id: &str,
        source_message_id: &str,
        target_bot_slug: &str,
        session_id: Option<&str>,
        reason: &str,
        now_ms: i64,
    ) -> Result<(), MailError> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO bot_group_retry (group_id, source_message_id, target_bot_slug,
                session_id, session_created, reason, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(group_id, source_message_id, target_bot_slug) DO UPDATE SET
                session_id = excluded.session_id,
                session_created = excluded.session_created,
                reason = excluded.reason,
                updated_at = excluded.updated_at",
            params![
                group_id,
                source_message_id,
                target_bot_slug,
                session_id,
                i64::from(session_id.is_some()),
                reason,
                now_ms,
            ],
        )?;
        Ok(())
    }

    pub fn group_retry(
        &self,
        group_id: &str,
        source_message_id: &str,
        target_bot_slug: &str,
    ) -> Result<Option<GroupRetryRecord>, MailError> {
        let conn = self.conn()?;
        let record = conn
            .query_row(
                "SELECT group_id, source_message_id, target_bot_slug, session_id,
                    session_created, reason, created_at, updated_at
                 FROM bot_group_retry
                 WHERE group_id = ?1 AND source_message_id = ?2 AND target_bot_slug = ?3",
                params![group_id, source_message_id, target_bot_slug],
                |row| {
                    let session_created: i64 = row.get("session_created")?;
                    Ok(GroupRetryRecord {
                        group_id: row.get("group_id")?,
                        source_message_id: row.get("source_message_id")?,
                        target_bot_slug: row.get("target_bot_slug")?,
                        session_id: row.get("session_id")?,
                        session_created: session_created != 0,
                        reason: row.get("reason")?,
                        created_at: row.get("created_at")?,
                        updated_at: row.get("updated_at")?,
                    })
                },
            )
            .optional()?;
        Ok(record)
    }

    pub fn clear_group_retry(
        &self,
        group_id: &str,
        source_message_id: &str,
        target_bot_slug: &str,
    ) -> Result<bool, MailError> {
        let conn = self.conn()?;
        let changed = conn.execute(
            "DELETE FROM bot_group_retry
             WHERE group_id = ?1 AND source_message_id = ?2 AND target_bot_slug = ?3",
            params![group_id, source_message_id, target_bot_slug],
        )?;
        Ok(changed > 0)
    }
}

/// Insert one wake row inside the caller's database transaction. Shared by the
/// mail submitter (mail + queue commit together) and escalation answer actions
/// (item + group note + queue commit together).
pub(crate) fn insert_queue_tx(
    tx: &Transaction<'_>,
    kind: DispatchKind,
    source_id: &str,
    target_bot_slug: &str,
    priority: i64,
    now_ms: i64,
) -> Result<DispatchQueueEntry, MailError> {
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO bot_dispatch_queue (id, mail_id, target_bot_slug, priority, status,
            kind, created_at, updated_at, not_before_ms)
         VALUES (?1, ?2, ?3, ?4, 'queued', ?5, ?6, ?6, 0)",
        params![id, source_id, target_bot_slug, priority, kind.as_str(), now_ms],
    )?;
    Ok(DispatchQueueEntry {
        id,
        mail_id: source_id.to_string(),
        target_bot_slug: target_bot_slug.to_string(),
        priority,
        status: DispatchStatus::Queued,
        kind,
        created_at: now_ms,
        updated_at: now_ms,
        not_before_ms: 0,
    })
}

fn read_entry(row: &Row<'_>) -> rusqlite::Result<Result<DispatchQueueEntry, MailError>> {
    let id: String = row.get("id")?;
    let mail_id: String = row.get("mail_id")?;
    let target_bot_slug: String = row.get("target_bot_slug")?;
    let priority: i64 = row.get("priority")?;
    let status: String = row.get("status")?;
    let kind: String = row.get("kind").unwrap_or_else(|_| "mail".to_string());
    let created_at: i64 = row.get("created_at")?;
    let updated_at: i64 = row.get("updated_at")?;
    let not_before_ms: i64 = row
        .get::<_, Option<i64>>("not_before_ms")
        .ok()
        .flatten()
        .unwrap_or(0);
    Ok((|| {
        Ok(DispatchQueueEntry {
            id,
            mail_id,
            target_bot_slug,
            priority,
            status: DispatchStatus::parse(&status)?,
            kind: DispatchKind::parse(&kind)?,
            created_at,
            updated_at,
            not_before_ms,
        })
    })())
}
