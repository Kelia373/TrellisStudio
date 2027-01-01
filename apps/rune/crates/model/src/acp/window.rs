//! Payload reads and the global transcript byte-budget retention policy shared
//! with the ACP chat model (`slices/transcript.ts`, `lib/chat-history-budget.ts`).
//! Chat history is bounded by a 64 MiB global UTF-8 JSON byte budget (payload
//! cache 32 MiB), not by the old fixed message/tool-call counts; eviction and
//! prefix trimming only drop content the host has confirmed persisted.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};

use super::diff_stat::content_diff_stat;
use super::types::{ChatMessage, Object, Role};
use super::{Effect, State};
use crate::js_trim;

/// Global live transcript byte budget across every session (mirrors
/// `CHAT_TRANSCRIPT_BYTE_BUDGET`).
pub const CHAT_TRANSCRIPT_BYTE_BUDGET: usize = 64 * 1024 * 1024;
/// Global byte budget across cached full session payloads (mirrors
/// `CHAT_PAYLOAD_CACHE_BYTE_BUDGET`).
pub const CHAT_PAYLOAD_CACHE_BYTE_BUDGET: usize = 32 * 1024 * 1024;

/// Host-confirmed persistence coverage: highest host log watermark plus the
/// record ids a host-authored payload proved durable.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Coverage {
    pub last_seq: f64,
    pub message_ids: BTreeSet<String>,
    pub tool_call_ids: BTreeSet<String>,
}

/// Why the model asked for a session's durable payload.
#[derive(Clone, Debug, PartialEq)]
pub enum PayloadRead {
    /// A history open's payload.
    History(super::history::OpenId),
    /// The global byte-budget durability probe before trimming.
    Probe,
    /// `loadOlderMessages`, for a page of `count` messages.
    Older { count: usize },
    /// A source session a switched chat's reopen walks, after the host's
    /// re-read missed (`loadFreshSourcePayload`).
    Walk(super::history::OpenId),
    /// A band source a switched chat's scroll-back reads.
    OlderBand(Box<super::older_band::OlderBand>),
}

/// Why the model asked the host to read a session's payload again.
#[derive(Clone, Debug, PartialEq)]
pub enum Reload {
    /// `loadOlderMessages` paging from `cached` when the host has none.
    Older { count: usize, cached: Value },
    /// A source session a switched chat's reopen walks
    /// (`loadFreshSourcePayload`).
    Walk(super::history::OpenId),
    /// A band source a switched chat's scroll-back reads.
    OlderBand(Box<super::older_band::OlderBand>),
}

/// How a [`Effect::ReadSessionPayload`] ended: the payload, `None` when the
/// session has no durable history, or the read's error message.
pub type PayloadReadOutcome = Result<Option<Value>, String>;

impl State {
    /// The answer to a [`Effect::ReadSessionPayload`].
    pub(crate) fn on_session_payload_read(
        &mut self,
        read: Effect,
        outcome: PayloadReadOutcome,
        fx: &mut Vec<Effect>,
    ) {
        let (session_id, read) = match read {
            Effect::ReadSessionPayload { session_id, read } => (session_id, read),
            Effect::ReloadSessionPayload {
                session_id,
                read: Reload::Older { count, cached },
            } => return self.on_older_reload(session_id, count, cached, outcome, fx),
            Effect::ReloadSessionPayload {
                session_id,
                read: Reload::Walk(open),
            } => return self.on_walk_reload(open, &session_id, outcome, fx),
            Effect::ReloadSessionPayload {
                read: Reload::OlderBand(band),
                ..
            } => return self.on_band_reload(*band, outcome, fx),
            _ => return,
        };
        match read {
            PayloadRead::History(open) => self.on_history_payload(open, outcome, fx),
            PayloadRead::Probe => self.on_budget_probe(session_id, outcome, fx),
            PayloadRead::Older { count } => self.on_older_payload(session_id, count, outcome, fx),
            PayloadRead::Walk(open) => self.on_walk_payload(open, outcome.ok().flatten(), fx),
            PayloadRead::OlderBand(band) => self.on_band_payload(*band, outcome.ok().flatten(), fx),
        }
    }

