/**
 * Prompt pending-reconcile (AD-6): the prompt-specific adapter over the generic
 * command engine (`lib/command-engine.ts`). A prompt command whose reply is
 * lost to a transport drop has an UNKNOWN outcome — it is neither failed nor
 * accepted. The turn view stays open ("Waiting to confirm") and the SAME
 * `turnId` (the prompt's `commandId`, AD-5) is resent until the host answers
 * with a receipt or the stop reason, or the turn resolves through its
 * `user_prompt` echo / `prompt_complete`.
 *
 * The engine owns the ladder, the one-resend-in-flight dedupe, the
 * `transportReconnecting` guard and the `outcome_unknown` hold; this module
 * binds it to the store: it publishes the per-session command state
 * (`promptCommandStates`), resolves the command from the recovered log, and
 * implements Stop (abandon).
 * Never logs prompt content — only session/turn ids and counts.
 */

import { acpApi, isPromptReceipt, type PromptDispatchResult, type SessionId } from '@/lib/acp-api'
import {
  abandonDetached,
  beginDetachedCommand,
  dropDetached,
  dropDetachedForCommand,
  getDetachedState,
  recheckDetached,
  resendDetached,
  revokeDetachedForCommand,
  settleCommand
} from '@/lib/command-engine'
import { logFrontendError } from '@/lib/log-api'
import {
  type UnconfirmedPromptIds,
  unconfirmedPromptStager
} from '@/lib/unconfirmed-prompt-staging'
import { readOnlyGuardOfSession } from '@/stores/github-chat-links-store'
import { dropRecordKey, finalizeStreaming, plainLastError, sessionProjectId } from '../helpers'
import { useAcpStore } from '../index'
import { activeWirePromptTurns, claimPromptTurnEnd, echoedWirePromptTurns } from '../shared-state'
import type { AcpState, PromptCommandState } from '../types'

export interface PromptReconcileHandlers {
  /** The prompt's wire `turnId` — its `commandId` (AD-5). */
  turnId: string
  resend: () => Promise<PromptDispatchResult>
  /** The host answered the resend (stop reason ⇒ the turn ran on this call). */
  onResult: (result: PromptDispatchResult) => void
  /** The host explicitly rejected the resend — a definite failure. */
  onDefiniteFailure: (err: unknown) => void
  /** The dispatch's own answer was `outcome_unknown` (hold: no auto-resend). */
  outcomeUnknown?: boolean
}

function publishState(sessionId: SessionId, state: PromptCommandState | null): void {
  useAcpStore.setState((s) => {
    if (state === null) {
      return s.promptCommandStates[sessionId]
        ? { promptCommandStates: dropRecordKey(s.promptCommandStates, sessionId) }
        : {}
    }
    return { promptCommandStates: { ...s.promptCommandStates, [sessionId]: state } }
  })
}

/**
 * CAP-6 guard of a read-only GitHub chat (Ask / Review), or null. The chat's
 * link names it on the device that started it; any other device finds it on
 * the replayed turns, since every turn carried it.
 */
export function readOnlyGuardOf(
  state: Pick<AcpState, 'sessions' | 'sessionIndex' | 'messages'>,
  sessionId: SessionId
): string | null {
  const linked = readOnlyGuardOfSession(sessionProjectId(state, sessionId), sessionId)
  if (linked) return linked
  const messages = state.messages[sessionId] ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const guard = messages[i].readOnlyGuard
    if (guard) return guard
  }
  return null
}

/**
 * Move a prompt command to pending-reconcile: the transport dropped before a
 * reply. Keeps the turn open and schedules a same-`turnId` resend.
 */
export function beginPromptReconcile(
  sessionId: SessionId,
  handlers: PromptReconcileHandlers
): void {
  beginDetachedCommand<PromptDispatchResult>({
    scope: sessionId,
    commandId: handlers.turnId,
    kind: 'send_prompt',
    entityKey: sessionId,
    resend: handlers.resend,
    onResult: handlers.onResult,
    onDefiniteFailure: handlers.onDefiniteFailure,
    outcomeUnknown: handlers.outcomeUnknown,
    isGone: () => {
      const state = useAcpStore.getState()
      const session = state.sessions[sessionId]
      return !session || (session.status === 'closed' && !state.openingHistoryIds[sessionId])
    },
    // While transport recovery is in flight, or after degraded recovery gave
    // up the live subscription, a timer tick re-arms instead of racing it.
    // The user can still manually re-check (same turn id) or let the next
    // recovery snapshot resolve the command.
    isBlocked: () => {
      const state = useAcpStore.getState()
      return state.transportReconnecting || state.degradedRecoverySessions[sessionId] === true
    },
    onChange: (state) => publishState(sessionId, state)
  })
}

