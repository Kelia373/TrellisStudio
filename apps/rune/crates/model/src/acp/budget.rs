//! Global chat-history byte budget enforcement for the ACP model, ported from
//! `node_modules`-free renderer logic in `slices/transcript.ts`,
//! `transcript-releasability.ts` and `chat-history-budget.ts`.
//!
//! The renderer keeps one global budget over every session's retained
//! transcript maps. Over budget it first evicts whole host-confirmed cold
//! sessions, then trims host-confirmed prefixes / recoverable old tool cards
//! from sessions whose host payload is cached — probing the host at most once
//! per content version and never when no reclaimable prefix exists.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

use super::transcript::HistoryPayload;
use super::types::{ChatMessage, Object, PlanEntry, Role, Session, SessionStatus};
use super::{Effect, Env, State, js, window};

/// Default global transcript byte budget (64 MiB).
pub(crate) const CHAT_TRANSCRIPT_BYTE_BUDGET: f64 = 64.0 * 1024.0 * 1024.0;

/// What a host-authored payload proved is durable for a session.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct HostCoverage {
    /// Durable confirmation watermark (`durableSeq` / `durable_watermark`).
    pub(crate) last_seq: f64,
    pub(crate) log_epoch: Option<String>,
    pub(crate) message_ids: BTreeSet<String>,
    pub(crate) tool_call_ids: BTreeSet<String>,
}

fn coverage_entry<'a>(
    book: &'a mut super::Book,
    session_id: &str,
    epoch: Option<String>,
) -> &'a mut HostCoverage {
    if let Some(existing) = book.host_coverage.get(session_id)
        && existing.log_epoch == epoch
    {
        return book.host_coverage.get_mut(session_id).expect("checked above");
    }
    book.host_coverage.insert(
        session_id.to_owned(),
        HostCoverage {
            last_seq: 0.0,
            log_epoch: epoch,
            message_ids: BTreeSet::new(),
            tool_call_ids: BTreeSet::new(),
        },
    );
    book.host_coverage.get_mut(session_id).expect("just inserted")
}

/// The renderer's cached host payload for a session (its ids and messages,
/// which decide whether an older page exists to backfill a trimmed card).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct CachedPayload {
    pub(crate) payload: Value,
    pub(crate) tool_call_ids: BTreeSet<String>,
}

/// A session's transcript content version, used to avoid re-probing the same
/// unchanged content after a no-progress budget pass.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct ProbeVersion {
    pub(crate) messages: Option<Vec<ChatMessage>>,
    pub(crate) tool_calls: Option<Vec<Object>>,
    pub(crate) agent_switches: Option<Vec<Value>>,
    pub(crate) plans: Option<Vec<PlanEntry>>,
    pub(crate) commands: Option<Vec<Value>>,
}

impl ProbeVersion {
    fn of(state: &State, session_id: &str) -> Self {
        Self {
            messages: state.messages.get(session_id).cloned(),
            tool_calls: state.tool_calls.get(session_id).cloned(),
            agent_switches: state.agent_switches.get(session_id).cloned(),
            plans: state.plans.get(session_id).cloned(),
            commands: state.commands.get(session_id).cloned(),
        }
    }
}

/// Record the host-confirmed coverage of a durable host payload (the
/// equivalent of `noteHostConfirmedPayload` + `maxPayloadSeq`).
pub(crate) fn record_payload_coverage(
    book: &mut super::Book,
    session_id: &str,
    payload: &Value,
) {
    // Unified history decoder: a raw payload is decoded through the same
    // `HistoryPayload` shape as payload install/scroll-back.
    let Ok(history) = serde_json::from_value::<HistoryPayload>(payload.clone()) else {
        return;
    };
    record_history_payload_coverage(book, session_id, &history);
}

