/**
 * Single transcript releasability assessment shared by cold suspend, the
 * global byte-budget eviction/trimming passes, and cold hydration retry guards.
 *
 * A transcript (or a prefix of it) may only be released for host reload when
 * ALL of the following hold:
 *  1. the host negotiated durable history (never `live_only`),
 *  2. every released record is covered by a host-confirmed durable watermark /
 *     id of the SAME session log epoch (`durableSeq`, never `lastSeq` or a
 *     renderer-local counter),
 *  3. spliced records resolve to their innermost source session, verify that
 *     source's current log epoch and coverage, and never borrow the target
 *     session's watermark,
 *  4. no active protected content (running turn, streaming bubble, in-flight
 *     tool/subagent, pending approval, restore, launch, ...) rides on it.
 *
 * A renderer-local `sessionIndex` row or a cached payload alone is never proof
 * that the host can restore the transcript.
 */

import type { ToolCall } from '@/lib/acp-api'
import {
  getHostConfirmedCoverage,
  type HostConfirmedCoverage,
  isHostPersistenceAvailable
} from '@/lib/acp-history-persistence'
import { isAcpSessionProtected } from '@/lib/acp-session-protection'
import { SWITCH_SPLICE_ID_PREFIX } from './helpers'
import { spliceOrigin } from './slices/switch-seam'
import type { AcpState, ChatMessage } from './types'

export interface SessionTranscriptReleaseAssessment {
  hostPersistenceAvailable: boolean
  protectedContent: boolean
  coverage?: HostConfirmedCoverage
  fullyCovered: boolean
}

/** Host-confirmed coverage for a session, only while host history is durable. */
export function hostCoverageForSession(sessionId: string): HostConfirmedCoverage | undefined {
  if (!isHostPersistenceAvailable()) return undefined
  return getHostConfirmedCoverage(sessionId)
}

/**
 * True when the session carries in-memory content that must not be released:
 * protected running work (turn/replay/queue/approval/question/subagent/
 * background command/restore) plus any streaming bubble or non-terminal tool
 * call that has not been proven persisted.
 */
export function hasProtectedTranscriptContent(state: AcpState, sessionId: string): boolean {
  if (isAcpSessionProtected(state, sessionId)) return true
  const messages = state.messages[sessionId] ?? []
  if (messages.some((message) => message.streaming === true)) return true
  const calls = state.toolCalls[sessionId] ?? []
  return calls.some((call) => {
    if (call.subagent?.activity === 'running' || call.subagent?.activity === 'requires_action') {
      return true
    }
    if (call.restoredSummary === true) return false
    return call.status !== 'completed' && call.status !== 'failed'
  })
}

/** The session's current host-minted log epoch, when the index knows it. */
function currentSessionEpoch(state: AcpState, sessionId: string): string | undefined {
  const entry = state.sessionIndex.find((item) => item.id === sessionId)
  return typeof entry?.logEpoch === 'string' && entry.logEpoch.length > 0
    ? entry.logEpoch
    : undefined
}

/**
 * Coverage belongs to the session's CURRENT log incarnation. A different
 * epoch (a reopened/replaced log) invalidates it even when the old entry has
 * not been swept yet.
 */
function coverageMatchesSessionEpoch(
  state: AcpState,
  sessionId: string,
  coverage: HostConfirmedCoverage | undefined
): coverage is HostConfirmedCoverage {
  if (!coverage) return false
  const current = currentSessionEpoch(state, sessionId)
  if (current === undefined) return true
  return coverage.logEpoch === current
}