/** Resolve the pending command (answered, echoed, completed, failed, cancelled). */
export function clearPromptReconcile(sessionId: SessionId): void {
  dropDetached(sessionId, 'accepted')
  // The engine only publishes for commands it holds; drop a stale projection.
  if (useAcpStore.getState().promptCommandStates[sessionId]) publishState(sessionId, null)
}

/**
 * Stop on a prompt that is still waiting to be confirmed: the user abandoned it.
 * The command is marked cancelled (no resend may dispatch it again) and the
 * turn id is claimed as ended, so a late host `prompt_complete` for it is
 * recognised as stale and cannot end a newer open turn. A resend already in
 * flight may still start the turn on the host: `afterInFlightSettles` runs
 * once it settles so the caller can send `cancel_prompt` again.
 * Returns whether a pending command existed.
 */
export function abandonPendingPrompt(
  sessionId: SessionId,
  afterInFlightSettles: () => void
): boolean {
  const turnId = abandonDetached(sessionId, afterInFlightSettles)
  if (!turnId) return false
  claimPromptTurnEnd(turnId)
  if (activeWirePromptTurns.get(sessionId) === turnId) activeWirePromptTurns.delete(sessionId)
  if (echoedWirePromptTurns.get(sessionId) === turnId) echoedWirePromptTurns.delete(sessionId)
  return true
}

/** Resolve the pending command only when it belongs to `turnId`. */
export function clearPromptReconcileForTurn(sessionId: SessionId, turnId: string): void {
  dropDetachedForCommand(sessionId, turnId)
}

export const PROMPT_EXPIRED_UNCONFIRMED_MESSAGE =
  'Prompt was not confirmed within 10 minutes; it was not resent. Check the chat before sending again.'

/**
 * Release the local optimistic turn view after an unconfirmed prompt's 10-minute
 * staging window expires. This never claims the prompt reached the agent: it
 * clears only the still-open local turn that belongs to `turnId`, records the
 * honest unconfirmed note, and leaves a newer turn / confirmed running turn
 * (echo acknowledged) untouched.
 */
export function releaseExpiredPromptTurn(
  sessionId: SessionId,
  turnId: string,
  options?: { expectedOpenTurnId?: string | null }
): boolean {
  const state = useAcpStore.getState()
  // An echo-confirmed turn is running on the host (awaiting its terminator).
  if (echoedWirePromptTurns.get(sessionId) === turnId) return false
  // A recovery command for a newer turn owns the session now.
  const pending = state.promptCommandStates[sessionId]
  if (pending && pending.commandId !== turnId) return false
  const activeWire = activeWirePromptTurns.get(sessionId)
  if (activeWire && activeWire !== turnId) return false
  const session = state.sessions[sessionId]
  if (!session || (!session.activeTurn && !session.openTurnId)) return false
  if (session.latestPromptTurnId !== turnId) return false
  if (
    options?.expectedOpenTurnId !== undefined &&
    session.openTurnId !== options.expectedOpenTurnId
  ) {
    return false
  }
  const expectedOpenTurnId = session.openTurnId
  let released = false
  useAcpStore.setState((s) => {
    const current = s.sessions[sessionId]
    if (
      !current ||
      (!current.activeTurn && !current.openTurnId) ||
      current.latestPromptTurnId !== turnId ||
      current.openTurnId !== expectedOpenTurnId
    ) {
      return {}
    }
    released = true
    return {
      messages: finalizeStreaming(s.messages, sessionId),
      sessions: {
        ...s.sessions,
        [sessionId]: {
          ...current,
          activeTurn: false,
          openTurnId: null,
          ...plainLastError(PROMPT_EXPIRED_UNCONFIRMED_MESSAGE)
        }
      }
    }
  })
  return released
}

/**
 * Revoke the local recovery state for one staged turn (expiry, or a resend
 * that no longer matches its original project/session/agent). Matching by
 * turn id means a newer turn on the same session keeps its own command state
 * and timers. The command-engine drop releases the resend/onResult closures
 * (and any prompt text they held) for that turn.
 */