/// The cached-payload tool ids from a host payload read.
pub(crate) fn cached_payload_from(payload: &Value) -> CachedPayload {
    let mut cached = CachedPayload {
        payload: payload.clone(),
        tool_call_ids: BTreeSet::new(),
    };
    if let Some(calls) = payload.get("toolCalls").and_then(Value::as_array) {
        for call in calls {
            if let Some(id) = call
                .as_object()
                .and_then(|call| call.get("toolCallId"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                cached.tool_call_ids.insert(id.to_owned());
            }
        }
    }
    cached
}

/// `noteHistoryWatermark` coverage side (the same ids/watermark as the raw
/// payload helper, over the typed `HistoryPayload`).
pub(crate) fn record_history_payload_coverage(
    book: &mut super::Book,
    session_id: &str,
    payload: &HistoryPayload,
) {
    // Durability comes ONLY from the host's explicit `metadata.durableSeq`
    // (aligned with `durable_watermark`); never from `lastSeq` or the payload's
    // own record seqs. An absent durableSeq confirms nothing.
    let Some(durable) = payload
        .metadata
        .durable_seq
        .filter(|seq| seq.is_finite())
        .map(|seq| seq.max(0.0))
    else {
        return;
    };
    let epoch = payload
        .metadata
        .log_epoch
        .clone()
        .filter(|epoch| !epoch.is_empty());
    let coverage = coverage_entry(book, session_id, epoch);
    coverage.last_seq = coverage.last_seq.max(durable);
    for message in payload.decoded_messages() {
        if message.id.is_empty() {
            continue;
        }
        let seq = message.host_seq.or(message.seq).filter(|seq| seq.is_finite());
        if seq.is_some_and(|seq| seq > durable) {
            continue;
        }
        coverage.message_ids.insert(message.id);
    }
    for call in payload.decoded_tool_calls() {
        let Some(id) = call
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let seq = js::finite(call.get("seq"));
        if seq.is_some_and(|seq| seq > durable) {
            continue;
        }
        coverage.tool_call_ids.insert(id.to_owned());
    }
}

/// `measuredJsonBytes`: UTF-8 bytes of the JSON-shaped record, without object
/// order or `JSON.stringify` side effects.
fn measured_json_bytes(value: &Value) -> f64 {
    match value {
        Value::Null => 4.0,
        Value::Bool(true) => 4.0,
        Value::Bool(false) => 5.0,
        Value::Number(number) => {
            let text = if number.is_f64() {
                number
                    .as_f64()
                    .map_or_else(|| number.to_string(), crate::js_number)
            } else {
                number.to_string()
            };
            text.len() as f64
        }
        Value::String(text) => (text.len() + 2) as f64,
        Value::Array(items) => {
            let mut bytes = 2.0;
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    bytes += 1.0;
                }
                bytes += measured_json_bytes(item);
            }
            bytes
        }
        Value::Object(map) => {
            let mut bytes = 2.0;
            let mut count = 0usize;
            for (key, entry) in map {
                if count > 0 {
                    bytes += 1.0;
                }
                count += 1;
                bytes += (key.len() + 3) as f64 + measured_json_bytes(entry);
            }
            bytes
        }
    }
}

fn value_of<T: serde::Serialize>(value: &T) -> Option<Value> {
    serde_json::to_value(value).ok()
}

/// UTF-8 JSON bytes of one chat message (the backfill allowance unit).
pub(crate) fn message_bytes(message: &ChatMessage) -> f64 {
    value_of(message).map_or(0.0, |value| measured_json_bytes(&value))
}

/// UTF-8 JSON bytes of one tool call (the backfill allowance unit).
pub(crate) fn tool_call_bytes(call: &Object) -> f64 {
    measured_json_bytes(&Value::Object(call.clone()))
}

/// Add a just-restored older page's bytes to the session's scroll-back
/// allowance. `clearSessionBackfill` releases it.
pub(crate) fn add_backfill_protected(book: &mut super::Book, session_id: &str, bytes: f64) {
    if bytes <= 0.0 {
        return;
    }
    let allowance = book
        .backfill_protected_bytes
        .entry(session_id.to_owned())
        .or_insert(0.0);
    *allowance += bytes;
}

