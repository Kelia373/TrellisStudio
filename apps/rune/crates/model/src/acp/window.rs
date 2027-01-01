//! Payload reads and the transcript-window helpers shared with the ACP chat
//! model (`slices/transcript.ts`). Chat history is bounded by a global byte
//! budget in the renderer (Item #270), not by the old fixed message/tool-call
//! counts; the model keeps full transcripts unless a budget pass evicts them.

use serde_json::{Value, json};

use super::diff_stat::content_diff_stat;
use super::types::Object;
use super::{Effect, State};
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
        }
    }

    /// `clearSessionBackfill`: the reader is back at the live edge. Retention
    /// is enforced by the renderer's global byte budget, not a fixed message
    /// count, so clearing the scroll-back allowance does not trim by itself.
    pub(crate) fn clear_session_backfill(&mut self, _session_id: &str, _fx: &mut Vec<Effect>) {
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