    /// `clearSessionBackfill`: the reader is back at the live edge. The global
    /// byte budget re-evaluates on the next store change.
    pub(crate) fn clear_session_backfill(&mut self, _session_id: &str, _fx: &mut Vec<Effect>) {}
}

fn js_number_bytes(number: &serde_json::Number) -> usize {
    if number.is_i64() || number.is_u64() {
        return number.to_string().len();
    }
    let Some(value) = number.as_f64().filter(|value| value.is_finite()) else {
        return 4;
    };
    if value == 0.0 {
        return 1;
    }
    if value.fract() == 0.0 && value.abs() < 1e21 {
        return format!("{value:.0}").len();
    }
    number.to_string().len()
}

fn js_string_bytes(value: &str) -> usize {
    serde_json::to_vec(value).map(|bytes| bytes.len()).unwrap_or(0)
}

fn js_object_bytes(object: &Object) -> usize {
    let mut bytes = 2; // braces
    let mut count = 0;
    for (key, value) in object {
        if count > 0 {
            bytes += 1;
        }
        count += 1;
        bytes += js_string_bytes(key) + 1 + js_value_bytes(value);
    }
    bytes
}

fn js_value_bytes(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(number) => js_number_bytes(number),
        Value::String(text) => js_string_bytes(text),
        Value::Array(items) => {
            let mut bytes = 2;
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    bytes += 1;
                }
                bytes += js_value_bytes(item);
            }
            bytes
        }
        Value::Object(object) => js_object_bytes(object),
    }
}

fn record_bytes<T: serde::Serialize + ?Sized>(value: &T) -> usize {
    serde_json::to_value(value)
        .map(|value| js_value_bytes(&value))
        .unwrap_or(0)
}

fn finite(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
}

fn message_bytes(message: &ChatMessage) -> usize {
    record_bytes(message)
}

fn tool_call_bytes(call: &Object) -> usize {
    js_object_bytes(call)
}

fn host_seq_of_message(message: &ChatMessage) -> Option<f64> {
    message.host_seq.or(message.seq).filter(|seq| seq.is_finite())
}

fn call_id(call: &Object) -> String {
    super::js::string_of(call.get("toolCallId"))
}

fn is_truthy_field(call: &Object, key: &str) -> bool {
    call.get(key).is_some_and(super::js::truthy)
}

/// `droppableToolCall`: terminal, not a restored summary, not a subagent dispatch.
fn droppable_tool_call(call: &Object) -> bool {
    if is_truthy_field(call, "restoredSummary") {
        return false;
    }
    if call.contains_key("subagent") {
        return false;
    }
    matches!(
        call.get("status").and_then(Value::as_str),
        Some("completed" | "failed")
    )
}

/// `fileChangeSummary`: what the changed files list reads of a dropped
/// file-changing call, without its diff text.
fn file_change_summary(call: &Object) -> Option<Object> {
    let kind = call.get("kind").and_then(Value::as_str)?;
    if !matches!(kind, "edit" | "delete" | "move") {
        return None;
    }
    let paths = changed_paths(call);
    if paths.is_empty() {
        return None;
    }
    let mut summary = Map::new();
    summary.insert(
        "toolCallId".into(),
        call.get("toolCallId").cloned().unwrap_or(Value::Null),
    );
    summary.insert("kind".into(), json!(kind));
    let locations = paths.iter().map(|path| json!({ "path": path })).collect();
    summary.insert("locations".into(), Value::Array(locations));
    summary.insert("restoredSummary".into(), json!(true));
    for key in ["status", "seq", "timestamp"] {
        if let Some(value) = call.get(key) {
            summary.insert(key.into(), value.clone());
        }
    }
    if let Some(stat) = diff_stat(call, kind) {
        summary.insert("diffStat".into(), stat);
    }
    Some(summary)
}

