//! Crash/restart recovery state for in-flight prompt turns.
//!
//! Every prompt turn records itself in `<app_data>/session-recovery.json`
//! (atomically replaced) before it runs, and clears itself on a normal
//! completion or user cancel. Anything still present when the host starts is
//! an orphan from a power loss, restart or crash:
//!
//! - foreground chats (`is_bot_task == false`) stay in the manual recovery list
//!   until the user clicks "Continue task" or "Dismiss";
//! - background bot tasks (`is_bot_task == true`) are resumed automatically at
//!   most once per `turn_id`. The attempt is persisted BEFORE the resume starts,
//!   so a second crash of the same turn parks it for manual handling instead of
//!   looping forever.
//!
//! The store is deliberately tiny and independent from the ACP manager/persistence
//! internals so the lifecycle hooks can call it from any carrier.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};

pub const RECOVERY_FILE_NAME: &str = "session-recovery.json";
/// Maximum number of automatic resumes allowed for one interrupted bot turn.
pub const AUTOMATIC_RECOVERY_LIMIT: usize = 1;
/// Maximum characters kept in [`InFlightTurnRecord::prompt_preview`].
pub const PROMPT_PREVIEW_MAX_CHARS: usize = 200;

/// Instruction sent to an agent resuming an interrupted turn (automatic bot
/// recovery and the foreground "Continue task" action share the same text).
pub const RECOVERY_CONTINUE_PROMPT: &str = "[System recovery] The previous run was interrupted by an app restart or power loss. Inspect the current workspace and state first, then continue and finish the interrupted task without redoing completed work.";

/// Persisted recovery state.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStore {
    /// In-flight turns keyed by session id (a session runs at most one turn).
    #[serde(default)]
    pub in_flight: HashMap<String, InFlightTurnRecord>,
    /// Automatic recovery attempts keyed by the turn's idempotency key.
    #[serde(default)]
    pub automatic_taken: HashMap<String, Vec<AutomaticRecoveryAttempt>>,
    /// Turns the user dismissed or already continued (never prompt again).
    #[serde(default)]
    pub dismissed_turns: HashSet<String>,
}

/// One prompt turn that was in flight when the host stopped.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InFlightTurnRecord {
    pub session_id: String,
    /// Unique idempotency key (`turn:{session_id}:{seq_or_ts}`).
    pub turn_id: String,
    pub started_at_ms: u64,
    pub prompt_preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_slug: Option<String>,
    #[serde(default)]
    pub is_bot_task: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_config_id: Option<String>,
}

/// One persisted automatic recovery attempt for a turn.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticRecoveryAttempt {
    pub turn_id: String,
    pub session_id: String,
    pub attempted_at_ms: u64,
}

/// Startup scan result: bot turns to auto-resume now, and everything left for
/// the user to decide manually.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StartupRecoveryPlan {
    pub automatic: Vec<InFlightTurnRecord>,
    pub manual: Vec<InFlightTurnRecord>,
}

/// JSON-file backed recovery store. Mutations are serialized under one write
/// lock and persisted with the shared same-directory atomic replacement.
pub struct SessionRecovery {
    path: PathBuf,
    state: RwLock<RecoveryStore>,
}

impl SessionRecovery {
    /// Open the store from an explicit JSON file path. A missing or unreadable
    /// file starts empty (the next mutation creates it).
    #[must_use]
    pub fn open(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let state = load_store(&path);
        Self {
            path,
            state: RwLock::new(state),
        }
    }

    /// Open `<app_data>/session-recovery.json`.
    #[must_use]
    pub fn open_in_dir(app_data: &Path) -> Self {
        Self::open(app_data.join(RECOVERY_FILE_NAME))
    }

