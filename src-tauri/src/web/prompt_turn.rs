//! Shared `send_prompt` turn service for BOTH carriers: the `/ws`
//! `send_prompt` handler and the desktop `acp_send_prompt` command.
//!
//! Flow: ownership check → turn claim (`TurnWatermark`, by client `turnId`) →
//! driver start with a one-shot on-accept hook that sequences + fans out the
//! durable `user_prompt` on the driver thread → durable flush → wait for the
//! stop reason. A resend of the same `turnId` never errors:
//!
//! | claim              | reply                            |
//! |--------------------|----------------------------------|
//! | already in flight  | `{"receipt":"in_progress"}`      |
//! | already completed  | `{"receipt":"accepted"}`         |
//! | other turn running | [`PromptTurnError::Busy`] (rate-limited) |
//!
//! "Completed" includes a turn that ended in error, timeout or crash: the
//! host recorded exactly one terminator for it, so a resend is `accepted`.
//! Turnless callers (desktop/older clients) skip the dedupe and keep the
//! pre-receipt behaviour. Logs carry session context only — never prompt
//! content.

use std::sync::Arc;

use agent_client_protocol::schema::v1::{ContentBlock, StopReason, TextContent};
use serde::Serialize;
use serde_json::json;
use tokio::sync::oneshot;
use tracing::{debug, warn};

use crate::acp::manager::{PromptAcceptHook, StartedPrompt};
use crate::acp::{AcpManager, AgentId, SessionId};
use crate::web::permissions::TurnClaim;
use crate::web::WsRelaySink;

/// Receipt for a resend of an already-seen `turnId`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptKind {
    /// The same turn is still running on the host.
    InProgress,
    /// The same turn already finished (any terminator).
    Accepted,
}

/// `{"receipt": "in_progress" | "accepted"}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PromptReceipt {
    pub receipt: ReceiptKind,
}

/// Reply payload of `send_prompt`: the stop reason (turn ran on this call) or
/// a receipt (same `turnId` already seen). Untagged, so the stop-reason shape
/// is unchanged.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum PromptReply {
    Stop(StopReason),
    Receipt(PromptReceipt),
}

impl PromptReply {
    fn receipt(kind: ReceiptKind) -> Self {
        Self::Receipt(PromptReceipt { receipt: kind })
    }
}

/// Why a prompt was not accepted.
#[derive(Debug)]
pub enum PromptTurnError {
    /// The session does not belong to the supplied live agent.
    NotOwned,
    /// A different turn is running for this session.
    Busy { session_id: String },
    /// The driver/manager rejected or failed the prompt (carries the manager
    /// error string, e.g. `ACP_TURN_IN_PROGRESS: …` or an RPC failure).
    Failed(String),
}

impl PromptTurnError {
    /// Stable variant tag safe to log: unlike [`Self::into_message`] it never
    /// embeds a session id or manager error text.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::NotOwned => "not_owned",
            Self::Busy { .. } => "busy",
            Self::Failed(_) => "failed",
        }
    }

    /// Plain-string form for the Tauri command boundary. `Busy` uses the
    /// stable `ACP_TURN_IN_PROGRESS` code the renderer queues on.
    #[must_use]
    pub fn into_message(self) -> String {
        match self {
            Self::NotOwned => "session does not belong to the supplied live agent".to_string(),
            Self::Busy { session_id } => format!("ACP_TURN_IN_PROGRESS: session {session_id}"),
            Self::Failed(message) => message,
        }
    }
}

/// One `send_prompt` request, already parsed by the carrier.
pub struct PromptTurnRequest {
    pub agent_id: AgentId,
    pub session_id: SessionId,
    /// Blocks sent to the agent.
    pub content: Vec<ContentBlock>,
    /// Blocks persisted in the durable `user_prompt` (the display-side
    /// override, or `content` when there is none).
    pub record_content: Vec<ContentBlock>,
    /// Client turn id (`None` for callers that omit it: no dedupe). An empty
    /// string is normalized to `None` by [`accept_prompt_turn`].
    pub turn_id: Option<String>,
}