fn estimate_payload_bytes(payload: &Value) -> usize {
    let items = |key: &str| -> usize {
        payload
            .get(key)
            .and_then(Value::as_array)
            .map(|items| items.iter().map(record_bytes).sum())
            .unwrap_or(0)
    };
    let list = |key: &str| -> usize {
        payload
            .get(key)
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
            .map(record_bytes)
            .unwrap_or(0)
    };
    let metadata = payload
        .get("metadata")
        .filter(|metadata| !metadata.is_null())
        .map(record_bytes)
        .unwrap_or(0);
    items("messages") + items("toolCalls") + list("switches") + list("plan") + list("commands") + metadata
}

impl State {
    pub(crate) fn host_persistence_available(&self) -> bool {
        self.book.host_persistence.unwrap_or(true)
    }

    fn transcript_budget(&self) -> usize {
        self.book
            .transcript_budget
            .unwrap_or(CHAT_TRANSCRIPT_BYTE_BUDGET)
    }

    fn payload_cache_budget(&self) -> usize {
        self.book
            .payload_cache_budget
            .unwrap_or(CHAT_PAYLOAD_CACHE_BYTE_BUDGET)
    }

    /// `noteHostConfirmedPayload`: record what a host-authored payload proved
    /// is already durable.
    pub(crate) fn note_host_confirmed_payload(&mut self, session_id: &str, payload: &Value) {
        let metadata = payload.get("metadata");
        let last_seq = metadata
            .and_then(|meta| finite(meta.get("lastSeq")))
            .unwrap_or(0.0);
        let history_max = serde_json::from_value::<super::transcript::HistoryPayload>(payload.clone())
            .map(|history| history.max_seq())
            .unwrap_or(0.0);
        let coverage = self
            .book
            .confirmed
            .entry(session_id.to_owned())
            .or_default();
        coverage.last_seq = coverage.last_seq.max(last_seq).max(history_max);
        if let Some(messages) = payload.get("messages").and_then(Value::as_array) {
            for message in messages {
                if let Some(id) = message.get("id").and_then(Value::as_str)
                    && !id.is_empty()
                {
                    coverage.message_ids.insert(id.to_owned());
                }
            }
        }
        if let Some(calls) = payload.get("toolCalls").and_then(Value::as_array) {
            for call in calls {
                if let Some(id) = call
                    .as_object()
                    .and_then(|call| call.get("toolCallId"))
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                {
                    coverage.tool_call_ids.insert(id.to_owned());
                }
            }
        }
    }

    fn estimate_transcript_bytes(&self, session_id: &str) -> usize {
        let mut total = 0;
        if let Some(messages) = self.messages.get(session_id) {
            total += messages.iter().map(message_bytes).sum::<usize>();
        }
        if let Some(calls) = self.tool_calls.get(session_id) {
            total += calls.iter().map(tool_call_bytes).sum::<usize>();
        }
        if let Some(switches) = self.agent_switches.get(session_id)
            && !switches.is_empty()
        {
            total += record_bytes(switches);
        }
        if let Some(plans) = self.plans.get(session_id)
            && !plans.is_empty()
        {
            total += record_bytes(plans);
        }
        if let Some(commands) = self.commands.get(session_id)
            && !commands.is_empty()
        {
            total += record_bytes(commands);
        }
        total
    }

    fn is_message_confirmed(coverage: &Coverage, message: &ChatMessage) -> bool {
        // The active streaming run is protected by `protected_tail_start_index`;
        // historical bubbles with stale streaming flags stay confirmable.
        if let Some(host_seq) = message.host_seq.filter(|seq| seq.is_finite()) {
            return host_seq <= coverage.last_seq;
        }
        if coverage.message_ids.contains(&message.id) {
            return true;
        }
        message
            .seq
            .is_some_and(|seq| seq.is_finite() && seq <= coverage.last_seq)
    }

    fn is_tool_call_confirmed(coverage: &Coverage, call: &Object) -> bool {
        let id = call_id(call);
        if is_truthy_field(call, "restoredSummary") {
            return coverage.tool_call_ids.contains(&id);
        }
        if let Some(host_seq) = finite(call.get("hostSeq")) {
            return host_seq <= coverage.last_seq;
        }
        if coverage.tool_call_ids.contains(&id) {
            return true;
        }
        finite(call.get("seq")).is_some_and(|seq| seq <= coverage.last_seq)
    }