/// The host-seq interval of older history a scroll-up can actually backfill
/// for the current window head (mirrors `hostBackfillIntervalForHead`).
fn host_backfill_interval_for_head(
    payload: &Value,
    head: &ChatMessage,
) -> Option<(f64, f64)> {
    let rows = super::history_install::renderable_rows(payload);
    let head_seq = head.host_seq.or(head.seq).filter(|seq| seq.is_finite());
    let index = super::older::anchor_index(&rows, &head.id, head_seq)?;
    if index == 0 {
        return None;
    }
    let end = head
        .host_seq
        .or(head.seq)
        .or_else(|| rows.get(index).and_then(|row| row.host_seq.or(row.seq)))
        .filter(|seq| seq.is_finite())?;
    let start = rows[..index]
        .iter()
        .filter_map(|row| row.host_seq.or(row.seq).filter(|seq| seq.is_finite()))
        .fold(None::<f64>, |least, seq| Some(least.map_or(seq, |least| least.min(seq))))?;
    (start < end).then_some((start, end))
}

/// Tool-card ids the budget may release: present in the cached host payload
/// AND with a host seq strictly inside the older page interval before `head`.
/// A page-head-only chat has no such interval and keeps every card.
fn recoverable_host_tool_call_ids(
    payload: Option<&Value>,
    head: Option<&ChatMessage>,
) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let (Some(payload), Some(head)) = (payload, head) else {
        return ids;
    };
    let Some((start, end)) = host_backfill_interval_for_head(payload, head) else {
        return ids;
    };
    let Some(calls) = payload.get("toolCalls").and_then(Value::as_array) else {
        return ids;
    };
    for call in calls {
        let Some(object) = call.as_object() else {
            continue;
        };
        let Some(id) = object
            .get("toolCallId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let Some(seq) = js::finite(object.get("seq")) else {
            continue;
        };
        if seq >= start && seq < end {
            ids.insert(id.to_owned());
        }
    }
    ids
}

fn session_bytes(state: &State, session_id: &str) -> f64 {
    let mut bytes = 0.0;
    if let Some(messages) = state.messages.get(session_id) {
        for message in messages {
            if let Some(value) = value_of(message) {
                bytes += measured_json_bytes(&value);
            }
        }
    }
    if let Some(calls) = state.tool_calls.get(session_id) {
        for call in calls {
            bytes += measured_json_bytes(&Value::Object(call.clone()));
        }
    }
    if let Some(switches) = state.agent_switches.get(session_id)
        && !switches.is_empty()
        && let Some(value) = value_of(switches)
    {
        bytes += measured_json_bytes(&value);
    }
    if let Some(plans) = state.plans.get(session_id)
        && !plans.is_empty()
        && let Some(value) = value_of(plans)
    {
        bytes += measured_json_bytes(&value);
    }
    if let Some(commands) = state.commands.get(session_id)
        && !commands.is_empty()
        && let Some(value) = value_of(commands)
    {
        bytes += measured_json_bytes(&value);
    }
    bytes
}

pub(crate) fn touch_recency(book: &mut super::Book, session_id: &str) {
    book.transcript_recency_counter += 1.0;
    book.transcript_recency
        .insert(session_id.to_owned(), book.transcript_recency_counter);
}

fn session_created_at(session: &Session) -> f64 {
    js::finite(session.rest.get("createdAt")).unwrap_or(0.0)
}

fn session_recency(state: &State, session_id: &str) -> f64 {
    if let Some(touched) = state.book.transcript_recency.get(session_id) {
        return *touched;
    }
    state
        .sessions
        .get(session_id)
        .map_or(0.0, session_created_at)
}

fn is_session_viewed_for_budget(state: &State, session_id: &str) -> bool {
    if state.active_session_id.as_deref() == Some(session_id) {
        return true;
    }
    // The app can keep the active chat in the workspace without having synced
    // `activeSessionId` yet; an open chat tab that is the only visible chat is
    // still protected from whole-session eviction.
    state.active_session_id.is_none() && state.book.open_chat_tabs.contains(session_id)
}

fn session_background_command_running(session: &Session) -> bool {
    session
        .background_commands
        .as_ref()
        .and_then(|commands| commands.get("commands"))
        .and_then(Value::as_array)
        .is_some_and(|commands| {
            commands
                .iter()
                .any(|command| command.get("state").and_then(Value::as_str) == Some("running"))
        })
}

fn has_pending_for_session(record: &BTreeMap<String, Value>, session_id: &str) -> bool {
    record.values().any(|item| {
        item.get("sessionId")
            .and_then(Value::as_str)
            .is_some_and(|id| id == session_id)
    })
}

