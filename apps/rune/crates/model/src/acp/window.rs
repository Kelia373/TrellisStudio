//! Payload reads and the transcript-window helpers shared with the ACP chat
//! model (`slices/transcript.ts`). Chat history is bounded by a global byte
//! budget in the renderer (Item #270), not by the old fixed message/tool-call
//! counts; the model keeps full transcripts unless a budget pass evicts them.

use serde_json::{Value, json};

use super::diff_stat::content_diff_stat;
use super::types::Object;
use super::{Effect, State, js};
use crate::js_trim;

/// Why the model asked for a session's durable payload.
#[derive(Clone, Debug, PartialEq)]
pub enum PayloadRead {
    /// A history open's payload.
    History(super::history::OpenId),
    /// `loadOlderMessages`, for a page of `count` messages.
    Older { count: usize },
    /// A source session a switched chat's reopen walks, after the host's
    /// re-read missed (`loadFreshSourcePayload`).
    Walk(super::history::OpenId),
    /// A band source a switched chat's scroll-back reads.
    OlderBand(Box<super::older_band::OlderBand>),
    /// The budget's one-shot durability probe for a session with no cached
    /// host payload.
    Trim,
    /// `hydrateColdSession`: reload a transcript the budget released.
    Hydrate,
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
            PayloadRead::Older { count } => self.on_older_payload(session_id, count, outcome, fx),
            PayloadRead::Walk(open) => self.on_walk_payload(open, outcome.ok().flatten(), fx),
            PayloadRead::OlderBand(band) => self.on_band_payload(*band, outcome.ok().flatten(), fx),
            PayloadRead::Trim => self.on_trim_payload(&session_id, outcome, fx),
            PayloadRead::Hydrate => self.on_hydrate_payload(&session_id, outcome, fx),
        }
    }

    /// `hydrateColdSession`: read the released session's durable payload.
    pub(crate) fn hydrate_cold_session(&mut self, session_id: String, fx: &mut Vec<Effect>) {
        if !self
            .sessions
            .get(&session_id)
            .is_some_and(|session| session.rest.get("transcriptReleased") == Some(&Value::Bool(true)))
        {
            return;
        }
        // One read in flight per session; the captured reopen generation makes
        // a late reply from a closed/deleted/reopened incarnation harmless.
        if self.book.hydrate_generations.contains_key(&session_id) {
            return;
        }
        let generation = self.reopen_generation(&session_id);
        self.book
            .hydrate_generations
            .insert(session_id.clone(), generation);
        fx.push(Effect::ReadSessionPayload {
            session_id,
            read: PayloadRead::Hydrate,
        });
    }

    /// `hydrateColdSession`'s payload answer: reinstall the transcript only
    /// while the session is still released under the SAME reopen generation
    /// (a close/delete/reopen or a newer hydrate wins). Failures clear the
    /// in-flight marker so the next visible pass retries. Mirrors the
    /// renderer's `hydrateColdSession`.
    pub(crate) fn on_hydrate_payload(
        &mut self,
        session_id: &str,
        outcome: PayloadReadOutcome,
        fx: &mut Vec<Effect>,
    ) {
        let pending_generation = self.book.hydrate_generations.get(session_id).copied();
        let stale = pending_generation
            .is_some_and(|generation| generation != self.reopen_generation(session_id));
        if stale {
            if self.book.hydrate_generations.get(session_id) == pending_generation.as_ref() {
                self.book.hydrate_generations.remove(session_id);
            }
            return;
        }
        let loaded = match outcome {
            Ok(Some(payload)) => payload,
            Ok(None) => {
                if self.book.hydrate_generations.get(session_id) == pending_generation.as_ref() {
                    self.book.hydrate_generations.remove(session_id);
                }
                if !self.sessions.contains_key(session_id) {
                    return;
                }
                fx.push(Effect::warn(
                    "acp.hydrateColdSession",
                    format!("No persisted history to restore cold session {session_id}"),
                ));
                return;
            }
            Err(message) => {
                if self.book.hydrate_generations.get(session_id) == pending_generation.as_ref() {
                    self.book.hydrate_generations.remove(session_id);
                }
                fx.push(Effect::warn(
                    "acp.hydrateColdSession",
                    format!("Failed to hydrate cold session {session_id}: {message}"),
                ));
                return;
            }
        };
        if !self
            .sessions
            .get(session_id)
            .is_some_and(|session| session.rest.get("transcriptReleased") == Some(&Value::Bool(true)))
        {
            if self.book.hydrate_generations.get(session_id) == pending_generation.as_ref() {
                self.book.hydrate_generations.remove(session_id);
            }
            return;
        }
        if pending_generation.is_some_and(|generation| generation != self.reopen_generation(session_id)) {
            return;
        }
        let Some(projected) = super::history_install::installable_transcript(self, session_id, &loaded)
        else {
            return;
        };
        let projected_messages = projected.messages.clone();
        let meta = loaded.get("metadata").cloned().unwrap_or(Value::Null);
        self.install_projected(session_id, projected, &meta, true);
        // Restore the plan snapshot (payload plan fold, else the newest fence),
        // settling a finished turn's in-progress entries.
        let restored_plan = match loaded.get("plan").and_then(Value::as_array) {
            Some(entries) if !entries.is_empty() => {
                let plan: Vec<super::types::PlanEntry> = entries
                    .iter()
                    .filter_map(|entry| entry.as_object().cloned())
                    .map(super::types::PlanEntry)
                    .collect();
                super::turn::settle_running_plan(&plan).or(Some(plan))
            }
            Some(_) => None,
            _ => {
                let from_fence = super::history_install::scan_plan_fence(&projected_messages);
                from_fence.and_then(|plan| {
                    let settled = super::turn::settle_running_plan(&plan);
                    (!plan.is_empty()).then_some(settled.unwrap_or(plan))
                })
            }
        };
        if let Some(plan) = restored_plan.filter(|plan| !plan.is_empty())
            && !self.plans.contains_key(session_id)
        {
            self.plans.insert(session_id.to_owned(), plan);
        }
        if let Some(list) = loaded.get("commands").and_then(Value::as_array) {
            let point = js::finite(loaded.get("commandsSeq")).map(|seq| super::types::LogPoint {
                log_epoch: meta
                    .get("logEpoch")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                seq: seq as u64,
            });
            self.install_hydrated_commands(session_id, list.clone(), point);
        }
        if let Some(session) = self.sessions.get_mut(session_id) {
            session.rest.remove("transcriptReleased");
        }
        if self.book.hydrate_generations.get(session_id) == pending_generation.as_ref() {
            self.book.hydrate_generations.remove(session_id);
        }
    }

    fn install_hydrated_commands(
        &mut self,
        session_id: &str,
        list: Vec<Value>,
        point: Option<super::types::LogPoint>,
    ) {
        if let (Some(point), Some(held)) = (&point, self.commands_seq.get(session_id))
            && !point.is_after(held)
            && point.seq < held.seq
        {
            return;
        }
        self.commands.insert(session_id.to_owned(), list);
        match point {
            Some(point) => {
                self.commands_seq.insert(session_id.to_owned(), point);
            }
            None => {
                self.commands_seq.remove(session_id);
            }
        }
    }

    /// `clearSessionBackfill`: the reader is back at the live edge; release
    /// the scroll-back allowance and re-apply the global byte budget.
    pub(crate) fn clear_session_backfill(&mut self, session_id: &str, _fx: &mut Vec<Effect>) {
        self.book.backfill_protected_bytes.remove(session_id);
        self.book.force_budget = true;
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