    /// True only when the host confirmed every retained record of this session.
    pub(crate) fn transcript_covered_by_host(&self, session_id: &str) -> bool {
        if !self.host_persistence_available() {
            return false;
        }
        let Some(coverage) = self.book.confirmed.get(session_id) else {
            return false;
        };
        if self
            .messages
            .get(session_id)
            .is_some_and(|messages| messages.iter().any(|m| !Self::is_message_confirmed(coverage, m)))
        {
            return false;
        }
        if self
            .tool_calls
            .get(session_id)
            .is_some_and(|calls| calls.iter().any(|c| !Self::is_tool_call_confirmed(coverage, c)))
        {
            return false;
        }
        if self.agent_switches.get(session_id).is_some_and(|switches| {
            switches.iter().any(|record| {
                finite(record.get("seq")).is_none_or(|seq| seq > coverage.last_seq)
            })
        }) {
            return false;
        }
        if self.plans.get(session_id).is_some_and(|plans| !plans.is_empty()) {
            return false;
        }
        if self.commands.get(session_id).is_some_and(|commands| !commands.is_empty()) {
            return false;
        }
        true
    }

    fn has_pending_for_session<'a>(record: impl Iterator<Item = &'a Value>, session_id: &str) -> bool {
        record
            .filter_map(Value::as_object)
            .any(|item| item.get("sessionId").and_then(Value::as_str) == Some(session_id))
    }

    fn has_pending_interaction(&self, session_id: &str) -> bool {
        if self
            .pending_permissions
            .values()
            .any(|pending| pending.session_id == session_id)
            || self
                .pending_questions
                .values()
                .any(|pending| pending.session_id == session_id)
            || self
                .pending_elicitations
                .values()
                .any(|pending| pending.session_id == session_id)
        {
            return true;
        }
        Self::has_pending_for_session(self.pending_mcp_installs.values(), session_id)
            || Self::has_pending_for_session(self.pending_browser_consents.values(), session_id)
    }

    fn has_protected_lifecycle(&self, session_id: &str) -> bool {
        self.launching_session_ids.contains_key(session_id)
            || self.history_opening(session_id)
            || self.prompt_command_states.contains_key(session_id)
            || self.prepared_sessions.values().any(|id| id == session_id)
            || self.sessions.get(session_id).is_some_and(|session| {
                session.status == super::types::SessionStatus::Initializing
                    || session.replaying().is_some()
            })
    }

    fn background_commands_running(session: &super::types::Session) -> bool {
        session
            .background_commands
            .as_ref()
            .and_then(|value| value.get("commands"))
            .and_then(Value::as_array)
            .is_some_and(|commands| {
                commands
                    .iter()
                    .any(|command| command.get("state").and_then(Value::as_str) == Some("running"))
            })
    }

    /// `isAcpSessionProtected` subset the budget needs.
    fn is_session_protected(&self, session_id: &str) -> bool {
        if session_id.is_empty() {
            return false;
        }
        if self.launching_session_ids.contains_key(session_id)
            || self.history_opening(session_id)
            || self.prompt_command_states.contains_key(session_id)
            || self.prepared_sessions.values().any(|id| id == session_id)
            || self
                .prompt_queues
                .get(session_id)
                .is_some_and(|queue| !queue.is_empty())
            || self.has_pending_interaction(session_id)
        {
            return true;
        }
        let Some(session) = self.sessions.get(session_id) else {
            return false;
        };
        if session.status == super::types::SessionStatus::Initializing
            || session.replaying().is_some()
            || session.turn_busy()
            || Self::background_commands_running(session)
        {
            return true;
        }
        self.tool_calls.get(session_id).is_some_and(|calls| {
            calls.iter().any(|call| {
                let activity = call
                    .get("subagent")
                    .and_then(|subagent| subagent.get("activity"))
                    .and_then(Value::as_str);
                matches!(activity, Some("running" | "requires_action"))
            })
        })
    }

    fn has_protected_unpersisted_content(&self, session_id: &str) -> bool {
        if self.is_session_protected(session_id) {
            return true;
        }
        if self
            .messages
            .get(session_id)
            .is_some_and(|messages| messages.iter().any(|message| message.streaming))
        {
            return true;
        }
        self.tool_calls.get(session_id).is_some_and(|calls| {
            calls.iter().any(|call| {
                let activity = call
                    .get("subagent")
                    .and_then(|subagent| subagent.get("activity"))
                    .and_then(Value::as_str);
                if matches!(activity, Some("running" | "requires_action")) {
                    return true;
                }
                if is_truthy_field(call, "restoredSummary") {
                    return false;
                }
                !matches!(
                    call.get("status").and_then(Value::as_str),
                    Some("completed" | "failed")
                )
            })
        })
    }

    /// `protectedTailStartIndex`: keep the newest bubble, a streaming tail,
    /// and the whole busy turn from its prompt onward.
    fn protected_tail_start_index(&self, session_id: &str) -> usize {
        let messages = self.messages.get(session_id).map_or(&[][..], Vec::as_slice);
        if messages.is_empty() {
            return 0;
        }
        let mut start = messages.len() - 1;
        let mut tail = messages.len() - 1;
        while tail > 0 && messages[tail].streaming {
            start = tail;
            tail -= 1;
        }
        if messages[0].streaming {
            start = 0;
        }
        let busy = self.is_session_protected(session_id)
            || self.sessions.get(session_id).is_some_and(|session| {
                session.open_turn_id.as_deref().is_some_and(|id| !id.is_empty())
                    || session.active_turn
                    || session.agent_working == Some(true)
            });
        if busy || messages.last().is_some_and(|message| message.role == Role::User) {
            if let Some(last_user) = messages.iter().rposition(|message| message.role == Role::User)
            {
                start = start.min(last_user);
            }
        }
        start.min(messages.len() - 1)
    }

    pub(crate) fn touch_transcript_session(&mut self, session_id: &str) {
        self.book.recency_seq += 1;
        let seq = self.book.recency_seq;
        self.book.transcript_recency.insert(session_id.to_owned(), seq);
    }

    fn session_recency(&self, session_id: &str) -> f64 {
        if let Some(value) = self.book.transcript_recency.get(session_id) {
            return *value as f64;
        }
        self.sessions
            .get(session_id)
            .and_then(|session| finite(session.rest.get("createdAt")))
            .unwrap_or(0.0)
    }

    fn is_session_viewed(&self, session_id: &str) -> bool {
        self.active_session_id.as_deref() == Some(session_id)
    }

    /// Drop a session's cached payload copies while keeping coverage pruning
    /// bounded by the 32 MiB payload budget.
    pub(crate) fn touch_budget_payload(&mut self, session_id: &str, payload: Value) {
        self.book.payload_cache.remove(session_id);
        self.book.payload_cache_bytes.remove(session_id);
        self.book.payload_cache_order.retain(|id| id != session_id);
        let bytes = estimate_payload_bytes(&payload);
        self.book.payload_cache.insert(session_id.to_owned(), payload);
        self.book.payload_cache_bytes.insert(session_id.to_owned(), bytes);
        self.book.payload_cache_order.push(session_id.to_owned());
        self.evict_payload_cache_to_budget(Some(session_id));
    }

    pub(crate) fn pin_budget_payload(&mut self, session_id: &str) {
        self.book.pinned_payloads.insert(session_id.to_owned());
    }

    fn evict_payload_cache_to_budget(&mut self, keep_id: Option<&str>) {
        let mut total: usize = self.book.payload_cache_bytes.values().sum();
        let budget = self.payload_cache_budget();
        if total <= budget {
            return;
        }
        for pinned_pass in [false, true] {
            if total <= budget {
                break;
            }
            let order = self.book.payload_cache_order.clone();
            for id in order {
                if total <= budget {
                    break;
                }
                if self.book.payload_cache.len() <= 1 {
                    break;
                }
                if Some(id.as_str()) == keep_id {
                    continue;
                }
                if self.book.pinned_payloads.contains(&id) != pinned_pass {
                    continue;
                }
                let bytes = self.book.payload_cache_bytes.remove(&id).unwrap_or(0);
                self.book.payload_cache.remove(&id);
                self.book.payload_cache_order.retain(|other| other != &id);
                total = total.saturating_sub(bytes);
            }
        }
    }

    pub(crate) fn forget_session_budget_state(&mut self, session_id: &str, drop_payload: bool) {
        self.book.untrimmable.remove(session_id);
        self.book.budget_probes.remove(session_id);
        self.book.transcript_recency.remove(session_id);
        if drop_payload {
            self.book.confirmed.remove(session_id);
            self.book.payload_cache.remove(session_id);
            self.book.payload_cache_bytes.remove(session_id);
            self.book.pinned_payloads.remove(session_id);
            self.book
                .payload_cache_order
                .retain(|other| other != session_id);
        }
    }

    fn ensure_payload_for_trim(&mut self, session_id: &str, fx: &mut Vec<Effect>) -> bool {
        if !self.host_persistence_available() {
            return false;
        }
        if self.book.untrimmable.contains(session_id) {
            return false;
        }
        if self.book.payload_cache.contains_key(session_id) {
            return self.book.confirmed.contains_key(session_id);
        }
        if !self.book.budget_probes.insert(session_id.to_owned()) {
            return false;
        }
        fx.push(Effect::ReadSessionPayload {
            session_id: session_id.to_owned(),
            read: PayloadRead::Probe,
        });
        false
    }

    fn on_budget_probe(
        &mut self,
        session_id: String,
        outcome: PayloadReadOutcome,
        fx: &mut Vec<Effect>,
    ) {
        self.book.budget_probes.remove(&session_id);
        if !self.messages.contains_key(&session_id) {
            return;
        }
        match outcome {
            Ok(Some(payload)) => {
                if let Ok(history) =
                    serde_json::from_value::<super::transcript::HistoryPayload>(payload.clone())
                {
                    self.note_history_watermark(&session_id, &history);
                }
                self.note_host_confirmed_payload(&session_id, &payload);
                self.pin_budget_payload(&session_id);
                self.touch_budget_payload(&session_id, payload);
                self.enforce_transcript_budget(fx);
            }
            Ok(None) => {
                self.book.untrimmable.insert(session_id.clone());
                fx.push(Effect::warn(
                    "acp.store",
                    format!(
                        "Transcript budget trim skipped for session {session_id}: no durable history"
                    ),
                ));
            }
            Err(message) => fx.push(Effect::warn(
                "acp.store",
                format!("Durability probe failed for session {session_id}: Error: {message}"),
            )),
        }
    }

    /// `enforceTranscriptMemoryBudget`: whole-session eviction of cold
    /// host-confirmed transcripts first, then confirmed-prefix trimming.
    pub(crate) fn enforce_transcript_budget(&mut self, fx: &mut Vec<Effect>) {
        let budget = self.transcript_budget();
        let mut sizes: BTreeMap<String, usize> = BTreeMap::new();
        let mut ids: BTreeSet<String> = BTreeSet::new();
        for key in self
            .messages
            .keys()
            .chain(self.tool_calls.keys())
            .chain(self.agent_switches.keys())
            .chain(self.plans.keys())
            .chain(self.commands.keys())
        {
            ids.insert(key.clone());
        }
        for id in ids {
            let bytes = self.estimate_transcript_bytes(&id);
            if bytes > 0 {
                sizes.insert(id, bytes);
            }
        }
        let current_total = |sizes: &BTreeMap<String, usize>| -> usize { sizes.values().sum() };
        if current_total(&sizes) <= budget {
            return;
        }
        let mut candidates: Vec<String> = sizes.keys().cloned().collect();
        candidates.sort_by(|a, b| {
            self.session_recency(a)
                .partial_cmp(&self.session_recency(b))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.cmp(b))
        });
        let mut evicted: Vec<String> = Vec::new();
        for session_id in &candidates {
            if current_total(&sizes) <= budget {
                break;
            }
            if !sizes.contains_key(session_id) {
                continue;
            }
            if self.is_session_viewed(session_id) {
                continue;
            }
            if self.has_protected_unpersisted_content(session_id) {
                continue;
            }
            if !self.transcript_covered_by_host(session_id) {
                continue;
            }
            self.drop_session_transcript(session_id);
            if let Some(session) = self.sessions.get_mut(session_id) {
                session.rest.insert("transcriptReleased".into(), json!(true));
            }
            sizes.remove(session_id);
            evicted.push(session_id.clone());
        }
        let mut trim_candidates: Vec<String> = sizes.keys().cloned().collect();
        trim_candidates.sort_by(|a, b| {
            let viewed_a = usize::from(self.is_session_viewed(a));
            let viewed_b = usize::from(self.is_session_viewed(b));
            if viewed_a != viewed_b {
                return viewed_a.cmp(&viewed_b);
            }
            self.session_recency(a)
                .partial_cmp(&self.session_recency(b))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.cmp(b))
        });
        let mut trimmed: Vec<String> = Vec::new();
        for session_id in &trim_candidates {
            if current_total(&sizes) <= budget {
                break;
            }
            if !sizes.contains_key(session_id) {
                continue;
            }
            if self.book.untrimmable.contains(session_id) {
                continue;
            }
            if self.has_protected_lifecycle(session_id)
                || self.has_pending_interaction(session_id)
            {
                continue;
            }
            if !self.ensure_payload_for_trim(session_id, fx) {
                continue;
            }
            let Some(coverage) = self.book.confirmed.get(session_id).cloned() else {
                continue;
            };
            self.pin_budget_payload(session_id);
            let messages = self.messages.get(session_id).cloned().unwrap_or_default();
            let calls = self.tool_calls.get(session_id).cloned().unwrap_or_default();
            if messages.is_empty() && calls.is_empty() {
                continue;
            }
            let reduction_needed = current_total(&sizes).saturating_sub(budget);
            let mut confirmed_prefix = 0usize;
            while confirmed_prefix < messages.len()
                && Self::is_message_confirmed(&coverage, &messages[confirmed_prefix])
            {
                confirmed_prefix += 1;
            }
            let min_keep = self
                .protected_tail_start_index(session_id)
                .min(confirmed_prefix);
            let mut kept_start = 0usize;
            let mut saved = 0usize;
            let mut dropped_calls: BTreeMap<String, Option<Object>> = BTreeMap::new();
            let drop_call = |call: &Object,
                             dropped: &mut BTreeMap<String, Option<Object>>|
             -> usize {
                let id = call_id(call);
                if dropped.contains_key(&id) {
                    return 0;
                }
                let summary = file_change_summary(call);
                let saved = tool_call_bytes(call)
                    .saturating_sub(summary.as_ref().map_or(0, tool_call_bytes));
                dropped.insert(id, summary);
                saved
            };
            let drop_calls_before = |calls: &[Object],
                                     cutoff: f64,
                                     coverage: &Coverage,
                                     dropped: &mut BTreeMap<String, Option<Object>>,
                                     saved: &mut usize| {
                for call in calls {
                    let id = call_id(call);
                    if dropped.contains_key(&id) || !droppable_tool_call(call) {
                        continue;
                    }
                    if !Self::is_tool_call_confirmed(coverage, call) {
                        continue;
                    }
                    if let Some(seq) = finite(call.get("seq"))
                        && seq < cutoff
                    {
                        *saved += drop_call(call, dropped);
                    }
                }
            };
            while saved < reduction_needed && kept_start < min_keep {
                saved += message_bytes(&messages[kept_start]);
                kept_start += 1;
                if let Some(next) = messages.get(kept_start)
                    && let Some(cutoff) = host_seq_of_message(next)
                {
                    drop_calls_before(
                        &calls,
                        cutoff,
                        &coverage,
                        &mut dropped_calls,
                        &mut saved,
                    );
                }
            }
            if saved < reduction_needed {
                let mut sorted: Vec<&Object> = calls.iter().collect();
                sorted.sort_by(|a, b| {
                    let seq_a = finite(a.get("seq")).unwrap_or(0.0);
                    let seq_b = finite(b.get("seq")).unwrap_or(0.0);
                    seq_a
                        .partial_cmp(&seq_b)
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                for call in sorted {
                    if saved >= reduction_needed {
                        break;
                    }
                    let id = call_id(call);
                    if dropped_calls.contains_key(&id) || !droppable_tool_call(call) {
                        continue;
                    }
                    if !Self::is_tool_call_confirmed(&coverage, call) {
                        continue;
                    }
                    saved += drop_call(call, &mut dropped_calls);
                }
            }
            if kept_start == 0 && dropped_calls.is_empty() {
                continue;
            }
            if kept_start > 0 {
                self.messages
                    .insert(session_id.clone(), messages[kept_start..].to_vec());
            }
            if !dropped_calls.is_empty() {
                let mut survivors: Vec<Object> = Vec::new();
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
            let next_bytes = self.estimate_transcript_bytes(session_id);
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
                "Transcript byte budget enforced: evicted {} cold session(s), trimmed {} session(s), retained {retained} of {budget} bytes",
                evicted.len(),
                trimmed.len()
            ),
        ));
    }
}