/// `isAcpSessionProtected` over the fields this model holds.
fn is_session_protected(state: &State, session_id: &str) -> bool {
    if session_id.is_empty() {
        return false;
    }
    if state.launching_session_ids.contains_key(session_id) {
        return true;
    }
    if session_id.starts_with("launch-")
        && !state
            .session_index
            .iter()
            .any(|entry| entry.get("id").and_then(Value::as_str) == Some(session_id))
    {
        return true;
    }
    if state.prompt_command_states.contains_key(session_id) {
        return true;
    }
    if state.prepared_sessions.values().any(|id| id == session_id) {
        return true;
    }
    if state
        .prompt_queues
        .get(session_id)
        .is_some_and(|queue| !queue.is_empty())
    {
        return true;
    }
    if state
        .pending_permissions
        .values()
        .any(|pending| pending.session_id == session_id)
        || state
            .pending_questions
            .values()
            .any(|pending| pending.session_id == session_id)
        || state
            .pending_elicitations
            .values()
            .any(|pending| pending.session_id == session_id)
        || has_pending_for_session(&state.pending_mcp_installs, session_id)
        || has_pending_for_session(&state.pending_browser_consents, session_id)
    {
        return true;
    }
    let Some(session) = state.sessions.get(session_id) else {
        return false;
    };
    if session.status == SessionStatus::Initializing {
        return true;
    }
    if session.replaying.is_some() {
        return true;
    }
    if session.turn_busy() {
        return true;
    }
    if session_background_command_running(session) {
        return true;
    }
    state
        .tool_calls
        .get(session_id)
        .is_some_and(|calls| calls.iter().any(|call| is_running_subagent(call)))
}

fn is_running_subagent(call: &Object) -> bool {
    call.get("subagent")
        .and_then(|subagent| subagent.get("activity"))
        .and_then(Value::as_str)
        .is_some_and(|activity| activity == "running" || activity == "requires_action")
}

fn has_protected_transcript_content(state: &State, session_id: &str) -> bool {
    if is_session_protected(state, session_id) {
        return true;
    }
    if state
        .messages
        .get(session_id)
        .is_some_and(|messages| messages.iter().any(|message| message.streaming))
    {
        return true;
    }
    state
        .tool_calls
        .get(session_id)
        .is_some_and(|calls| calls.iter().any(|call| tool_call_unpersisted_live(call)))
}

fn tool_call_unpersisted_live(call: &Object) -> bool {
    if is_running_subagent(call) {
        return true;
    }
    if call.get("restoredSummary") == Some(&Value::Bool(true)) {
        return false;
    }
    let status = call.get("status").and_then(Value::as_str);
    status != Some("completed") && status != Some("failed")
}

fn message_confirmed(coverage: &HostCoverage, message: &ChatMessage) -> bool {
    if message.streaming {
        return false;
    }
    // Only the host envelope seq (proven by a same-epoch payload read-back
    // watermark) or a message id the host payload carried confirms a message.
    // The renderer-local `seq` counter is never durability proof.
    if let Some(host_seq) = message.host_seq.filter(|seq| seq.is_finite() && *seq > 0.0) {
        return host_seq <= coverage.last_seq;
    }
    coverage.message_ids.contains(&message.id)
}

fn tool_call_confirmed(coverage: &HostCoverage, call: &Object) -> bool {
    // A tool call's seq may be the local arrival counter; only an id in the
    // host-projected payload proves the card is restorable.
    let id = call
        .get("toolCallId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    coverage.tool_call_ids.contains(id)
}

fn coverage_matches_session_epoch(
    state: &State,
    session_id: &str,
    coverage: &HostCoverage,
) -> bool {
    let current = state
        .session_index
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str) == Some(session_id))
        .and_then(|entry| entry.get("logEpoch"))
        .and_then(Value::as_str)
        .filter(|epoch| !epoch.is_empty());
    current.is_none_or(|current| coverage.log_epoch.as_deref() == Some(current))
}