    #[must_use]
    #[allow(dead_code)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn persist(&self, state: &RecoveryStore) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|error| format!("could not encode recovery store: {error}"))?;
        crate::acp::atomic_file::replace(&self.path, &bytes)
            .map_err(|error| format!("could not persist recovery store: {error}"))
    }

    /// Snapshot the persisted state (for tests and diagnostics).
    #[must_use]
    #[allow(dead_code)]
    pub fn snapshot(&self) -> RecoveryStore {
        self.state.read().clone()
    }

    /// Register a prompt turn as in flight. If the session already has a
    /// residual record (for example an auto-resumed turn that crashed again),
    /// its idempotency key is reused so the anti-loop guard sees the same
    /// `turn_id`. The prompt preview is safely truncated to 200 characters.
    pub fn record_turn_started(&self, mut record: InFlightTurnRecord) -> Result<(), String> {
        record.prompt_preview = truncate_prompt_preview(&record.prompt_preview);
        if record.turn_id.trim().is_empty() {
            record.turn_id = derive_turn_id(&record.session_id, None);
        }
        let mut state = self.state.write();
        if let Some(existing) = state.in_flight.get(&record.session_id) {
            if !existing.turn_id.trim().is_empty() {
                record.turn_id = existing.turn_id.clone();
            }
        }
        state
            .in_flight
            .insert(record.session_id.clone(), record);
        self.persist(&state)
    }

    /// Clear the in-flight record for `session_id` (normal completion or a
    /// user cancellation). Returns whether a record was present.
    pub fn clear_turn(&self, session_id: &str) -> Result<bool, String> {
        let mut state = self.state.write();
        let removed = state.in_flight.remove(session_id).is_some();
        if removed {
            self.persist(&state)?;
        }
        Ok(removed)
    }

    /// All interrupted records that need a manual user decision. Foreground
    /// chats are always listed; bot tasks only once their single automatic
    /// attempt has been taken (so a pending auto-resume is not offered twice).
    #[must_use]
    pub fn list_interrupted(&self) -> Vec<InFlightTurnRecord> {
        let state = self.state.read();
        let mut records: Vec<_> = state
            .in_flight
            .values()
            .filter(|record| !state.dismissed_turns.contains(&record.turn_id))
            .filter(|record| {
                !record.is_bot_task || automatic_attempts_exhausted(&state, &record.turn_id)
            })
            .cloned()
            .collect();
        records.sort_by_key(|left| std::cmp::Reverse(left.started_at_ms));
        records
    }

    /// Dismiss a foreground interruption permanently: the turn id is recorded
    /// in `dismissed_turns` and its in-flight record is removed. Idempotent.
    pub fn dismiss(&self, session_id: &str, turn_id: &str) -> Result<(), String> {
        self.close_manual_turn(session_id, turn_id)
    }

    /// The user chose "Continue task": record the turn as handled (so no stale
    /// banner can reappear) and remove the old in-flight marker. Idempotent.
    pub fn consume(&self, session_id: &str, turn_id: &str) -> Result<(), String> {
        self.close_manual_turn(session_id, turn_id)
    }

    fn close_manual_turn(&self, session_id: &str, turn_id: &str) -> Result<(), String> {
        let mut state = self.state.write();
        let mut changed = state.dismissed_turns.insert(turn_id.to_string());
        if state
            .in_flight
            .get(session_id)
            .is_some_and(|record| record.turn_id == turn_id)
        {
            state.in_flight.remove(session_id);
            changed = true;
        }
        // Safety: also drop any residual record carrying this turn id under a
        // different key so the stale marker can never resurrect the banner.
        let stale_sessions: Vec<String> = state
            .in_flight
            .iter()
            .filter(|(sid, record)| sid.as_str() != session_id && record.turn_id == turn_id)
            .map(|(sid, _)| sid.clone())
            .collect();
        for stale in stale_sessions {
            state.in_flight.remove(&stale);
            changed = true;
        }
        if changed {
            self.persist(&state)?;
        }
        Ok(())
    }

    /// Number of automatic recovery attempts persisted for a turn.
    #[must_use]
    #[allow(dead_code)]
    pub fn automatic_attempts(&self, turn_id: &str) -> usize {
        self.state
            .read()
            .automatic_taken
            .get(turn_id)
            .map_or(0, Vec::len)
    }

    /// Scan residual in-flight records at startup. Bot tasks with an unused
    /// automatic attempt are recorded in `automatic_taken` (persisted BEFORE
    /// any resume starts) and returned in `plan.automatic`; every other record
    /// is returned in `plan.manual`. The in-flight records themselves are kept
    /// until the recovery turn completes or the user handles them, so a second
    /// crash retains the same `turn_id`.
    pub fn plan_startup_recovery(&self) -> Result<StartupRecoveryPlan, String> {
        let mut state = self.state.write();
        let mut plan = StartupRecoveryPlan::default();
        let mut changed = false;
        let mut records: Vec<_> = state
            .in_flight
            .values()
            .filter(|record| !state.dismissed_turns.contains(&record.turn_id))
            .cloned()
            .collect();
        records.sort_by_key(|left| std::cmp::Reverse(left.started_at_ms));
        for record in records {
            if record.is_bot_task && !automatic_attempts_exhausted(&state, &record.turn_id) {
                state
                    .automatic_taken
                    .entry(record.turn_id.clone())
                    .or_default()
                    .push(AutomaticRecoveryAttempt {
                        turn_id: record.turn_id.clone(),
                        session_id: record.session_id.clone(),
                        attempted_at_ms: now_ms(),
                    });
                changed = true;
                plan.automatic.push(record);
            } else {
                plan.manual.push(record);
            }
        }
        if changed {
            self.persist(&state)?;
        }
        Ok(plan)
    }
}

