//! Global shared provider cooldown / pause table (`provider_cooldown`).
//!
//! One SQLite table is shared by every bot and every routing pool, so a quota
//! exhaustion discovered by one chat immediately removes that account from
//! every other chat's next routing decision.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};
#[cfg(test)]
use std::sync::{Arc, LazyLock};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use super::RoutingError;

const CREATE_TABLE: &str = r#"
CREATE TABLE IF NOT EXISTS provider_cooldown (
    account_key TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    reason TEXT,
    until_ts INTEGER,
    updated_at INTEGER NOT NULL
);
"#;

/// Cooldown/pause state of an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CooldownStatus {
    Active,
    Cooldown,
    Paused,
}

impl CooldownStatus {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Cooldown => "cooldown",
            Self::Paused => "paused",
        }
    }

    pub fn parse(value: &str) -> Result<Self, RoutingError> {
        match value {
            "active" => Ok(Self::Active),
            "cooldown" => Ok(Self::Cooldown),
            "paused" => Ok(Self::Paused),
            other => Err(RoutingError::invalid_input(format!(
                "Unknown cooldown status {other:?}"
            ))),
        }
    }
}

/// One row of `provider_cooldown`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCooldown {
    pub account_key: String,
    pub status: CooldownStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Unix milliseconds when a `cooldown` expires. `None` for paused/active.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until_ts: Option<i64>,
    pub updated_at: i64,
}

impl ProviderCooldown {
    /// Whether the account may be routed to at `now_ms`. Expired cooldowns are
    /// treated as active even before the row is swept.
    #[must_use]
    pub fn is_available(&self, now_ms: i64) -> bool {
        match self.status {
            CooldownStatus::Active => true,
            CooldownStatus::Paused => false,
            CooldownStatus::Cooldown => self.until_ts.is_none_or(|until| until <= now_ms),
        }
    }
}

/// Current host Unix time in milliseconds.
#[must_use]
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

#[cfg(test)]
type CooldownUpsertHook = Arc<dyn Fn() + Send + Sync>;

#[cfg(test)]
static COOLDOWN_UPSERT_HOOK: LazyLock<Mutex<Option<(String, CooldownUpsertHook)>>> =
    LazyLock::new(|| Mutex::new(None));

/// Test seam: run `hook` once right before the next automatic cooldown write
/// for `account_key`, while the caller holds no DB lock. Lets a concurrency
/// test deterministically interleave a manual pause from another connection.
#[cfg(test)]
pub(crate) fn install_cooldown_upsert_hook_for_test(
    account_key: &str,
    hook: impl Fn() + Send + Sync + 'static,
) {
    *COOLDOWN_UPSERT_HOOK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) =
        Some((account_key.trim().to_string(), Arc::new(hook)));
}

#[cfg(test)]
fn run_cooldown_upsert_hook(account_key: &str) {
    let hook = {
        let mut guard = COOLDOWN_UPSERT_HOOK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let matches = guard
            .as_ref()
            .is_some_and(|(key, _)| key == account_key);
        if matches {
            guard.take().map(|(_, hook)| hook)
        } else {
            None
        }
    };
    if let Some(hook) = hook {
        hook();
    }
}

/// SQLite-backed cooldown table. Opens the host's shared `bot_items.sqlite`
/// database so existing host processes share one file.
pub struct ProviderCooldownStore {
    db: Mutex<Connection>,
}

impl ProviderCooldownStore {
    pub fn open(app_data: &Path) -> Result<Self, RoutingError> {
        let db = crate::bots::items::open_shared_db(app_data).map_err(|error| {
            RoutingError::invalid_input(format!("Could not open cooldown DB: {error}"))
        })?;
        Self::from_connection(db)
    }

    /// In-memory store for tests.
    pub fn open_in_memory() -> Result<Self, RoutingError> {
        let db = Connection::open_in_memory().map_err(|error| {
            RoutingError::invalid_input(format!("Could not open in-memory cooldown DB: {error}"))
        })?;
        Self::from_connection(db)
    }