/// Holds the session turn claim while the prompt runs.
pub struct PromptClaim {
    relay: Arc<WsRelaySink>,
    session_id: String,
    turn_id: Option<String>,
    armed: bool,
}

impl PromptClaim {
    /// Terminal outcome after acceptance (ok, error, timeout, crash): record
    /// the turn as completed so a resend gets `accepted`, and release.
    fn complete(mut self) {
        if let Some(turn_id) = self.turn_id.as_deref() {
            self.relay
                .turn_watermark()
                .record_completed(&self.session_id, turn_id);
        } else {
            self.relay
                .turn_watermark()
                .release_claim(&self.session_id, None);
        }
        self.armed = false;
    }
}

impl Drop for PromptClaim {
    /// A prompt that never reached acceptance only releases the claim.
    fn drop(&mut self) {
        if self.armed {
            self.relay
                .turn_watermark()
                .release_claim(&self.session_id, self.turn_id.as_deref());
        }
    }
}

/// A prompt the driver accepted and is running.
pub struct RunningPrompt {
    started: StartedPrompt,
    claim: PromptClaim,
}

pub enum PromptAdmission {
    Running(RunningPrompt),
    Receipt(PromptReply),
}

/// Claim the turn and start the prompt on the driver. Returns once the driver
/// accepted it AND the accepted `user_prompt` is durable (a flush failure is
/// logged and does not unwind the accepted turn).
pub async fn accept_prompt_turn(
    acp: &Arc<AcpManager>,
    relay: &Arc<WsRelaySink>,
    request: PromptTurnRequest,
) -> Result<PromptAdmission, PromptTurnError> {
    let PromptTurnRequest {
        agent_id,
        session_id,
        content,
        record_content,
        turn_id,
    } = request;
    // An empty `turnId` names no turn: treat it exactly like an omitted one
    // (no dedupe, nothing recorded) rather than claiming a turn called "".
    let turn_id = turn_id.filter(|id| !id.is_empty());

    match acp.owns_session(&agent_id, session_id.clone()).await {
        Ok(true) => {}
        Ok(false) => return Err(PromptTurnError::NotOwned),
        Err(error) => return Err(PromptTurnError::Failed(error)),
    }

    // After a host restart the completed turns exist only on disk: restore
    // them before claiming, or a resend of a completed turn would run again.
    if turn_id.is_some() {
        relay
            .ensure_turns_restored(&session_id.0)
            .await
            .map_err(PromptTurnError::Failed)?;
    }

    match relay
        .turn_watermark()
        .claim_turn(session_id.0.as_str(), turn_id.as_deref())
    {
        TurnClaim::Claimed => {}
        // A same-turn resend is only meaningful when the client named the
        // turn; a turnless duplicate is just another prompt while busy.
        TurnClaim::DuplicateInFlight if turn_id.is_some() => {
            debug!(
                "[prompt] resend of in-flight turn acknowledged (session {})",
                crate::logging::redact_session_id(&session_id.0)
            );
            return Ok(PromptAdmission::Receipt(PromptReply::receipt(
                ReceiptKind::InProgress,
            )));
        }
        TurnClaim::Completed => {
            debug!(
                "[prompt] resend of completed turn acknowledged (session {})",
                crate::logging::redact_session_id(&session_id.0)
            );
            return Ok(PromptAdmission::Receipt(PromptReply::receipt(
                ReceiptKind::Accepted,
            )));
        }
        TurnClaim::DuplicateInFlight | TurnClaim::Busy => {
            return Err(PromptTurnError::Busy {
                session_id: session_id.0,
            });
        }
    }
    let claim = PromptClaim {
        relay: Arc::clone(relay),
        session_id: session_id.0.clone(),
        turn_id: turn_id.clone(),
        armed: true,
    };

    // Everything from here on is non-cancellable. The driver may accept the
    // prompt at any point inside `start_prompt` (and sequence the durable
    // `user_prompt` on its own thread) even if the carrier drops this future
    // (peer gone, read task aborted) before the call returns; releasing the
    // claim then would treat a running turn as rejected and let a same-`turnId`
    // resend start a second one. So the ephemeral probe, `start_prompt`, the
    // durable flush and the claim handoff all run in a detached task that
    // OWNS the claim and reports the outcome through a oneshot. A rejected
    // start drops the claim (released, not completed). When the caller is gone
    // after a successful start, the task drives the turn to its terminal
    // outcome itself, so the claim is recorded completed exactly once and a
    // resend sees `in_progress` until then.
    let (accepted_tx, accepted_rx) = oneshot::channel::<Result<RunningPrompt, PromptTurnError>>();
    let acp = Arc::clone(acp);
    let relay = Arc::clone(relay);
    tokio::spawn(async move {
        let outcome = start_claimed_prompt(
            &acp,
            &relay,
            claim,
            agent_id,
            session_id,
            content,
            record_content,
            turn_id,
        )
        .await;
        if let Err(Ok(running)) = accepted_tx.send(outcome) {
            let _ = complete_prompt_turn(&acp, running).await;
        }
    });
    match accepted_rx.await {
        Ok(Ok(running)) => Ok(PromptAdmission::Running(running)),
        Ok(Err(error)) => Err(error),
        Err(_) => Err(PromptTurnError::Failed(
            "prompt acceptance task ended unexpectedly".to_string(),
        )),
    }
}