fn load_store(path: &Path) -> RecoveryStore {
    match std::fs::read(path) {
        Ok(bytes) if !bytes.is_empty() => match serde_json::from_slice::<RecoveryStore>(&bytes) {
            Ok(store) => store,
            Err(error) => {
                log::warn!(
                    "[session-recovery] ignoring unreadable recovery store: {error}"
                );
                RecoveryStore::default()
            }
        },
        Ok(_) => RecoveryStore::default(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => RecoveryStore::default(),
        Err(error) => {
            log::warn!("[session-recovery] could not read recovery store: {error}");
            RecoveryStore::default()
        }
    }
}

fn automatic_attempts_exhausted(state: &RecoveryStore, turn_id: &str) -> bool {
    state
        .automatic_taken
        .get(turn_id)
        .is_some_and(|attempts| attempts.len() >= AUTOMATIC_RECOVERY_LIMIT)
}

/// Current epoch milliseconds (saturating to 0 if the clock is before 1970).
#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        })
}

static TURN_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Deterministic-shape idempotency key for one turn
/// (`turn:{session_id}:{client_turn_id_or_ts_seq}`).
#[must_use]
pub fn derive_turn_id(session_id: &str, client_turn_id: Option<&str>) -> String {
    if let Some(client) = client_turn_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return format!("turn:{session_id}:{client}");
    }
    let seq = TURN_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("turn:{session_id}:{}-{seq}", now_ms())
}

/// Safely truncate a prompt preview to at most 200 characters (on a character
/// boundary, never splitting UTF-8).
#[must_use]
pub fn truncate_prompt_preview(text: &str) -> String {
    text.trim()
        .chars()
        .take(PROMPT_PREVIEW_MAX_CHARS)
        .collect()
}

/// Flatten ACP content blocks into a short preview (text blocks only).
#[must_use]
pub fn prompt_preview_from_blocks(
    blocks: &[agent_client_protocol::schema::v1::ContentBlock],
) -> String {
    use agent_client_protocol::schema::v1::ContentBlock;
    let mut text = String::new();
    for block in blocks {
        if let ContentBlock::Text(content) = block {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(&content.text);
        }
    }
    truncate_prompt_preview(&text)
}