function revokePromptRecoveryForTurn(sessionId: SessionId, turnId: string): void {
  // A confirmed (echo-acknowledged) running turn is not touched by an expired
  // staging record; only a still-unconfirmed local turn may be released.
  const confirmedEcho = echoedWirePromptTurns.get(sessionId) === turnId
  if (getDetachedState(sessionId)?.commandId === turnId) {
    revokeDetachedForCommand(sessionId, turnId)
  } else if (
    !getDetachedState(sessionId) &&
    useAcpStore.getState().promptCommandStates[sessionId]?.commandId === turnId
  ) {
    publishState(sessionId, null)
  }
  if (confirmedEcho) return
  if (activeWirePromptTurns.get(sessionId) === turnId) activeWirePromptTurns.delete(sessionId)
  if (echoedWirePromptTurns.get(sessionId) === turnId) echoedWirePromptTurns.delete(sessionId)
  releaseExpiredPromptTurn(sessionId, turnId)
}

// Expiry notifications carry identifiers only; drop that exact turn's recovery
// state (never a newer turn) so the engine releases the old prompt closures.
unconfirmedPromptStager.subscribeExpiry((ids) => {
  revokePromptRecoveryForTurn(ids.sessionId, ids.turnId)
})

/**
 * Build a resend closure that captures ONLY the original identifiers. Before
 * every send it re-reads the current session + staging record, verifying the
 * original project/session/turn/agent still match and the record is unexpired.
 * Expiry/clear/agent-switch revokes that exact recovery state and throws
 * without dispatching; a newer turn on the same session is left untouched.
 */
export function createStagedPromptResend(
  ids: UnconfirmedPromptIds,
  options?: { singleText?: boolean }
): () => Promise<PromptDispatchResult> {
  return () => {
    const state = useAcpStore.getState()
    const session = state.sessions[ids.sessionId]
    if (!session) throw new Error(`unknown session ${ids.sessionId}`)
    if ((session.projectId ?? '') !== ids.projectId || session.agentId !== ids.agentId) {
      unconfirmedPromptStager.clearForAbandon(ids)
      revokePromptRecoveryForTurn(ids.sessionId, ids.turnId)
      throw new Error(
        `staged prompt ${ids.turnId} no longer matches its original project/session/agent`
      )
    }
    const record = unconfirmedPromptStager.get(ids)
    if (!record) {
      revokePromptRecoveryForTurn(ids.sessionId, ids.turnId)
      throw new Error(`staged prompt ${ids.turnId} expired or was cleared`)
    }
    const guard = readOnlyGuardOf(state, ids.sessionId)
    const userBlock = { type: 'text' as const, text: record.text }
    // `undefined` displayText means the original wire had no display override
    // (display == wire, guard included); `''` means an explicit empty override
    // (summary-only handoff: no user bubble); non-empty is the display-only text.
    const displayBlocks =
      record.displayText === undefined
        ? null
        : record.displayText === ''
          ? []
          : [{ type: 'text' as const, text: record.displayText }]
    if (guard) {
      const guardBlock = { type: 'text' as const, text: guard }
      return acpApi.sendPromptBlocks(
        session.agentId,
        ids.sessionId,
        [guardBlock, userBlock],
        ids.turnId,
        displayBlocks === null ? [guardBlock, userBlock] : [guardBlock, ...displayBlocks]
      )
    }
    const displayOverride =
      displayBlocks === null || displayBlocks.length === 0 ? undefined : displayBlocks
    if (options?.singleText === true) {
      return acpApi.sendPrompt(
        session.agentId,
        ids.sessionId,
        record.text,
        ids.turnId,
        displayOverride
      )
    }
    return acpApi.sendPromptBlocks(
      session.agentId,
      ids.sessionId,
      [userBlock],
      ids.turnId,
      displayOverride
    )
  }
}

/**
 * Transport recovery (reconnect finished / snapshot installed): resend every
 * pending command now, or just `sessionId`'s. Deduped — a session with a
 * resend already in flight is skipped, and so is a command the host reported
 * as outcome-unknown (only {@link recheckPendingPrompt} asks again).
 */
export function resendPendingPrompts(sessionId?: SessionId): void {
  resendDetached(sessionId)
}

/** Manual re-check: resend the SAME turn id now, whatever the command's state. */
export function recheckPendingPrompt(sessionId: SessionId): boolean {
  return recheckDetached(sessionId)
}

/**
 * Same-process history reopen recovery for a staged, unknown-outcome text
 * prompt. History entries with `turn:<turnId>` are matching evidence: the
 * staged entry is cleared and nothing is restored/duplicated. Otherwise the
 * existing pending-reconcile engine is re-armed in the explicit outcomeUnknown
 * hold (no timers / auto-resend); the notice offers only manual Re-check with
 * the same turn id or Stop. Attachments are never staged or restored.
 */