/// `describeToolCall(call).diffStat`: an edit's line counts, from its diff
/// items or else the host's durable counts.
pub(super) fn diff_stat(call: &Object, kind: &str) -> Option<Value> {
    if kind != "edit" || call.contains_key("subagentControl") {
        return None;
    }
    if let Some(counts) = content_diff_stat(call.get("content")) {
        return Some(json!({ "added": counts.added, "removed": counts.removed }));
    }
    let stored = call.get("diffStat")?.as_object()?;
    let count = |key: &str| stored.get(key).and_then(Value::as_u64);
    Some(json!({ "added": count("added")?, "removed": count("removed")? }))
}

/// `toolCallChangedPaths`: the call's path, each location, each diff item's
/// path; trimmed, deduped, in that order.
pub(super) fn changed_paths(call: &Object) -> Vec<String> {
    let locations = call.get("locations").and_then(Value::as_array);
    let location_paths = locations
        .into_iter()
        .flatten()
        .map(|location| location.get("path").and_then(Value::as_str));
    let diff_paths = diff_items(call).map(|item| item.get("path").and_then(Value::as_str));
    let mut paths: Vec<String> = Vec::new();
    for raw in std::iter::once(call_path(call))
        .chain(location_paths)
        .chain(diff_paths)
    {
        let path = js_trim(raw.unwrap_or_default());
        if !path.is_empty() && !paths.iter().any(|known| known == path) {
            paths.push(path.to_owned());
        }
    }
    paths
}

fn diff_items(call: &Object) -> impl Iterator<Item = &Value> {
    call.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("diff"))
}

/// `toolCallPath`: the first location, a path field of the input, or the
/// first diff item's path.
pub(super) fn call_path(call: &Object) -> Option<&str> {
    let first_location = call
        .get("locations")
        .and_then(Value::as_array)
        .and_then(|locations| locations.first())
        .and_then(|location| location.get("path"))
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty());
    if first_location.is_some() {
        return first_location;
    }
    if let Some(input) = call.get("rawInput").and_then(Value::as_object) {
        let from_input = PATH_KEYS.iter().find_map(|key| {
            input
                .get(*key)
                .and_then(Value::as_str)
                .map(js_trim)
                .filter(|path| !path.is_empty())
        });
        if from_input.is_some() {
            return from_input;
        }
    }
    diff_items(call)
        .filter_map(|item| item.get("path").and_then(Value::as_str))
        .find(|path| !path.is_empty())
}

const PATH_KEYS: [&str; 10] = [
    "path",
    "filePath",
    "file_path",
    "file",
    "target_file",
    "targetFile",
    "abspath",
    "absPath",
    "filename",
    "fileName",
];