/// Body of the detached acceptance task: start the prompt on the driver and,
/// for durable sessions, flush the accepted `user_prompt`. Owns `claim`; any
/// early return drops it (releasing the claim of a prompt that was never
/// accepted).
#[allow(clippy::too_many_arguments)]
async fn start_claimed_prompt(
    acp: &Arc<AcpManager>,
    relay: &Arc<WsRelaySink>,
    claim: PromptClaim,
    agent_id: AgentId,
    session_id: SessionId,
    content: Vec<ContentBlock>,
    record_content: Vec<ContentBlock>,
    turn_id: Option<String>,
) -> Result<RunningPrompt, PromptTurnError> {
    let ephemeral = acp
        .is_ephemeral_session(&agent_id, session_id.clone())
        .await
        .map_err(PromptTurnError::Failed)?;

    // Ordinary bot turns carry the host's live item summary at the head of
    // THIS user prompt. It is deliberately not part of the standing
    // instructions / system prefix, so the cache prefix stays stable.
    let content = with_bot_live_preamble(acp, &session_id, content);

    // Durable `user_prompt`: sequenced + fanned out on the driver thread the
    // moment the driver accepts (never before, never after a chunk of its
    // turn). Ephemeral sessions have no durable history, so no record.
    let recovery_preview = crate::acp::session_recovery::prompt_preview_from_blocks(&record_content);
    let recovery_turn_id =
        crate::acp::session_recovery::derive_turn_id(&session_id.0, turn_id.as_deref());
    let on_accept: Option<PromptAcceptHook> = (!ephemeral).then(|| {
        let payload = json!({
            "agentId": agent_id.clone(),
            "sessionId": session_id.clone(),
            "turnId": turn_id.clone(),
            "content": record_content,
        });
        let relay = Arc::clone(relay);
        let sinks = acp.sinks().to_vec();
        let sid = session_id.0.clone();
        let accepted_turn_id = turn_id.clone();
        Box::new(move || {
            relay.record_user_prompt(&sid, payload);
            for sink in &sinks {
                sink.note_prompt_accepted(&sid, accepted_turn_id.as_deref());
            }
        }) as PromptAcceptHook
    });

    // Issue #1727: the claim serializes prompts of this session, so an unset
    // title here means this prompt is the one that derives it.
    let was_untitled = !ephemeral && relay.index_title_unset(&session_id.0);

    let started = acp
        .start_prompt(&agent_id, session_id.clone(), content, turn_id, on_accept)
        .await
        .map_err(PromptTurnError::Failed)?;

    // The driver accepted the turn: persist it as in flight so a power loss,
    // restart or crash leaves a recoverable record. Foreground/main-chat turns
    // are never resumed automatically at boot; they wait for the user banner.
    let metadata = acp
        .persistence()
        .and_then(|persistence| persistence.metadata(&session_id.0).ok());
    crate::acp::session_recovery::record_turn_started_global(
        crate::acp::session_recovery::InFlightTurnRecord {
            session_id: session_id.0.clone(),
            turn_id: recovery_turn_id,
            started_at_ms: crate::acp::session_recovery::now_ms(),
            prompt_preview: recovery_preview,
            bot_slug: metadata
                .as_ref()
                .and_then(|value| value.bot_slug.clone()),
            is_bot_task: false,
            item_id: metadata
                .as_ref()
                .and_then(|value| value.ref_id.as_deref())
                .and_then(crate::acp::session_recovery::item_id_from_ref),
            cwd: metadata
                .as_ref()
                .map(|value| value.cwd.trim().to_string())
                .filter(|value| !value.is_empty()),
            agent_config_id: metadata
                .as_ref()
                .and_then(|value| {
                    crate::acp::session_recovery::agent_config_id_from_namespace(
                        value.stable_agent_namespace.as_deref(),
                    )
                }),
        },
    );

    // The record was sequenced and enqueued, so a flush failure must not
    // unwind the accepted turn. The error text may embed the raw session
    // id/path, so only the redacted id is logged.
    if !ephemeral {
        if relay.flush_prompt_record(&session_id.0).await.is_err() {
            warn!(
                "[prompt] failed to flush accepted user_prompt for session {}",
                crate::logging::redact_session_id(&session_id.0)
            );
        }
        // Also after a failed flush: the writer may have applied the prompt
        // before the failure (e.g. only the index write failed), and the
        // check below publishes only when this prompt's derived title is set.
        relay.notify_prompt_title(&session_id.0, was_untitled);
    }
    Ok(RunningPrompt { started, claim })
}

