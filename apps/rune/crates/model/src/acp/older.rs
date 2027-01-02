//! `loadOlderMessages` (`slices/transcript.ts`): scrolling up past the live
//! window's head pages the next older messages in from the durable payload.
//! The read is an effect; a cached copy that stops short of the head is read
//! again from the host first. The page lands only where it still abuts the
//! head, without the bubbles the window already shows, and the window keeps
//! it (`backfillCounts`) until the reader returns to the live edge.
//!
//! A switched chat pages on past its own head into the bands an in-chat
//! switch spliced before it (`older_band.rs`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use super::types::{ChatMessage, Object, Role};
use super::window::{PayloadRead, PayloadReadOutcome, Reload};
use super::{Effect, State, js};

const SOURCE: &str = "acp.loadOlderMessages";
/// `SWITCH_SPLICE_ID_PREFIX`.
const SPLICE: &str = "switch-splice:";
/// `TWIN_SEAM_SLACK`: how far from the seam a streaming bubble's persisted
/// twin may sit and still fold by prefix.
const TWIN_SEAM_SLACK: usize = 4;

/// `hostSeqOf`.
fn host_seq_of(message: &ChatMessage) -> Option<f64> {
    message.host_seq.or(message.seq)
}

/// `payloadReachesHead`: the payload holds the window's oldest bubble. A
/// head with no host seq (this client's own prompt) is never proven covered.
fn payload_reaches_head(payload: &Value, head: &ChatMessage) -> bool {
    if head.id.starts_with(SPLICE) {
        return true;
    }
    let messages = payload.get("messages").and_then(Value::as_array);
    if messages
        .into_iter()
        .flatten()
        .any(|message| message.get("id").and_then(Value::as_str) == Some(head.id.as_str()))
    {
        return true;
    }
    let last_seq = payload
        .get("metadata")
        .and_then(|metadata| metadata.get("lastSeq"))
        .and_then(Value::as_f64);
    matches!((head.host_seq, last_seq), (Some(seq), Some(last)) if seq <= last)
}

/// `anchorIndex`: the row that holds the head, by id, else the last row at
/// or below the head's host seq.
pub(super) fn anchor_index(rows: &[ChatMessage], id: &str, host_seq: Option<f64>) -> Option<usize> {
    if let Some(index) = rows.iter().position(|row| row.id == id) {
        return Some(index);
    }
    let host_seq = host_seq.filter(|seq| seq.is_finite())?;
    rows.iter().rposition(|row| {
        row.seq
            .is_some_and(|seq| seq.is_finite() && seq <= host_seq)
    })
}

/// `transcriptText`.
fn transcript_text(message: &ChatMessage) -> String {
    message
        .blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|block| block.get("text").and_then(Value::as_str))
        .collect()
}