fn transcript_covered_by_host(state: &State, session_id: &str) -> bool {
    let Some(coverage) = state.book.host_coverage.get(session_id) else {
        return false;
    };
    if !coverage_matches_session_epoch(state, session_id, coverage) {
        return false;
    }
    if let Some(messages) = state.messages.get(session_id)
        && !messages
            .iter()
            .all(|message| message_confirmed(coverage, message))
    {
        return false;
    }
    if let Some(calls) = state.tool_calls.get(session_id)
        && !calls
            .iter()
            .all(|call| tool_call_confirmed(coverage, call))
    {
        return false;
    }
    if let Some(switches) = state.agent_switches.get(session_id)
        && switches.iter().any(|record| {
            js::finite(record.get("seq")).is_none_or(|seq| seq > coverage.last_seq)
        })
    {
        return false;
    }
    if let Some(point) = state.commands_seq.get(session_id)
        && (point.seq as f64) > coverage.last_seq
    {
        return false;
    }
    true
}

fn can_release_transcript(state: &State, session_id: &str, host_persistence: bool) -> bool {
    host_persistence
        && !has_protected_transcript_content(state, session_id)
        && transcript_covered_by_host(state, session_id)
}

fn local_seq_of(message: &ChatMessage) -> Option<f64> {
    message
        .seq
        .filter(|seq| seq.is_finite())
        .or_else(|| message.host_seq.filter(|seq| seq.is_finite()))
}

fn protected_tail_start_index(state: &State, session_id: &str) -> usize {
    let Some(messages) = state.messages.get(session_id) else {
        return 0;
    };
    if messages.is_empty() {
        return 0;
    }
    let mut start = messages.len() - 1;
    let mut tail = messages.len() - 1;
    loop {
        if !messages[tail].streaming {
            break;
        }
        start = tail;
        if tail == 0 {
            break;
        }
        tail -= 1;
    }
    let session = state.sessions.get(session_id);
    let busy = is_session_protected(state, session_id)
        || session.is_some_and(|session| {
            session
                .open_turn_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
                || session.active_turn
                || session.agent_working == Some(true)
        });
    let last_user = messages.iter().rposition(|message| message.role == Role::User);
    if busy && let Some(index) = last_user {
        start = start.min(index);
    }
    if messages
        .last()
        .is_some_and(|message| message.role == Role::User)
        && let Some(index) = last_user
    {
        start = start.min(index);
    }
    start.min(messages.len() - 1)
}

fn protected_turn_tool_cutoff(state: &State, session_id: &str) -> f64 {
    let session = state.sessions.get(session_id);
    let busy = is_session_protected(state, session_id)
        || session.is_some_and(|session| {
            session
                .open_turn_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
                || session.active_turn
                || session.agent_working == Some(true)
        });
    if !busy {
        return f64::INFINITY;
    }
    let Some(messages) = state.messages.get(session_id) else {
        return f64::NEG_INFINITY;
    };
    let Some(index) = messages.iter().rposition(|message| message.role == Role::User) else {
        return f64::NEG_INFINITY;
    };
    local_seq_of(&messages[index]).unwrap_or(f64::NEG_INFINITY)
}

fn droppable_tool_call(call: &Object) -> bool {
    if call.get("restoredSummary") == Some(&Value::Bool(true)) {
        return false;
    }
    if call.get("subagent").is_some() {
        return false;
    }
    matches!(
        call.get("status").and_then(Value::as_str),
        Some("completed" | "failed")
    )
}

/// `fileChangeSummary`: path-only path/kind/status/stamps summary (plus the
/// edit diff stat) for a trimmed file-changing call; null for other calls.
fn file_change_summary(call: &Object) -> Option<Object> {
    let kind = call.get("kind").and_then(Value::as_str)?;
    if kind != "edit" && kind != "delete" && kind != "move" {
        return None;
    }
    let paths = window::changed_paths(call);
    if paths.is_empty() {
        return None;
    }
    let id = call.get("toolCallId")?.clone();
    let mut summary = Object::new();
    summary.insert("toolCallId".to_owned(), id);
    summary.insert("kind".to_owned(), json!(kind));
    summary.insert(
        "locations".to_owned(),
        Value::Array(paths.into_iter().map(|path| json!({ "path": path })).collect()),
    );
    summary.insert("restoredSummary".to_owned(), json!(true));
    if let Some(status) = call.get("status")
        && !status.is_null()
    {
        summary.insert("status".to_owned(), status.clone());
    }
    if let Some(seq) = call.get("seq").filter(|seq| seq.is_number()) {
        summary.insert("seq".to_owned(), seq.clone());
    }
    if let Some(timestamp) = call.get("timestamp").filter(|ts| ts.is_number()) {
        summary.insert("timestamp".to_owned(), timestamp.clone());
    }
    if kind == "edit"
        && let Some(diff_stat) = window::diff_stat(call, kind)
    {
        summary.insert("diffStat".to_owned(), diff_stat);
    }
    Some(summary)
}