    fn from_connection(db: Connection) -> Result<Self, RoutingError> {
        db.execute_batch(CREATE_TABLE).map_err(|error| {
            RoutingError::invalid_input(format!(
                "Could not create provider_cooldown table: {error}"
            ))
        })?;
        Ok(Self { db: Mutex::new(db) })
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>, RoutingError> {
        self.db
            .lock()
            .map_err(|_| RoutingError::invalid_input("provider_cooldown lock poisoned"))
    }

    /// Every non-default row, newest first.
    pub fn list(&self) -> Result<Vec<ProviderCooldown>, RoutingError> {
        let db = self.conn()?;
        let mut statement = db
            .prepare(
                "SELECT account_key, status, reason, until_ts, updated_at \
                 FROM provider_cooldown ORDER BY updated_at DESC, account_key ASC",
            )
            .map_err(db_error)?;
        let rows = statement
            .query_map([], read_row)
            .map_err(db_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_error)?;
        rows.into_iter().collect()
    }

    /// One account's state, if a row exists.
    pub fn get(&self, account_key: &str) -> Result<Option<ProviderCooldown>, RoutingError> {
        let db = self.conn()?;
        read_one(&db, account_key)
    }

    /// All rows keyed by account for in-memory routing decisions.
    pub fn snapshot(
        &self,
    ) -> Result<std::collections::HashMap<String, ProviderCooldown>, RoutingError> {
        Ok(self
            .list()?
            .into_iter()
            .map(|row| (row.account_key.clone(), row))
            .collect())
    }

    /// Upsert a row, honoring the state priority: a manual `Paused` state can
    /// never be overwritten by an automatic `Cooldown` write (a late 429 from
    /// an in-flight turn must not silently unpause the account).
    pub fn set_status(
        &self,
        account_key: &str,
        status: CooldownStatus,
        reason: Option<&str>,
        until_ts: Option<i64>,
        now: i64,
    ) -> Result<ProviderCooldown, RoutingError> {
        let key = account_key.trim();
        if key.is_empty() {
            return Err(RoutingError::invalid_input("accountKey is required"));
        }
        #[cfg(test)]
        if status == CooldownStatus::Cooldown {
            run_cooldown_upsert_hook(key);
        }
        let (reason, until_ts) = match status {
            CooldownStatus::Active => (None, None),
            CooldownStatus::Paused => (reason.map(str::to_string), None),
            CooldownStatus::Cooldown => (reason.map(str::to_string), until_ts),
        };
        let db = self.conn()?;
        if status == CooldownStatus::Cooldown {
            // One atomic statement: an automatic cooldown can never overwrite
            // a manual pause committed by another connection in between.
            db.execute(
                "INSERT INTO provider_cooldown (account_key, status, reason, until_ts, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5) \
                 ON CONFLICT(account_key) DO UPDATE SET \
                   status = excluded.status, \
                   reason = excluded.reason, \
                   until_ts = excluded.until_ts, \
                   updated_at = excluded.updated_at \
                 WHERE provider_cooldown.status != 'paused'",
                params![key, status.as_str(), reason, until_ts, now],
            )
            .map_err(db_error)?;
        } else {
            db.execute(
                "INSERT INTO provider_cooldown (account_key, status, reason, until_ts, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5) \
                 ON CONFLICT(account_key) DO UPDATE SET \
                   status = excluded.status, \
                   reason = excluded.reason, \
                   until_ts = excluded.until_ts, \
                   updated_at = excluded.updated_at",
                params![key, status.as_str(), reason, until_ts, now],
            )
            .map_err(db_error)?;
        }
        read_one(&db, key)?.ok_or_else(|| {
            RoutingError::invalid_input(format!("provider_cooldown row {key:?} was not persisted"))
        })
    }

    /// Mark an account as cooling down until `until_ts`.
    pub fn record_limit(
        &self,
        account_key: &str,
        reason: &str,
        until_ts: i64,
        now: i64,
    ) -> Result<ProviderCooldown, RoutingError> {
        self.set_status(
            account_key,
            CooldownStatus::Cooldown,
            Some(reason),
            Some(until_ts),
            now,
        )
    }

    /// Manually pause an account. Paused wins over any cooldown.
    pub fn pause(
        &self,
        account_key: &str,
        reason: Option<&str>,
        now: i64,
    ) -> Result<ProviderCooldown, RoutingError> {
        self.set_status(
            account_key,
            CooldownStatus::Paused,
            reason.or(Some("Manually paused")),
            None,
            now,
        )
    }

    /// Clear a cooldown or pause immediately ("立即恢复").
    pub fn resume(&self, account_key: &str, now: i64) -> Result<ProviderCooldown, RoutingError> {
        self.set_status(account_key, CooldownStatus::Active, None, None, now)
    }

    /// Clear an automatic cooldown only. A manually paused account stays
    /// paused: pool recovery must never undo the operator's pause.
    pub fn resume_cooldown(
        &self,
        account_key: &str,
        now: i64,
    ) -> Result<ProviderCooldown, RoutingError> {
        let key = account_key.trim();
        if key.is_empty() {
            return Err(RoutingError::invalid_input("accountKey is required"));
        }
        let db = self.conn()?;
        // A single conditional update clears ONLY an automatic cooldown. A
        // manual pause committed concurrently stays untouched because the
        // predicate is evaluated by SQLite at write time.
        db.execute(
            "UPDATE provider_cooldown \
             SET status = 'active', reason = NULL, until_ts = NULL, updated_at = ?2 \
             WHERE account_key = ?1 AND status = 'cooldown'",
            params![key, now],
        )
        .map_err(db_error)?;
        if let Some(row) = read_one(&db, key)? {
            return Ok(row);
        }
        // No row existed: record the account as active (INSERT OR IGNORE
        // cannot overwrite a row another connection just created).
        db.execute(
            "INSERT OR IGNORE INTO provider_cooldown \
               (account_key, status, reason, until_ts, updated_at) \
             VALUES (?1, 'active', NULL, NULL, ?2)",
            params![key, now],
        )
        .map_err(db_error)?;
        read_one(&db, key)?.ok_or_else(|| {
            RoutingError::invalid_input(format!("provider_cooldown row {key:?} was not persisted"))
        })
    }

    /// True when the account is routable at `now_ms`.
    pub fn is_available(&self, account_key: &str, now_ms: i64) -> Result<bool, RoutingError> {
        Ok(self
            .get(account_key)?
            .is_none_or(|row| row.is_available(now_ms)))
    }
}

fn read_one(
    db: &Connection,
    account_key: &str,
) -> Result<Option<ProviderCooldown>, RoutingError> {
    let raw = db
        .query_row(
            "SELECT account_key, status, reason, until_ts, updated_at \
             FROM provider_cooldown WHERE account_key = ?1",
            params![account_key],
            read_row,
        )
        .optional()
        .map_err(db_error)?;
    match raw {
        Some(Ok(row)) => Ok(Some(row)),
        Some(Err(error)) => Err(error),
        None => Ok(None),
    }
}

fn read_row(row: &Row<'_>) -> Result<Result<ProviderCooldown, RoutingError>, rusqlite::Error> {
    let account_key: String = row.get(0)?;
    let status: String = row.get(1)?;
    let reason: Option<String> = row.get(2)?;
    let until_ts: Option<i64> = row.get(3)?;
    let updated_at: i64 = row.get(4)?;
    Ok(
        CooldownStatus::parse(&status).map(|status| ProviderCooldown {
            account_key,
            status,
            reason,
            until_ts,
            updated_at,
        }),
    )
}

fn db_error(error: rusqlite::Error) -> RoutingError {
    RoutingError::invalid_input(format!("provider_cooldown database error: {error}"))
}

#[cfg(test)]
#[path = "provider_cooldown_tests.rs"]
mod tests;