/// `twinFileEvidence`, from the blocks: the mention tokens of the display
/// text belong to the composer's wire framing, which is not ported.
fn file_evidence(message: &ChatMessage) -> BTreeSet<String> {
    let text = |block: &Value, key: &str| {
        block
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    message
        .blocks
        .iter()
        .filter_map(|block| match block.get("type").and_then(Value::as_str) {
            Some("resource_link" | "resource") => {
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .map_or_else(|| text(block, "uri"), str::to_owned);
                Some(format!("file:{name}"))
            }
            Some(kind @ ("image" | "audio")) => Some(format!("{kind}:{}", text(block, "mimeType"))),
            _ => None,
        })
        .collect()
}

/// `isPersistedTwin`, on the text as sent: the canonical form undoes the
/// composer's wire framing, which is not ported.
pub(crate) fn is_persisted_twin(
    persisted: &ChatMessage,
    live: &ChatMessage,
    seam_aligned: bool,
) -> bool {
    if persisted.role != live.role {
        return false;
    }
    let persisted_text = transcript_text(persisted);
    let persisted_text = persisted_text.trim();
    let live_text = transcript_text(live);
    let live_text = live_text.trim();
    if persisted_text == live_text {
        if persisted_text.is_empty() {
            return persisted.blocks == live.blocks;
        }
        return persisted.role != Role::User || file_evidence(persisted) == file_evidence(live);
    }
    seam_aligned && live.streaming && !live_text.is_empty() && persisted_text.starts_with(live_text)
}

impl State {
    /// `loadOlderMessages`. One load per session at a time.
    pub(crate) fn load_older_messages(
        &mut self,
        session_id: String,
        count: usize,
        fx: &mut Vec<Effect>,
    ) {
        let head = self.messages.get(&session_id).and_then(|list| list.first());
        if head.is_some_and(|head| self.book.at_oldest.get(&session_id) == Some(&head.id)) {
            return;
        }
        if !self.book.loading_older.insert(session_id.clone()) {
            return;
        }
        fx.push(Effect::ReadSessionPayload {
            session_id,
            read: PayloadRead::Older { count },
        });
    }

    /// The payload read answered. A failed read keeps the current view: the
    /// reader can scroll up again.
    pub(crate) fn on_older_payload(
        &mut self,
        session_id: String,
        count: usize,
        outcome: PayloadReadOutcome,
        fx: &mut Vec<Effect>,
    ) {
        let Ok(Some(payload)) = outcome else {
            self.book.loading_older.remove(&session_id);
            return;
        };
        let head = self.messages.get(&session_id).and_then(|list| list.first());
        if head.is_some_and(|head| !payload_reaches_head(&payload, head)) {
            return fx.push(Effect::ReloadSessionPayload {
                session_id,
                read: Reload::Older {
                    count,
                    cached: payload,
                },
            });
        }
        self.page_older(&session_id, count, &payload, fx);
    }

    /// `reloadSessionPayloadFromHost` answered: its payload, else the cached
    /// one when the host has none. A failed re-read waits for the next
    /// scroll-up rather than page from a stale copy.
    pub(crate) fn on_older_reload(
        &mut self,
        session_id: String,
        count: usize,
        cached: Value,
        outcome: PayloadReadOutcome,
        fx: &mut Vec<Effect>,
    ) {
        match outcome {
            Ok(payload) => {
                let payload = payload.unwrap_or(cached);
                self.page_older(&session_id, count, &payload, fx);
            }
            Err(_) => {
                self.book.loading_older.remove(&session_id);
                let short: String = session_id.chars().take(8).collect();
                fx.push(Effect::warn(
                    SOURCE,
                    format!(
                        "Host re-read for session {short}… failed; scroll-back waits for the next scroll-up instead of paging from a stale copy"
                    ),
                ));
            }
        }
    }

    /// The page before the window's head, without the bubbles the window
    /// already shows, lands in front of it.
    fn page_older(
        &mut self,
        session_id: &str,
        count: usize,
        payload: &Value,
        fx: &mut Vec<Effect>,
    ) {
        self.book.loading_older.remove(session_id);
        let Some(head) = self
            .messages
            .get(session_id)
            .and_then(|list| list.first())
            .cloned()
        else {
            return;
        };
        if let Some(origin) = super::older_band::splice_origin(&head.id) {
            return self.older_in_source_band(session_id, count, &head, origin, fx);
        }
        let rows = super::history_install::renderable_rows(payload);
        // A head the payload cannot anchor is not the oldest message: the reader can scroll
        // up again (as React's `loadOlderMessages`), so nothing marks the chat at its oldest.
        let Some(oldest) = anchor_index(&rows, &head.id, host_seq_of(&head)) else {
            return fx.push(Effect::warn(
                SOURCE,
                format!(
                    "Oldest live message for session {session_id} is not in the persisted payload and could not be anchored by seq; older history will not load"
                ),
            ));
        };
        // Only a head anchored on its renderer seq can leave its persisted
        // twins inside the page under other ids.
        let mut seq_anchored: Option<BTreeSet<String>> = None;
        if rows[oldest].id != head.id {
            fx.push(Effect::warn(
                SOURCE,
                format!(
                    "Oldest live message id for session {session_id} missing from persisted payload; anchored scroll-back by seq at index {oldest}"
                ),
            ));
            if head.host_seq.is_none() {
                seq_anchored = Some(rows.iter().map(|row| row.id.clone()).collect());
            }
        }
        let page = &rows[oldest.saturating_sub(count)..oldest];
        // At the head of the chat's own band: a switched chat continues into
        // the band spliced before it.
        if page.is_empty() {
            return self.newest_of_previous_band(session_id, count, &head.id, session_id, fx);
        }
        // Tool cards for the same [new head, old head) interval come from the
        // shared persisted-call decoder; prepend_older dedups/upgrades/sorts.
        let candidates = super::history_install::restored_calls(self, payload, fx);
        self.prepend_older(session_id, &head.id, page.to_vec(), seq_anchored, candidates, fx);
    }

    /// Paging found nothing older than the window head `head_id`.
    pub(super) fn mark_at_oldest(&mut self, session_id: &str, head_id: &str) {
        self.book.at_oldest.insert(session_id.to_owned(), head_id.to_owned());
    }

    /// Lands `page` in front of the window head `head_id`, without the
    /// bubbles the window already shows, and grows the window's allowance by
    /// what it kept. `seq_anchored` holds the payload's ids when the head
    /// anchored on its renderer seq, so twins under other ids fold too.
    pub(super) fn prepend_older(
        &mut self,
        session_id: &str,
        head_id: &str,
        page: Vec<ChatMessage>,
        seq_anchored: Option<BTreeSet<String>>,
        candidates: Vec<Object>,
        fx: &mut Vec<Effect>,
    ) {
        let Some(live) = self.messages.get(session_id) else {
            return;
        };
        // A trim during the reads moved the head: this page no longer abuts it.
        if live.first().map(|head| head.id.as_str()) != Some(head_id) {
            return;
        }
        let old_head = live.first().cloned();
        let live_ids: BTreeSet<&str> = live.iter().map(|m| m.id.as_str()).collect();
        let live_host_seqs: Vec<Option<f64>> = live.iter().map(|m| m.host_seq).collect();
        let mut twin_used = vec![false; live.len()];
        let mut kept: Vec<ChatMessage> = Vec::new();
        for (from_end, candidate) in page.iter().rev().enumerate() {
            if live_ids.contains(candidate.id.as_str()) {
                continue;
            }
            if let Some(persisted) = &seq_anchored {
                if candidate.seq.is_some() && live_host_seqs.contains(&candidate.seq) {
                    continue;
                }
                let twin = live.iter().enumerate().position(|(index, message)| {
                    let gap = (live.len() - 1 - index).checked_sub(from_end);
                    !twin_used[index]
                        && message.host_seq.is_none()
                        && !persisted.contains(&message.id)
                        && !message.id.starts_with(SPLICE)
                        && is_persisted_twin(
                            candidate,
                            message,
                            gap.is_some_and(|gap| gap <= TWIN_SEAM_SLACK),
                        )
                });
                if let Some(twin) = twin {
                    twin_used[twin] = true;
                    continue;
                }
            }
            kept.push(candidate.clone());
        }
        if kept.is_empty() {
            return;
        }
        kept.reverse();
        let _ = fx;
        // Protect the just-restored page from immediate re-trimming under the
        // byte budget while the reader is scrolled up; `clearSessionBackfill`
        // releases the allowance at the live edge.
        let restored_bytes: f64 = kept.iter().map(super::budget::message_bytes).sum();
        super::budget::add_backfill_protected(&mut self.book, session_id, restored_bytes);

        // Tool cards inside the restored page's seq interval [new head, old
        // head): dedup by id, upgrade a restoredSummary placeholder to the
        // full card, then sort by seq (source order breaks ties) like the Web
        // `loadOlderMessages` backfill.
        let new_head_seq = kept.first().and_then(host_seq_of);
        let old_head_seq = old_head.as_ref().and_then(host_seq_of).unwrap_or(f64::INFINITY);
        if let Some(new_head_seq) = new_head_seq {
            let live_calls = self.tool_calls.get(session_id).cloned().unwrap_or_default();
            let mut live_call_ids: BTreeSet<String> = live_calls
                .iter()
                .map(|call| {
                    call.get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned()
                })
                .collect();
            let mut added: Vec<Object> = Vec::new();
            let mut upgraded: BTreeMap<String, Object> = BTreeMap::new();
            for call in candidates {
                let Some(seq) = js::finite(call.get("seq")) else {
                    continue;
                };
                if seq < new_head_seq || seq >= old_head_seq {
                    continue;
                }
                let id = call
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if id.is_empty() {
                    continue;
                }
                if live_call_ids.contains(&id) {
                    let existing = live_calls.iter().find(|existing| {
                        existing.get("toolCallId").and_then(Value::as_str) == Some(id.as_str())
                    });
                    if existing
                        .and_then(|existing| existing.get("restoredSummary"))
                        == Some(&Value::Bool(true))
                        && call.get("restoredSummary") != Some(&Value::Bool(true))
                    {
                        upgraded.insert(id, call);
                    }
                    continue;
                }
                live_call_ids.insert(id);
                added.push(call);
            }
            if !added.is_empty() || !upgraded.is_empty() {
                let added_bytes: f64 = added.iter().map(super::budget::tool_call_bytes).sum();
                super::budget::add_backfill_protected(&mut self.book, session_id, added_bytes);
                let merged: Vec<Object> = live_calls
                    .iter()
                    .map(|call| {
                        let id = call
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        upgraded.get(id).cloned().unwrap_or_else(|| call.clone())
                    })
                    .chain(added)
                    .collect();
                let mut ordered: Vec<(usize, Object)> = merged.into_iter().enumerate().collect();
                ordered.sort_by(|(index_a, a), (index_b, b)| {
                    let seq_a = js::finite(a.get("seq")).unwrap_or(f64::INFINITY);
                    let seq_b = js::finite(b.get("seq")).unwrap_or(f64::INFINITY);
                    seq_a.total_cmp(&seq_b).then(index_a.cmp(index_b))
                });
                self.tool_calls.insert(
                    session_id.to_owned(),
                    ordered.into_iter().map(|(_, call)| call).collect(),
                );
            }
        }

        let list = self.messages.get_mut(session_id).expect("read above");
        kept.append(list);
        *list = kept;
    }
}