/// Prepend the read-only live work block for an ordinary bot chat. Task and
/// group dispatch sessions already get their purpose-built prompt and skip.
fn bot_live_preamble(acp: &Arc<AcpManager>, session_id: &SessionId) -> Option<String> {
    let persistence = acp.persistence()?;
    let metadata = persistence.metadata(&session_id.0).ok()?;
    if metadata.bot_session_kind.is_some() {
        return None;
    }
    let slug = metadata.bot_slug?;
    let store = crate::web::store::global()?;
    let app_data = store.path().parent()?.to_path_buf();
    crate::bots::items::live_preamble(&app_data, &slug)
}

fn with_bot_live_preamble(
    acp: &Arc<AcpManager>,
    session_id: &SessionId,
    content: Vec<ContentBlock>,
) -> Vec<ContentBlock> {
    let Some(preamble) = bot_live_preamble(acp, session_id) else {
        return content;
    };
    let mut blocks = Vec::with_capacity(content.len() + 1);
    blocks.push(ContentBlock::Text(TextContent::new(preamble)));
    blocks.extend(content);
    blocks
}

/// Wait for the accepted turn and release its claim on ANY terminal outcome
/// (stop reason, RPC error, timeout, crash).
pub async fn complete_prompt_turn(
    acp: &Arc<AcpManager>,
    running: RunningPrompt,
) -> Result<StopReason, String> {
    let RunningPrompt { started, claim } = running;
    let release_session = claim.turn_id.is_none().then(|| claim.session_id.clone());
    let result = acp.wait_prompt(started).await;
    // Any terminal outcome (stop reason, RPC error, timeout, crash) ends the
    // turn, so the in-flight recovery marker is cleared immediately.
    crate::acp::session_recovery::clear_turn_global(&claim.session_id);
    claim.complete();
    if let Some(sid) = release_session {
        for sink in acp.sinks() {
            sink.note_turn_claim_released(&sid);
        }
    }
    result
}

/// Accept + wait in one call (the desktop command shape).
pub async fn run_prompt_turn(
    acp: &Arc<AcpManager>,
    relay: &Arc<WsRelaySink>,
    request: PromptTurnRequest,
) -> Result<PromptReply, PromptTurnError> {
    match accept_prompt_turn(acp, relay, request).await? {
        PromptAdmission::Receipt(reply) => Ok(reply),
        PromptAdmission::Running(running) => complete_prompt_turn(acp, running)
            .await
            .map(PromptReply::Stop)
            .map_err(PromptTurnError::Failed),
    }
}