/// Extract `item_id` from a bot task `ref_id` (`item:<id>`).
#[must_use]
pub fn item_id_from_ref(ref_id: &str) -> Option<String> {
    ref_id
        .strip_prefix("item:")
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// Extract the config id from a persisted `config:<id>` stable namespace.
#[must_use]
pub fn agent_config_id_from_namespace(namespace: Option<&str>) -> Option<String> {
    namespace
        .and_then(|value| value.strip_prefix("config:"))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

static INSTALLED: OnceLock<Arc<SessionRecovery>> = OnceLock::new();

/// Install the process-wide recovery store under `<app_data_dir>`. Repeated
/// calls return the first installed instance.
pub fn install(app_data_dir: &Path) -> Arc<SessionRecovery> {
    INSTALLED
        .get_or_init(|| Arc::new(SessionRecovery::open_in_dir(app_data_dir)))
        .clone()
}

/// The installed recovery store, when the host initialized it.
#[must_use]
pub fn installed() -> Option<Arc<SessionRecovery>> {
    INSTALLED.get().cloned()
}

/// Lifecycle hook: record a prompt turn start. No-op when no store is installed.
pub fn record_turn_started_global(record: InFlightTurnRecord) {
    let Some(store) = installed() else {
        return;
    };
    let session_id = record.session_id.clone();
    if let Err(error) = store.record_turn_started(record) {
        log::warn!(
            "[session-recovery] could not persist in-flight turn for session {}: {error}",
            crate::logging::redact_session_id(&session_id)
        );
    }
}

/// Lifecycle hook: clear a finished or cancelled prompt turn. No-op when no
/// store is installed.
pub fn clear_turn_global(session_id: &str) {
    let Some(store) = installed() else {
        return;
    };
    if let Err(error) = store.clear_turn(session_id) {
        log::warn!(
            "[session-recovery] could not clear in-flight turn for session {}: {error}",
            crate::logging::redact_session_id(session_id)
        );
    }
}

/// Startup recovery scan: auto-resume eligible bot turns (bounded by the
/// one-attempt guard) and leave foreground/manual records for the UI banner.
/// Bound item notes are best-effort for bot turns that need manual handling.
pub async fn run_startup_recovery(
    recovery: Arc<SessionRecovery>,
    app_data: PathBuf,
    driver: Arc<crate::bots::dispatch::AcpBotDriver>,
) {
    let plan = match recovery.plan_startup_recovery() {
        Ok(plan) => plan,
        Err(error) => {
            log::warn!("[session-recovery] startup scan failed: {error}");
            return;
        }
    };
    if plan.automatic.is_empty() && plan.manual.is_empty() {
        return;
    }
    log::info!(
        "[session-recovery] startup scan found {} automatic and {} manual interrupted turn(s)",
        plan.automatic.len(),
        plan.manual.len()
    );
    for record in plan.manual.iter().filter(|record| record.is_bot_task) {
        note_manual_bot_recovery(
            &app_data,
            record,
            "automatic recovery already ran once; not retrying automatically",
        );
    }
    for record in plan.automatic {
        let driver = Arc::clone(&driver);
        let app_data = app_data.clone();
        tokio::spawn(async move {
            log::info!(
                "[session-recovery] auto-resuming interrupted bot turn for session {}",
                crate::logging::redact_session_id(&record.session_id)
            );
            if let Err(error) = driver.recover_interrupted_turn(&record).await {
                log::warn!(
                    "[session-recovery] auto-resume failed for session {}: {error}",
                    crate::logging::redact_session_id(&record.session_id)
                );
                note_manual_bot_recovery(&app_data, &record, &error);
            }
        });
    }
}

fn note_manual_bot_recovery(
    app_data: &Path,
    record: &InFlightTurnRecord,
    reason: &str,
) {
    let (Some(_slug), Some(item_id)) = (
        record.bot_slug.as_deref(),
        record.item_id.as_deref(),
    ) else {
        return;
    };
    let Ok(items) = crate::bots::items::BotItems::open(app_data) else {
        return;
    };
    let Ok(Some(item)) = items.find_item(item_id) else {
        return;
    };
    if item.status.is_closed() {
        return;
    }
    let body = format!(
        "System recovery: this background task was interrupted by a restart or power loss ({reason}). It will not run again automatically; open the task chat to continue manually."
    );
    if let Err(error) = items.comment(
        &item.bot_slug,
        &item.id,
        &body,
        crate::bots::items::ItemAuthorKind::System,
        now_ms() as i64,
    ) {
        log::debug!("[session-recovery] could not note item {item_id}: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let root = std::env::temp_dir().join(format!(
            "termul-session-recovery-{label}-{nanos}-{}",
            TURN_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn record(session_id: &str, turn_id: &str, is_bot_task: bool) -> InFlightTurnRecord {
        InFlightTurnRecord {
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            started_at_ms: 1_700_000_000_000,
            prompt_preview: format!("prompt for {session_id}"),
            bot_slug: is_bot_task.then(|| "dev".to_string()),
            is_bot_task,
            item_id: is_bot_task.then(|| "item-1".to_string()),
            cwd: Some("/work".to_string()),
            agent_config_id: Some("config-1".to_string()),
        }
    }

    #[test]
    fn record_turn_started_persists_and_complete_or_cancel_clears() {
        let root = temp_root("lifecycle");
        let store = SessionRecovery::open_in_dir(&root);

        let mut started = record("sess-1", "turn:sess-1:t1", false);
        started.prompt_preview = format!("  {}  ", "x".repeat(260));
        store.record_turn_started(started).unwrap();

        // Persisted immediately: a fresh process reading the file sees it.
        let reopened = SessionRecovery::open_in_dir(&root);
        let in_flight = reopened.snapshot().in_flight;
        let saved = in_flight.get("sess-1").expect("in-flight turn is durable");
        assert_eq!(saved.turn_id, "turn:sess-1:t1");
        assert_eq!(saved.prompt_preview.chars().count(), PROMPT_PREVIEW_MAX_CHARS);
        assert!(!saved.prompt_preview.starts_with(' '));
        assert!(!saved.is_bot_task);

        // Normal completion clears it from disk.
        assert!(reopened.clear_turn("sess-1").unwrap());
        assert!(SessionRecovery::open_in_dir(&root)
            .snapshot()
            .in_flight
            .is_empty());

        // A user cancel uses the same clear path (and is idempotent).
        let second = SessionRecovery::open_in_dir(&root);
        second
            .record_turn_started(record("sess-2", "turn:sess-2:t2", false))
            .unwrap();
        second.clear_turn("sess-2").unwrap();
        assert!(!second.clear_turn("sess-2").unwrap());
        assert!(SessionRecovery::open_in_dir(&root)
            .snapshot()
            .in_flight
            .is_empty());
    }

    #[test]
    fn restart_detects_residual_in_flight_as_orphaned_interruption() {
        let root = temp_root("restart");
        {
            let store = SessionRecovery::open_in_dir(&root);
            store
                .record_turn_started(record("sess-chat", "turn:sess-chat:1", false))
                .unwrap();
        }
        // Simulated new process: the previous process' in-memory state is gone,
        // only the JSON file remains. With no live processes, residual records
        // are orphaned interrupted turns.
        let restarted = SessionRecovery::open_in_dir(&root);
        let plan = restarted.plan_startup_recovery().unwrap();
        assert!(plan.automatic.is_empty());
        assert_eq!(plan.manual.len(), 1);
        assert_eq!(plan.manual[0].turn_id, "turn:sess-chat:1");
        // Foreground chats are offered in the manual list, not auto-resumed.
        assert_eq!(restarted.list_interrupted().len(), 1);
        assert!(restarted.snapshot().automatic_taken.is_empty());
    }

    #[test]
    fn bot_task_auto_resumes_once_and_a_second_crash_does_not_loop() {
        let root = temp_root("bot-once");
        {
            let store = SessionRecovery::open_in_dir(&root);
            store
                .record_turn_started(record("sess-bot", "turn:sess-bot:bot1", true))
                .unwrap();
            let first = store.plan_startup_recovery().unwrap();
            assert_eq!(first.automatic.len(), 1);
            assert_eq!(first.automatic[0].turn_id, "turn:sess-bot:bot1");
            assert!(first.manual.is_empty());
            assert_eq!(store.automatic_attempts("turn:sess-bot:bot1"), 1);
            // The auto attempt is persisted immediately, and the in-flight
            // record remains until the resumed turn finishes.
            assert_eq!(
                SessionRecovery::open_in_dir(&root).automatic_attempts("turn:sess-bot:bot1"),
                1
            );
            assert!(store.snapshot().in_flight.contains_key("sess-bot"));
        }

        // The auto-resumed turn crashes again before completing. Same turn id
        // survives (in-flight record was not cleared).
        let restarted = SessionRecovery::open_in_dir(&root);
        assert_eq!(
            restarted.snapshot().in_flight["sess-bot"].turn_id,
            "turn:sess-bot:bot1"
        );
        let second = restarted.plan_startup_recovery().unwrap();
        assert!(
            second.automatic.is_empty(),
            "second crash must not auto-resume the same turn again"
        );
        assert_eq!(second.manual.len(), 1);
        assert_eq!(second.manual[0].turn_id, "turn:sess-bot:bot1");
        assert_eq!(
            SessionRecovery::open_in_dir(&root).automatic_attempts("turn:sess-bot:bot1"),
            1,
            "the guard never records a second automatic attempt"
        );
        // It is now offered for manual handling too.
        assert_eq!(restarted.list_interrupted().len(), 1);
    }

    #[test]
    fn re_recorded_turn_keeps_the_same_turn_id_across_recovery_cycles() {
        let root = temp_root("reuse-key");
        let store = SessionRecovery::open_in_dir(&root);
        store
            .record_turn_started(record("sess-bot", "turn:sess-bot:same", true))
            .unwrap();
        store.plan_startup_recovery().unwrap();
        // Starting the recovery prompt again on the same session must reuse the
        // existing idempotency key instead of minting a fresh one.
        let mut next = record("sess-bot", "turn:sess-bot:new", true);
        next.prompt_preview = "recovery prompt".to_string();
        store.record_turn_started(next).unwrap();
        assert_eq!(store.snapshot().in_flight["sess-bot"].turn_id, "turn:sess-bot:same");
        assert_eq!(store.plan_startup_recovery().unwrap().automatic.len(), 0);
    }

    #[test]
    fn dismiss_and_consume_are_idempotent_and_persisted() {
        let root = temp_root("manual");
        let store = SessionRecovery::open_in_dir(&root);
        store
            .record_turn_started(record("sess-a", "turn:sess-a:1", false))
            .unwrap();
        store.dismiss("sess-a", "turn:sess-a:1").unwrap();
        assert!(store.list_interrupted().is_empty());
        // Repeated dismiss is a harmless no-op and stays persisted.
        store.dismiss("sess-a", "turn:sess-a:1").unwrap();
        let reopened = SessionRecovery::open_in_dir(&root);
        assert!(reopened.snapshot().in_flight.is_empty());
        assert!(reopened.snapshot().dismissed_turns.contains("turn:sess-a:1"));
        assert!(reopened.list_interrupted().is_empty());

        store
            .record_turn_started(record("sess-b", "turn:sess-b:2", false))
            .unwrap();
        store.consume("sess-b", "turn:sess-b:2").unwrap();
        store.consume("sess-b", "turn:sess-b:2").unwrap();
        let reopened = SessionRecovery::open_in_dir(&root);
        assert!(reopened.snapshot().in_flight.is_empty());
        assert!(reopened.snapshot().dismissed_turns.contains("turn:sess-b:2"));
        assert!(reopened.list_interrupted().is_empty());
    }

    #[test]
    fn helper_derivations_are_stable_and_bounded() {
        assert_eq!(
            derive_turn_id("sess", Some("client-123")),
            "turn:sess:client-123"
        );
        assert!(derive_turn_id("sess", None).starts_with("turn:sess:"));
        assert_eq!(item_id_from_ref("item:42"), Some("42".to_string()));
        assert_eq!(item_id_from_ref("thread:42"), None);
        assert_eq!(
            agent_config_id_from_namespace(Some("config:claude")),
            Some("claude".to_string())
        );
        let preview = truncate_prompt_preview(&"é".repeat(300));
        assert_eq!(preview.chars().count(), PROMPT_PREVIEW_MAX_CHARS);
    }
}
