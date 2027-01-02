/**
 * Single transcript releasability assessment shared by cold suspend, the
 * global byte-budget eviction/trimming passes, and cold hydration retry guards.
 *
 * A transcript (or a prefix of it) may only be released for host reload when
 * ALL of the following hold:
 *  1. the host negotiated durable history (never `live_only`),
 *  2. every released record is covered by a host-confirmed watermark / id,
 *  3. no active protected content (running turn, streaming bubble, in-flight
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

/**
 * A spliced record's id is re-stamped into `switch-splice:<source>:<id>`
 * (nested once per hop). Its durability proof lives in the SOURCE session's
 * host-confirmed coverage: the source payload was read back from the host when
 * the band was spliced, and scroll-back re-reads that same source log to
 * restore the band. Resolving the innermost origin keeps spliced records
 * trimmable without ever treating the renderer-local seq as proof.
 */
function splicedSourceCoverage(
  id: string
): { coverage: HostConfirmedCoverage; originalId: string } | null {
  let rest = id
  let sourceId: string | undefined
  while (rest.startsWith(SWITCH_SPLICE_ID_PREFIX)) {
    const end = rest.indexOf(':', SWITCH_SPLICE_ID_PREFIX.length)
    if (end === -1) return null
    sourceId = rest.slice(SWITCH_SPLICE_ID_PREFIX.length, end)
    rest = rest.slice(end + 1)
  }
  if (!sourceId || rest.length === 0) return null
  const coverage = getHostConfirmedCoverage(sourceId)
  return coverage ? { coverage, originalId: rest } : null
}

function isMessageConfirmedByHost(coverage: HostConfirmedCoverage, message: ChatMessage): boolean {
  // A stale `streaming` flag on an old bubble is not proof the bubble is live;
  // protectedTailStartIndex keeps the trailing in-flight streaming tail, while
  // whole-transcript release separately rejects any streaming bubble.
  //
  // Only the host envelope seq (proven by a same-epoch host payload read-back
  // watermark) or a message id the host payload actually carried confirms a
  // message. The renderer's local `message.seq` counter is never durability
  // proof and must not release unpersisted replies.
  if (typeof message.hostSeq === 'number' && Number.isFinite(message.hostSeq)) {
    return message.hostSeq > 0 && message.hostSeq <= coverage.lastSeq
  }
  if (coverage.messageIds.has(message.id)) return true
  const origin = splicedSourceCoverage(message.id)
  return origin?.coverage.messageIds.has(origin.originalId) ?? false
}

function isToolCallConfirmedByHost(coverage: HostConfirmedCoverage, call: ToolCall): boolean {
  // Tool-call `seq` can be the renderer's local counter; only a tool-call id
  // present in the host-projected payload proves the card is restorable.
  if (coverage.toolCallIds.has(call.toolCallId)) return true
  const origin = splicedSourceCoverage(call.toolCallId)
  return origin?.coverage.toolCallIds.has(origin.originalId) ?? false
}

/**
 * True only when the host has confirmed every retained message and tool call
 * (and every switch marker's seq) of this session. The renderer's local index
 * projection never participates.
 */
export function isTranscriptCoveredByHost(state: AcpState, sessionId: string): boolean {
  const coverage = hostCoverageForSession(sessionId)
  if (!coverage) return false
  const messages = state.messages[sessionId] ?? []
  if (!messages.every((message) => isMessageConfirmedByHost(coverage, message))) return false
  const calls = state.toolCalls[sessionId] ?? []
  if (!calls.every((call) => isToolCallConfirmedByHost(coverage, call))) return false
  const switches = state.agentSwitches[sessionId] ?? []
  if (
    switches.some(
      (record) =>
        typeof record?.seq !== 'number' ||
        !Number.isFinite(record.seq) ||
        record.seq > coverage.lastSeq
    )
  ) {
    return false
  }
  const commandsPoint = state.commandsSeq?.[sessionId]
  if (commandsPoint && commandsPoint.seq > coverage.lastSeq) return false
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
  messages: readonly ChatMessage[],
  coverage: HostConfirmedCoverage | undefined
): number {
  if (!coverage) return 0
  let count = 0
  while (count < messages.length && isMessageConfirmedByHost(coverage, messages[count])) {
    count += 1
  }
  return count
}

export function isMessageHostConfirmed(
  message: ChatMessage,
  coverage: HostConfirmedCoverage | undefined
): boolean {
  return coverage !== undefined && isMessageConfirmedByHost(coverage, message)
}

export function isToolCallHostConfirmed(
  call: ToolCall,
  coverage: HostConfirmedCoverage | undefined
): boolean {
  return coverage !== undefined && isToolCallConfirmedByHost(coverage, call)
}