/** A spliced record's coverage comes from its innermost source session. */
function splicedSourceCoverage(
  state: AcpState,
  id: string
): { coverage: HostConfirmedCoverage; originalId: string; sourceId: string } | null {
  if (!id.startsWith(SWITCH_SPLICE_ID_PREFIX)) return null
  const origin = spliceOrigin(id)
  if (!origin || !origin.sourceId || !origin.originalId) return null
  const coverage = hostCoverageForSession(origin.sourceId)
  if (!coverageMatchesSessionEpoch(state, origin.sourceId, coverage)) return null
  return { coverage, originalId: origin.originalId, sourceId: origin.sourceId }
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isMessageConfirmedByHost(
  state: AcpState,
  sessionId: string,
  coverage: HostConfirmedCoverage,
  message: ChatMessage
): boolean {
  // A spliced record belongs to its innermost source log: validate the source
  // session id + current epoch and use ONLY the source's durable coverage. Its
  // residual `hostSeq` (if any) is the source's seq, never the target's.
  const spliced = splicedSourceCoverage(state, message.id)
  if (spliced) {
    if (spliced.coverage.messageIds.has(spliced.originalId)) return true
    return finitePositive(message.hostSeq) && message.hostSeq <= spliced.coverage.durableSeq
  }
  if (!coverageMatchesSessionEpoch(state, sessionId, coverage)) return false
  // Only the host envelope seq (proven by a same-epoch durable read-back) or a
  // message id the host payload actually carried confirms a message. The
  // renderer's local `message.seq` counter is never durability proof.
  if (finitePositive(message.hostSeq)) {
    return message.hostSeq <= coverage.durableSeq
  }
  return coverage.messageIds.has(message.id)
}

function isToolCallConfirmedByHost(
  state: AcpState,
  sessionId: string,
  coverage: HostConfirmedCoverage,
  call: ToolCall
): boolean {
  // Tool-call `seq` can be the renderer's local counter; only a tool-call id
  // present in the host-projected payload proves the card is restorable.
  const spliced = splicedSourceCoverage(state, call.toolCallId)
  if (spliced) return spliced.coverage.toolCallIds.has(spliced.originalId)
  if (!coverageMatchesSessionEpoch(state, sessionId, coverage)) return false
  return coverage.toolCallIds.has(call.toolCallId)
}

/**
 * True only when the host has confirmed every retained message and tool call
 * (and every switch marker's seq) of this session. The renderer's local index
 * projection never participates.
 */
export function isTranscriptCoveredByHost(state: AcpState, sessionId: string): boolean {
  const coverage = hostCoverageForSession(sessionId)
  if (!coverageMatchesSessionEpoch(state, sessionId, coverage)) return false
  const messages = state.messages[sessionId] ?? []
  if (!messages.every((message) => isMessageConfirmedByHost(state, sessionId, coverage, message))) {
    return false
  }
  const calls = state.toolCalls[sessionId] ?? []
  if (!calls.every((call) => isToolCallConfirmedByHost(state, sessionId, coverage, call))) {
    return false
  }
  const switches = state.agentSwitches[sessionId] ?? []
  if (
    switches.some((record) => {
      if (typeof record?.id === 'string' && record.id.startsWith(SWITCH_SPLICE_ID_PREFIX)) {
        return !splicedSourceCoverage(state, record.id)
      }
      return !finitePositive(record?.seq) || record.seq > coverage.durableSeq
    })
  ) {
    return false
  }
  const commandsPoint = state.commandsSeq?.[sessionId]
  if (commandsPoint && commandsPoint.seq > coverage.durableSeq) return false
  return true
}

/** The full assessment behind the single releasability decision. */
export function assessSessionTranscriptReleasability(
  state: AcpState,
  sessionId: string
): SessionTranscriptReleaseAssessment {
  const hostPersistenceAvailable = isHostPersistenceAvailable()
  const protectedContent = hasProtectedTranscriptContent(state, sessionId)
  const coverage = hostPersistenceAvailable ? getHostConfirmedCoverage(sessionId) : undefined
  const fullyCovered =
    hostPersistenceAvailable &&
    coverage !== undefined &&
    coverageMatchesSessionEpoch(state, sessionId, coverage) &&
    isTranscriptCoveredByHost(state, sessionId)
  return { hostPersistenceAvailable, protectedContent, coverage, fullyCovered }
}

/**
 * The single gate for releasing a whole session transcript (cold suspend or
 * the 64 MiB budget's whole-session eviction). Host persistence must be
 * durable, every record host-confirmed, and no active content protected.
 */
export function canReleaseSessionTranscript(state: AcpState, sessionId: string): boolean {
  const assessment = assessSessionTranscriptReleasability(state, sessionId)
  return (
    assessment.hostPersistenceAvailable && !assessment.protectedContent && assessment.fullyCovered
  )
}

/** Number of leading messages the host has confirmed (trimmable prefix cap). */
export function hostConfirmedPrefixLength(
  state: AcpState,
  sessionId: string,
  messages: readonly ChatMessage[],
  coverage: HostConfirmedCoverage | undefined
): number {
  if (!coverageMatchesSessionEpoch(state, sessionId, coverage)) return 0
  let count = 0
  while (
    count < messages.length &&
    isMessageConfirmedByHost(state, sessionId, coverage, messages[count])
  ) {
    count += 1
  }
  return count
}

export function isMessageHostConfirmed(
  state: AcpState,
  sessionId: string,
  message: ChatMessage,
  coverage: HostConfirmedCoverage | undefined
): boolean {
  return (
    coverageMatchesSessionEpoch(state, sessionId, coverage) &&
    isMessageConfirmedByHost(state, sessionId, coverage, message)
  )
}

export function isToolCallHostConfirmed(
  state: AcpState,
  sessionId: string,
  call: ToolCall,
  coverage: HostConfirmedCoverage | undefined
): boolean {
  return (
    coverageMatchesSessionEpoch(state, sessionId, coverage) &&
    isToolCallConfirmedByHost(state, sessionId, coverage, call)
  )
}