impl State {
    fn probe_version(&self, session_id: &str) -> ProbeVersion {
        ProbeVersion::of(self, session_id)
    }

    fn is_probe_exhausted(&self, session_id: &str) -> bool {
        self.book
            .probe_exhausted
            .get(session_id)
            .is_some_and(|recorded| *recorded == self.probe_version(session_id))
    }

    fn mark_probe_exhausted(&mut self, session_id: &str) {
        self.book
            .probe_exhausted
            .insert(session_id.to_owned(), self.probe_version(session_id));
    }

    fn ensure_payload_for_trim(
        &mut self,
        session_id: &str,
        env: &Env<'_>,
        fx: &mut Vec<Effect>,
    ) -> bool {
        if !env.host_persistence {
            return false;
        }
        if self.book.untrimmable_sessions.contains(session_id) {
            return false;
        }
        if self.is_probe_exhausted(session_id) {
            return false;
        }
        if self.book.cached_payloads.contains_key(session_id) {
            return self.book.host_coverage.contains_key(session_id);
        }
        if self.book.probe_in_flight.contains(session_id) {
            return false;
        }
        self.book.probe_in_flight.insert(session_id.to_owned());
        fx.push(Effect::ReadSessionPayload {
            session_id: session_id.to_owned(),
            read: window::PayloadRead::Trim,
        });
        false
    }

    /// A budget probe resolved: cache the payload (and note coverage) or mark
    /// the session untrimmable, exactly like `ensurePayloadForTrim`'s promise
    /// chain in the renderer.
    pub(crate) fn on_trim_payload(
        &mut self,
        session_id: &str,
        outcome: window::PayloadReadOutcome,
        fx: &mut Vec<Effect>,
    ) {
        self.book.probe_in_flight.remove(session_id);
        match outcome {
            Ok(Some(payload)) => {
                if !self.messages.contains_key(session_id) {
                    return;
                }
                self.book
                    .cached_payloads
                    .insert(session_id.to_owned(), cached_payload_from(&payload));
                record_payload_coverage(&mut self.book, session_id, &payload);
                self.book.force_budget = true;
            }
            Ok(None) => {
                if !self.messages.contains_key(session_id) {
                    return;
                }
                self.book.untrimmable_sessions.insert(session_id.to_owned());
                fx.push(Effect::warn(
                    "acp.store",
                    format!(
                        "Transcript budget trim skipped for session {session_id}: no durable history"
                    ),
                ));
            }
            Err(message) => {
                // `String(err)` of the recorder's Error reply.
                fx.push(Effect::warn(
                    "acp.store",
                    format!("Durability probe failed for session {session_id}: Error: {message}"),
                ));
            }
        }
    }

    /// `enforceTranscriptMemoryBudget`.
    pub(crate) fn enforce_transcript_budget(&mut self, env: &Env<'_>, fx: &mut Vec<Effect>) {
        let budget = env.transcript_budget.unwrap_or(CHAT_TRANSCRIPT_BYTE_BUDGET);
        let mut sizes = BTreeMap::<String, f64>::new();
        let mut ids = BTreeSet::<String>::new();
        ids.extend(self.messages.keys().cloned());
        ids.extend(self.tool_calls.keys().cloned());
        ids.extend(self.agent_switches.keys().cloned());
        ids.extend(self.plans.keys().cloned());
        ids.extend(self.commands.keys().cloned());
        for id in ids {
            let bytes = session_bytes(self, &id);
            if bytes > 0.0 {
                sizes.insert(id, bytes);
            }
        }
        let current_total = |sizes: &BTreeMap<String, f64>| -> f64 { sizes.values().sum() };
        let counted_total = |sizes: &BTreeMap<String, f64>,
                             allowances: &BTreeMap<String, f64>|
         -> f64 {
            let mut protected = 0.0;
            for (id, allowance) in allowances {
                protected += allowance.min(sizes.get(id).copied().unwrap_or(0.0));
            }
            (current_total(sizes) - protected).max(0.0)
        };
        if counted_total(&sizes, &self.book.backfill_protected_bytes) <= budget {
            return;
        }
        let mut evicted = Vec::<String>::new();
        let mut candidates: Vec<String> = sizes.keys().cloned().collect();
        candidates.sort_by(|a, b| {
            session_recency(self, a)
                .partial_cmp(&session_recency(self, b))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.cmp(b))
        });