function beginRestoredUnknownPrompt(ids: UnconfirmedPromptIds): void {
  const sessionId = ids.sessionId
  activeWirePromptTurns.set(sessionId, ids.turnId)
  beginPromptReconcile(sessionId, {
    turnId: ids.turnId,
    resend: createStagedPromptResend(ids),
    onResult: (result) => {
      settleCommand(ids.turnId, 'accepted')
      unconfirmedPromptStager.clearForReceipt(ids)
      void logFrontendError({
        level: 'info',
        source: 'acp-store.promptReconcile',
        message: `Restored prompt turn ${ids.turnId} on session ${sessionId} answered ${
          isPromptReceipt(result)
            ? `with a ${result.receipt} receipt`
            : `with stop reason ${result}`
        }; awaiting its prompt_complete`
      })
      useAcpStore.setState((s) => {
        const current = s.sessions[sessionId]
        if (!current) return {}
        return {
          sessions: {
            ...s.sessions,
            [sessionId]: {
              ...current,
              activeTurn: true,
              openTurnId: `turn:${ids.turnId}`,
              ...plainLastError(null)
            }
          }
        }
      })
    },
    onDefiniteFailure: (rejection) => {
      settleCommand(ids.turnId, 'rejected')
      unconfirmedPromptStager.clearForReceipt(ids)
      clearPromptReconcile(sessionId)
      activeWirePromptTurns.delete(sessionId)
      echoedWirePromptTurns.delete(sessionId)
      useAcpStore.setState((s) => {
        const current = s.sessions[sessionId]
        if (!current) return {}
        return {
          sessions: {
            ...s.sessions,
            [sessionId]: {
              ...current,
              activeTurn: false,
              openTurnId: null,
              lastError: String(rejection)
            }
          }
        }
      })
    },
    outcomeUnknown: true
  })
}

export function restoreStagedUnknownPrompt(
  sessionId: SessionId,
  projectId: string,
  historyMessages: readonly { id?: string; role?: string }[]
): boolean {
  const recoverable = unconfirmedPromptStager.recoverableAgainstHistory(
    projectId,
    sessionId,
    historyMessages
  )
  if (recoverable.length === 0) return false
  const session = useAcpStore.getState().sessions[sessionId]
  if (!session) return false
  const matching = recoverable.filter(
    (entry) => entry.projectId === projectId && entry.agentId === session.agentId
  )
  // A staged prompt for another agent (session agent switched) is never
  // restored on this one; drop that stale scope rather than surfacing it.
  for (const entry of recoverable) {
    if (entry.agentId !== session.agentId || entry.projectId !== projectId) {
      unconfirmedPromptStager.clearForAbandon(entry)
    }
  }
  const chosen = matching[matching.length - 1]
  if (!chosen) return false
  // Hand the recovery state only the identifiers: the helpers above capture no
  // record/recoverable/text reference, and expiry revocation clears the engine
  // handlers so even an in-flight resend settles without retaining the text.
  beginRestoredUnknownPrompt({
    projectId,
    sessionId,
    turnId: chosen.turnId,
    agentId: chosen.agentId
  })
  return true
}

/** Raw snapshot record the recovery path hands over (`WsEvent` shape). */
export interface RecoveryEventLike {
  type: string
  payload: unknown
}

function payloadField(payload: unknown, key: string): unknown {
  return typeof payload === 'object' && payload !== null && key in payload
    ? (payload as Record<string, unknown>)[key]
    : undefined
}

/**
 * Snapshot recovery (resubscribe after a stale/dropped socket) installed the
 * session's transcript. Resolve this client's open prompt turn from it: the
 * turn's terminator ends the turn, its `user_prompt` echo proves acceptance,
 * and otherwise a pending command is resent right away (same turn id).
 */
export function reconcilePromptAfterRecovery(
  sessionId: SessionId,
  events: readonly RecoveryEventLike[]
): void {
  const wireTurnId = activeWirePromptTurns.get(sessionId)
  if (!wireTurnId) return
  const session = useAcpStore.getState().sessions[sessionId]
  if (!session) return
  let accepted = false
  for (const event of events) {
    if (payloadField(event.payload, 'turnId') !== wireTurnId) continue
    if (event.type === 'prompt_complete') {
      const stopReason = payloadField(event.payload, 'stopReason')
      useAcpStore.getState()._onPromptComplete({
        agentId: session.agentId,
        sessionId,
        stopReason: typeof stopReason === 'string' ? stopReason : 'end_turn',
        turnId: wireTurnId
      })
      return
    }
    if (event.type === 'user_prompt') accepted = true
  }
  if (accepted) clearPromptReconcileForTurn(sessionId, wireTurnId)
  else resendPendingPrompts(sessionId)
}