        // Pass 1: whole-session eviction of cold host-confirmed chats.
        for session_id in &candidates {
            if counted_total(&sizes, &self.book.backfill_protected_bytes) <= budget {
                break;
            }
            if !sizes.contains_key(session_id) {
                continue;
            }
            if is_session_viewed_for_budget(self, session_id) {
                continue;
            }
            if !can_release_transcript(self, session_id, env.host_persistence) {
                continue;
            }
            self.drop_session_transcript(session_id);
            if let Some(session) = self.sessions.get_mut(session_id) {
                session
                    .rest
                    .insert("transcriptReleased".to_owned(), Value::Bool(true));
            }
            sizes.remove(session_id);
            evicted.push(session_id.clone());
        }

        // Pass 2: prefix/tool trimming with cached host-confirmed payloads.
        let mut trim_candidates: Vec<String> = sizes.keys().cloned().collect();
        trim_candidates.sort_by(|a, b| {
            let viewed_a = usize::from(is_session_viewed_for_budget(self, a));
            let viewed_b = usize::from(is_session_viewed_for_budget(self, b));
            viewed_a
                .cmp(&viewed_b)
                .then_with(|| {
                    session_recency(self, a)
                        .partial_cmp(&session_recency(self, b))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| a.cmp(b))
        });
        let mut trimmed = Vec::<String>::new();
        for session_id in &trim_candidates {
            if counted_total(&sizes, &self.book.backfill_protected_bytes) <= budget {
                break;
            }
            if !sizes.contains_key(session_id) {
                continue;
            }
            if !env.host_persistence {
                break;
            }
            if self.book.untrimmable_sessions.contains(session_id) {
                continue;
            }
            if self.is_probe_exhausted(session_id) {
                continue;
            }
            if self
                .sessions
                .get(session_id)
                .is_some_and(|session| session.replaying.is_some())
            {
                continue;
            }
            if self
                .book
                .backfill_protected_bytes
                .get(session_id)
                .is_some_and(|bytes| *bytes > 0.0)
            {
                continue;
            }
            let messages = self.messages.get(session_id).cloned().unwrap_or_default();
            let calls = self.tool_calls.get(session_id).cloned().unwrap_or_default();
            if messages.is_empty() && calls.is_empty() {
                continue;
            }
            let structural_min_keep = protected_tail_start_index(self, session_id);
            let active_cutoff = protected_turn_tool_cutoff(self, session_id);
            let has_message_prefix = !messages.is_empty() && structural_min_keep > 0;
            let has_tool_candidates = calls.iter().any(|call| {
                droppable_tool_call(call)
                    && js::finite(call.get("seq")).is_some_and(|seq| seq < active_cutoff)
            });
            if !has_message_prefix && !has_tool_candidates {
                continue;
            }
            if !self.ensure_payload_for_trim(session_id, env, fx) {
                continue;
            }
            let Some(coverage) = self.book.host_coverage.get(session_id).cloned() else {
                continue;
            };
            let reduction_needed =
                counted_total(&sizes, &self.book.backfill_protected_bytes) - budget;
            let confirmed_prefix = messages
                .iter()
                .take_while(|message| message_confirmed(&coverage, message))
                .count();
            let min_keep = structural_min_keep.min(confirmed_prefix);
            let cached_payload = self
                .book
                .cached_payloads
                .get(session_id)
                .map(|cached| cached.payload.clone());
            let mut kept_start = 0usize;
            let mut saved = 0.0;
            let mut dropped_calls = BTreeMap::<String, Option<Object>>::new();
            let call_id = |call: &Object| -> String {
                call.get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            let drop_call = |call: &Object,
                             dropped_calls: &mut BTreeMap<String, Option<Object>>|
             -> f64 {
                let id = call_id(call);
                if dropped_calls.contains_key(&id) {
                    return 0.0;
                }
                let summary = file_change_summary(call);
                let saved = measured_json_bytes(&Value::Object(call.clone()))
                    - summary
                        .as_ref()
                        .map_or(0.0, |summary| measured_json_bytes(&Value::Object(summary.clone())));
                dropped_calls.insert(id, summary);
                saved
            };
            let can_trim_call = |call: &Object,
                                 cutoff: f64,
                                 recoverable_ids: &BTreeSet<String>|
             -> bool {
                if !droppable_tool_call(call) {
                    return false;
                }
                let Some(seq) = js::finite(call.get("seq")) else {
                    return false;
                };
                if seq >= cutoff {
                    return false;
                }
                recoverable_ids.contains(&call_id(call))
            };
            while saved < reduction_needed && kept_start < min_keep {
                let Some(current) = messages.get(kept_start) else {
                    break;
                };
                if !message_confirmed(&coverage, current) {
                    break;
                }
                if let Some(value) = value_of(current) {
                    saved += measured_json_bytes(&value);
                }
                kept_start += 1;
                if let Some(next) = messages.get(kept_start)
                    && let Some(cutoff) = local_seq_of(next)
                    && cutoff.is_finite()
                {
                    let recoverable =
                        recoverable_host_tool_call_ids(cached_payload.as_ref(), Some(next));
                    for call in &calls {
                        if !can_trim_call(call, cutoff, &recoverable) {
                            continue;
                        }
                        let id = call_id(call);
                        if dropped_calls.contains_key(&id) {
                            continue;
                        }
                        saved += drop_call(call, &mut dropped_calls);
                    }
                }
            }
            if saved < reduction_needed {
                let final_head = messages.get(kept_start);
                let recoverable =
                    recoverable_host_tool_call_ids(cached_payload.as_ref(), final_head);
                let mut ordered: Vec<&Object> = calls.iter().collect();
                ordered.sort_by(|a, b| {
                    js::finite(a.get("seq"))
                        .unwrap_or(0.0)
                        .partial_cmp(&js::finite(b.get("seq")).unwrap_or(0.0))
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                for call in ordered {
                    if saved >= reduction_needed {
                        break;
                    }
                    if !can_trim_call(call, active_cutoff, &recoverable) {
                        continue;
                    }
                    let id = call_id(call);
                    if dropped_calls.contains_key(&id) {
                        continue;
                    }
                    saved += drop_call(call, &mut dropped_calls);
                }
            }
            if kept_start == 0 && dropped_calls.is_empty() {
                self.mark_probe_exhausted(session_id);
                continue;
            }
            if kept_start > 0 {
                self.messages
                    .insert(session_id.clone(), messages[kept_start..].to_vec());
            }
            if !dropped_calls.is_empty() {
                let mut survivors = Vec::new();
                for call in &calls {
                    let id = call_id(call);
                    if !dropped_calls.contains_key(&id) {
                        survivors.push(call.clone());
                        continue;
                    }
                    if let Some(Some(summary)) = dropped_calls.get(&id) {
                        survivors.push(summary.clone());
                    }
                }
                self.tool_calls.insert(session_id.clone(), survivors);
            }
            let next_bytes = session_bytes(self, session_id);
            sizes.insert(session_id.clone(), next_bytes);
            trimmed.push(session_id.clone());
        }

        if evicted.is_empty() && trimmed.is_empty() {
            return;
        }
        let retained = current_total(&sizes);
        fx.push(Effect::info(
            "acp.transcriptBudget",
            format!(
                "Transcript byte budget enforced: evicted {} cold session(s), trimmed {} session(s), retained {} of {} bytes",
                evicted.len(),
                trimmed.len(),
                crate::js_number(retained),
                crate::js_number(budget),
            ),
        ));
    }
}
