/**
 * Transcript slice — extracted from ../acp-store.ts (spec-04 PR B). Pure move, no logic changes.
 */

import type { StateCreator } from 'zustand'
import {
  alignSessionModelProjection,
  withSessionModelOnIndex
} from '@/components/chat/chat-input-bar-config'
import { resolveReportedCacheUsage } from '@/components/chat/context-usage-estimator'
import { stripHandoffPreamble } from '@/components/chat/handoff-summary'
import { applyTerminalStream, type TerminalStreamFields } from '@/components/chat/terminal-output'
import { isTerminalToolStatus, type TurnTelemetrySnapshot } from '@/components/chat/turn-telemetry'
import { getWindowLifecycleSnapshot, subscribeWindowLifecycle } from '@/hooks/use-visibility-state'
import type {
  ContentBlock,
  MessageChunkEvent,
  SessionId,
  SessionInfoUpdateEvent,
  SessionMode,
  SessionUsage,
  ToolCall,
  ToolCallContent
} from '@/lib/acp-api'
import {
  getCachedSessionPayload,
  getHostConfirmedCoverage,
  invalidateSessionPayloadReads,
  isHostPersistenceAvailable,
  isSessionPayloadReadCurrent,
  loadSessionPayload,
  markSessionPayloadPinned,
  releaseSessionPayloadCache,
  reloadSessionPayloadFromHost,
  restoredToolCalls,
  type SessionPayload,
  sessionPayloadReadGeneration,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { isAcpSessionProtected } from '@/lib/acp-session-protection'
import { hostPermissionTierFromModeId } from '@/lib/agents/permission-tiers'
import { isBotWakeTurnId, isOrcaItemWakeText } from '@/lib/bot-item-wake'
import {
  estimateMessageBytes,
  estimateRecordBytes,
  estimateToolCallBytes,
  estimateTranscriptBytes,
  transcriptByteBudget
} from '@/lib/chat-history-budget'
import { splitReadOnlyGuard } from '@/lib/github-handoff/read-only-guard'
import { logFrontendError } from '@/lib/log-api'
import { isPeerMailText } from '@/lib/peer-mail'
import { markPlanTool, planEventHasList, plansAfterToolCall } from '@/lib/plan-session'
import { wireBlocksToDisplay } from '@/lib/skills-wire-reverse'
import { parseSubagentUpdate } from '@/lib/subagent-update'
import { unconfirmedPromptStager } from '@/lib/unconfirmed-prompt-staging'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { dismissSettledChildApprovals } from '../child-approvals'
import { forgetComposerSession, persistComposerOptions } from '../composer-options'
import {
  acceptsSessionTranscriptEvents,
  cacheOptionsFromSession,
  dropHiddenToolCalls,
  dropPlanForSession,
  dropRecordKey,
  fileChangeSummary,
  hasActiveAssistantTail,
  isPersistedTwin,
  isServerHistoryMode,
  lastUserIndex,
  MAX_COLD_SESSION_SNAPSHOTS,
  mayStartChunkMessage,
  mergeAgentConfigOptions,
  newId,
  partitionTranscriptTurns,
  SWITCH_SPLICE_ID_PREFIX,
  sessionTurnBusy,
  toolIntervened,
  withCommands,
  writeOptionsCacheFromSession
} from '../helpers'
import { forgetHistoryHead, noteHistoryHead } from '../history-head'
import { forgetHostReports } from '../host-session-reports'
import { useAcpStore } from '../index'
import { withRateLimit } from '../rate-limit'
import { forgetRegistryMcpServers } from '../registry-mcp-fingerprints'
import {
  activeWirePromptTurns,
  bugReportCollectors,
  commitMessageCollectors,
  echoedWirePromptTurns,
  forgetWakeTurnAgents,
  handoffOnlyTurnIds,
  historySeqWatermarks,
  isCurrentSessionReopen,
  isHistoryCoveredEvent,
  isHistoryCoveredToolEvent,
  isWakeTurnAgent,
  liveSwitchSources,
  liveTurnReplaySeq,
  MAX_BUG_REPORT_RESPONSE_CHARS,
  MAX_COMMIT_MESSAGE_RESPONSE_CHARS,
  MAX_TERMINAL_ASSIST_RESPONSE_CHARS,
  nextSeq,
  noteWakeTurnAgent,
  persistSession,
  rejectBugReportCollector,
  rejectCommitMessageCollector,
  rejectTerminalAssistCollector,
  sessionReopenGenerations,
  terminalAssistCollectors
} from '../shared-state'
import { appendSubagentChunk, withSubagentIngest } from '../subagent-transcript'
import {
  canReleaseSessionTranscript,
  hasProtectedTranscriptContent,
  hostConfirmedPrefixLength,
  hostCoverageForSession,
  isMessageHostConfirmed
} from '../transcript-releasability'
import {
  beginTurnTelemetry,
  forgetTurnTelemetry,
  trackTurnCacheUsage,
  trackTurnModelChunk,
  trackTurnToolEnd,
  trackTurnToolStart
} from '../turn-telemetry-state'
import type {
  AcpSession,
  AcpState,
  ChatMessage,
  LoadOlderResult,
  MessageRole,
  OpenCodeSessionNotice
} from '../types'
import { clearPromptReconcile, clearPromptReconcileForTurn } from './prompt-reconcile'
import {
  anchorIndex,
  newestOfPreviousBand,
  olderInSourceBand,
  renderableRows,
  spliceOrigin
} from './switch-seam'
import { createFlushClock, type FlushTier } from './transcript-flush-clock'

function sameOpencodeNotice(
  left: OpenCodeSessionNotice | undefined,
  right: OpenCodeSessionNotice | undefined
): boolean {
  if (left == null && right == null) return true
  if (left == null || right == null) return false
  return left.compaction === right.compaction && left.retryAttempt === right.retryAttempt
}

/** Apply one session-info marker. Absent fields keep the previous notice. */
export function nextOpencodeNotice(
  prev: OpenCodeSessionNotice | undefined,
  event: Pick<SessionInfoUpdateEvent, 'compaction' | 'retry'>
): OpenCodeSessionNotice | undefined {
  let compaction = prev?.compaction ?? null
  let retryAttempt = prev?.retryAttempt ?? null
  let changed = false
  if (event.compaction) {
    changed = true
    if (event.compaction.status === 'completed') compaction = null
    else if (event.compaction.status === 'started') compaction = 'started'
    else if (event.compaction.status === 'failed') compaction = 'failed'
  }
  if (event.retry === null) {
    changed = true
    retryAttempt = null
  } else if (event.retry) {
    changed = true
    retryAttempt = event.retry.attempt
  }
  if (!changed) return prev
  if (compaction == null && retryAttempt == null) return undefined
  return { compaction, retryAttempt }
}

/**
 * Slack (in messages) for the streaming-prefix twin rule, measured as
 * `liveDistFromEnd - candidateDistFromEnd`. The persisted/live overlap ends
 * at "now" on both sides, so real twin pairs sit at matching distances; a
 * positive-only slack absorbs live bubbles appended after the payload read
 * (chunks that arrived mid-fold) without letting the prefix rule reach deep
 * history, where a short streaming text could collide with an unrelated
 * earlier message.
 */
const TWIN_SEAM_SLACK = 4

/**
 * Append text to a ContentBlock array, coalescing into a trailing text block.
 *
 * When `own` is true (the coalesced streaming path) the merge is amortized per
 * rAF flush: the FIRST text append of a flush takes a private copy of the
 * trailing block (cheap — the text string is shared by reference) and buffers
 * the chunk text; every later append of the same flush pushes its suffix onto
 * that buffer. {@link sealPendingTextDeltas} (end of `flushCoalescedTier`) joins
 * the buffered parts into the copy's `text` exactly once, so a frame's chunk
 * burst costs O(total delta) instead of O(N × full text) full-text copies —
 * and because the first append copies, no previously committed object (an
 * earlier store state, the payload cache, or a restored transcript) is ever
 * mutated. Store output is byte-identical to the eager path.
 */
export function appendBlocks(
  existing: ContentBlock[],
  incoming: ContentBlock,
  own = false
): ContentBlock[] {
  if (incoming.type === 'text') {
    const last = existing[existing.length - 1]
    if (last && last.type === 'text') {
      const suffix = incoming.text ?? ''
      if (own) {
        const parts = textDeltaParts.get(last)
        if (parts) {
          // Already merged into this flush — extend the buffered delta only.
          parts.push(suffix)
          return existing
        }
        // First text append this flush: take a private copy and buffer the
        // suffix; the join happens once in sealPendingTextDeltas.
        const owned: ContentBlock = { ...last }
        textDeltaParts.set(owned, [suffix])
        return [...existing.slice(0, -1), owned]
      }
      const merged: ContentBlock = { ...last, text: (last.text ?? '') + suffix }
      return [...existing.slice(0, -1), merged]
    }
  }
  return [...existing, incoming]
}

/**
 * Buffered text deltas for the current rAF flush, keyed by the private block
 * copy `appendBlocks(..., own)` created (object key — the copy is unique per
 * open stream; insertion order preserves registration).
 * `sealPendingTextDeltas` joins each block's parts into its `text` and
 * clears the map at the end of a flush.
 */
const textDeltaParts = new Map<ContentBlock, string[]>()

/**
 * Join and clear the buffered text deltas at the end of a coalesce flush.
 * Called once per flush AFTER all buffered applies ran, so each open stream's
 * trailing block holds its full text (`base + Σ deltas`) when the merged
 * `set()` commits — byte-identical to sequential eager appends.
 */
function sealPendingTextDeltas(): void {
  if (textDeltaParts.size === 0) return
  for (const [block, parts] of textDeltaParts) {
    if (parts.length > 0) {
      block.text = (block.text ?? '') + parts.join('')
    }
  }
  textDeltaParts.clear()
}

/**
 * Maximum UTF-16 length of a string `rawOutput` retained on a live tool card
 * (CAP-2). Mirrors the host's per-call byte budget
 * (the host durable projection's 32 KiB per-call cap): a giant tool result clamps to
 * this length + a truncation marker so one call cannot balloon the live
 * window. Only string `rawOutput` is clamped on live update; non-string
 * `rawOutput` and `content` are agent-structural and left to the host's
 * durable sanitize.
 */
const MAX_LIVE_RAW_OUTPUT_CHARS = 32 * 1024

/** Suffix appended to a clamped `rawOutput` (no content follows it). */
const RAW_OUTPUT_TRUNCATION_MARKER = '\n[termul: tool output truncated]'

/**
 * Tool-call ids whose oversized fields were already clamp-logged (CAP-2/F-2).
 * A streaming giant output re-sends per update; the boundary log fires once
 * per id, not per update. Cleared in `dropSessionTranscriptState`.
 */
const clampedToolCallIds = new Set<string>()

/**
 * Bound for the clamp-log dedup set: entries expire FIFO past the cap so a
 * long-lived session emitting more clamped calls than the live window holds
 * cannot grow the set unboundedly between trims. An evicted id simply
 * re-logs on its next clamp — the cap bounds retention, not correctness.
 */
const MAX_CLAMP_LOGGED_CALL_IDS = 1024

/**
 * Bounded dedup key for {@link clampedToolCallIds}: agent-sourced ids are
 * unbounded, so the set entry and the log line key on a truncated prefix —
 * a giant id cannot smuggle megabytes into either.
 */
function clampLogKey(toolCallId: string): string {
  return toolCallId.length > MAX_LIVE_TOOL_CALL_TITLE_CHARS
    ? `${toolCallId.slice(0, MAX_LIVE_TOOL_CALL_TITLE_CHARS)}…`
    : toolCallId
}

function logToolCallClampOnce(sessionId: SessionId, toolCallId: string, what: string): void {
  const key = clampLogKey(toolCallId)
  if (clampedToolCallIds.has(key)) return
  // FIFO-evict the oldest entry at the cap (a Set iterates insertion order).
  if (clampedToolCallIds.size >= MAX_CLAMP_LOGGED_CALL_IDS) {
    const oldest = clampedToolCallIds.values().next().value
    if (oldest !== undefined) clampedToolCallIds.delete(oldest)
  }
  clampedToolCallIds.add(key)
  void logFrontendError({
    level: 'warn',
    source: 'acp.store',
    message: `${what} for call ${key} (session ${sessionId})`
  })
}

/** Serialized JSON length, tolerant of non-serializable agent payloads. */
function serializedLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Keep the small fields of an over-budget agent object verbatim —
 * `path`/`command`/`query`/`description` drive the chip label, the open-file
 * action, and subagent detection, and `readableOutput`'s text keys drive the
 * card fallback — while the oversized values (a write_file `content` body, a
 * giant embedded blob) are dropped. A projected object still over the bound,
 * or a non-object oversize value, drops entirely. Returns the original
 * reference when the value is already within `boundChars`.
 */
function projectUnderBound(value: unknown, boundChars: number): unknown {
  if (value === undefined || value === null) return value
  if (serializedLength(value) <= boundChars) return value
  if (typeof value !== 'object' || Array.isArray(value)) return undefined
  const projected: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (serializedLength(entry) <= boundChars) projected[key] = entry
  }
  return serializedLength(projected) <= boundChars ? projected : undefined
}

/**
 * Clamp a `rawOutput` to the live bound (CAP-2/F-2). String outputs clamp at
 * {@link MAX_LIVE_RAW_OUTPUT_CHARS} + a truncation marker; non-string agent
 * payloads keep only their small fields (the same projection `rawInput`
 * gets) so a giant embedded blob cannot bypass the bound by arriving as an
 * object. Returns the original value when no clamp is needed. Logs the clamp
 * WITHOUT the content — once per toolCallId.
 */
function clampLiveRawOutput(sessionId: SessionId, toolCallId: string, rawOutput: unknown): unknown {
  if (typeof rawOutput !== 'string') {
    const projected = projectUnderBound(rawOutput, MAX_LIVE_RAW_OUTPUT_CHARS)
    if (projected !== rawOutput) {
      logToolCallClampOnce(sessionId, toolCallId, 'Clamped tool rawOutput')
    }
    return projected
  }
  if (rawOutput.length <= MAX_LIVE_RAW_OUTPUT_CHARS) return rawOutput
  logToolCallClampOnce(sessionId, toolCallId, 'Clamped tool rawOutput')
  return rawOutput.slice(0, MAX_LIVE_RAW_OUTPUT_CHARS) + RAW_OUTPUT_TRUNCATION_MARKER
}

/**
 * Maximum UTF-16 length of a single text leaf inside a live tool call's
 * `content` items, and of a serialized `rawInput` (CAP-2 gap — F-2).
 * `rawOutput` already clamps at {@link MAX_LIVE_RAW_OUTPUT_CHARS}, but diff
 * `oldText`/`newText` (full file bodies) and write-file `rawInput` payloads
 * bypassed the live bound entirely: the host forwards tool calls verbatim,
 * so 500 retained calls × unbounded fields let a few ACP sessions grow the
 * WebView heap by gigabytes (#901). 64 KiB per leaf keeps ordinary file
 * diffs rendering while bounding the pathological cases; a marker suffix
 * keeps the clamp visible instead of looking like corrupt data.
 */
const MAX_LIVE_TOOL_CALL_FIELD_CHARS = 64 * 1024

/**
 * Serialized bound for a live call's whole `content` array after per-item
 * clamps. Still-over-budget content degrades field-wise — the same degrade
 * the durable Rust projection applies to
 * over-budget calls — rather than retaining megabytes of serialized items.
 */
const MAX_LIVE_TOOL_CALL_CONTENT_CHARS = 256 * 1024

/**
 * Catch-all serialized bound for one live tool call after every field clamp
 * (F-2). `ToolCall`'s index signature lets an agent attach arbitrary fields;
 * `locations` and other unaccounted payloads would otherwise bypass the
 * per-field bounds. A call still over this limit degrades to its structural
 * subset — the same contract the durable mirror applies.
 */
const MAX_LIVE_TOOL_CALL_TOTAL_CHARS = 384 * 1024
/** Bound for the canonical subagent record in the degraded subset. */
const MAX_SUBAGENT_RECORD_CHARS = 16 * 1024

/** Agent-controlled titles are unbounded strings — bound them like the durable path. */
const MAX_LIVE_TOOL_CALL_TITLE_CHARS = 1024

/** `locations` is a UI hint array; more than a few dozen is pathological. */
const MAX_LIVE_TOOL_CALL_LOCATIONS = 32

/** Marker text appended to a clamped diff/text leaf. */
const FIELD_TRUNCATION_MARKER = '\n[termul: tool call content truncated]'

/** Marker substituted for a non-text/unknown content item over the field bound. */
const OMITTED_CONTENT_ITEM: ToolCallContent = {
  type: 'content',
  content: { type: 'text', text: '[termul: oversized tool call content item omitted]' }
}

function clampLiveFieldText(text: string): string {
  return text.length <= MAX_LIVE_TOOL_CALL_FIELD_CHARS
    ? text
    : text.slice(0, MAX_LIVE_TOOL_CALL_FIELD_CHARS) + FIELD_TRUNCATION_MARKER
}

/** Keep accumulated Codex shell output inside the same leaf bound as other text. */
function boundTerminalStream(stream: TerminalStreamFields): TerminalStreamFields {
  if (
    typeof stream.terminalOutput !== 'string' ||
    stream.terminalOutput.length <= MAX_LIVE_TOOL_CALL_FIELD_CHARS
  ) {
    return stream
  }
  return { ...stream, terminalOutput: clampLiveFieldText(stream.terminalOutput) }
}

/**
 * Bound a single streamed `ContentBlock` (F-2 sibling). Text blocks pass
 * through — message prose is legitimately long and merges into the trailing
 * stream. Non-text blocks (image/audio/resource) carry protocol payloads via
 * the index signature and render only as placeholders, so an oversized one
 * is pure retention: replace it with an explicit marker text block.
 */
function clampLiveContentBlock(block: ContentBlock): ContentBlock {
  if (block?.type === 'text') return block
  if (serializedLength(block) <= MAX_LIVE_TOOL_CALL_FIELD_CHARS) return block
  return { type: 'text', text: '[termul: oversized content block omitted]' }
}

/**
 * Bound a live tool call's structured `content` (F-2): diff `oldText`/
 * `newText` and text-block leaves clamp at {@link MAX_LIVE_TOOL_CALL_FIELD_CHARS}
 * so the card still renders a (marked) partial diff; any other oversized item —
 * non-text blocks like image base64, unknown agent shapes — is replaced
 * wholesale since a partially-clamped unknown shape is more misleading than an
 * explicit omission. An array still over {@link MAX_LIVE_TOOL_CALL_CONTENT_CHARS}
 * after leaf clamps drops the field entirely. Returns the same reference when
 * nothing needed bounding.
 */
function clampLiveToolCallContent(
  content: ToolCallContent[] | undefined
): ToolCallContent[] | undefined {
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map((item) => {
    if (item?.type === 'diff') {
      const oldText =
        typeof item.oldText === 'string' ? clampLiveFieldText(item.oldText) : item.oldText
      const newText =
        typeof item.newText === 'string' ? clampLiveFieldText(item.newText) : item.newText
      if (oldText === item.oldText && newText === item.newText) return item
      changed = true
      return { ...item, oldText, newText }
    }
    if (item?.type === 'content') {
      const block = (item as { content?: ContentBlock }).content
      if (
        block?.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.length > MAX_LIVE_TOOL_CALL_FIELD_CHARS
      ) {
        changed = true
        return { ...item, content: { ...block, text: clampLiveFieldText(block.text) } }
      }
    }
    // 'terminal' items are tiny; anything else oversized — non-text content
    // blocks like image base64, or unknown item shapes — is replaced
    // wholesale since a partially clamped unknown shape is more misleading
    // than an explicit omission. The bound is 2× the leaf clamp so a
    // legitimate max-size text leaf + JSON envelope is never mistaken for
    // an oversized item.
    if (serializedLength(item) > MAX_LIVE_TOOL_CALL_FIELD_CHARS * 2) {
      changed = true
      return OMITTED_CONTENT_ITEM
    }
    return item
  })
  const candidate = changed ? next : content
  return serializedLength(candidate) > MAX_LIVE_TOOL_CALL_CONTENT_CHARS ? undefined : candidate
}

/** The agent-controlled fields bounded by {@link clampLiveToolCallFields}. */
type LiveToolCallShape = {
  toolCallId: string
  title?: string
  kind?: ToolCall['kind']
  status?: ToolCall['status']
  content?: ToolCallContent[]
  locations?: ToolCall['locations']
  rawInput?: unknown
  rawOutput?: unknown
  [k: string]: unknown
}

/**
 * Rewrite one field on a clamped copy: a dropped (`undefined`) value DELETES
 * the key. Spread merges (`{ ...stored, ...update }`) copy an explicit
 * `undefined` over the stored field — a key that is absent instead preserves
 * it, so an over-budget incoming `content`/`rawInput`/`rawOutput` cannot
 * blank a card whose previously stored value was in bounds.
 */
function rewriteField<T extends LiveToolCallShape>(call: T, key: string, value: unknown): T {
  const next: Record<string, unknown> = { ...call }
  if (value === undefined) delete next[key]
  else next[key] = value
  return next as T
}

/**
 * Clamp the unbounded agent-controlled fields on a live tool call or update
 * (F-2): `title`, `kind`, `status`, structured `content`, `rawInput`,
 * `rawOutput`, and `locations`. A call still over
 * {@link MAX_LIVE_TOOL_CALL_TOTAL_CHARS} after field clamps — index-signature
 * extras or other unaccounted payloads — degrades to the structural subset
 * (id/kind/status/title/stamps + already-bounded render fields), the same
 * contract the durable mirror applies to over-budget calls. When even the
 * structural subset exceeds the bound — the `toolCallId` itself is the
 * payload and cannot be truncated without breaking upsert/update
 * correlation — the call is omitted entirely (`null`), matching
 * the Rust durable projection. Returns the same object when nothing
 * needed bounding; clamps log once per toolCallId, without the content.
 */
export function clampLiveToolCallFields<T extends LiveToolCallShape>(
  sessionId: SessionId,
  call: T
): T | null {
  // `toolCallId` is the record's identity: truncating it would orphan every
  // later update/upsert, and retaining it unbounded defeats the live bound.
  // The durable mirror omits a call whose structural subset alone exceeds
  // the budget — the live path drops the same way.
  if (
    typeof call.toolCallId !== 'string' ||
    call.toolCallId.length > MAX_LIVE_TOOL_CALL_FIELD_CHARS
  ) {
    logToolCallClampOnce(sessionId, String(call.toolCallId), 'Dropped over-size tool call')
    return null
  }
  const title =
    typeof call.title === 'string' && call.title.length > MAX_LIVE_TOOL_CALL_TITLE_CHARS
      ? `${call.title.slice(0, MAX_LIVE_TOOL_CALL_TITLE_CHARS)}…`
      : call.title
  // `kind`/`status` are enum hints — bound them like agent titles so neither
  // the stored call nor the structural subset carries a giant string.
  const kind: ToolCall['kind'] =
    typeof call.kind === 'string' && call.kind.length > MAX_LIVE_TOOL_CALL_TITLE_CHARS
      ? `${call.kind.slice(0, MAX_LIVE_TOOL_CALL_TITLE_CHARS)}…`
      : call.kind
  const status: ToolCall['status'] =
    typeof call.status === 'string' && call.status.length > MAX_LIVE_TOOL_CALL_TITLE_CHARS
      ? `${call.status.slice(0, MAX_LIVE_TOOL_CALL_TITLE_CHARS)}…`
      : call.status
  const content = clampLiveToolCallContent(call.content)
  const rawInput = projectUnderBound(call.rawInput, MAX_LIVE_TOOL_CALL_FIELD_CHARS)
  const rawOutput = clampLiveRawOutput(sessionId, call.toolCallId, call.rawOutput)
  const locations =
    Array.isArray(call.locations) && call.locations.length > MAX_LIVE_TOOL_CALL_LOCATIONS
      ? call.locations.slice(0, MAX_LIVE_TOOL_CALL_LOCATIONS)
      : call.locations
  // Only rewrite fields that actually changed: an update that never carried
  // `content`/`rawInput`/… must not merge explicit `undefined` over the
  // stored call's fields — and neither may a field that WAS carried but had
  // to be dropped as oversized (rewriteField deletes the key instead).
  let next = call
  if (title !== call.title) next = { ...next, title }
  if (kind !== call.kind) next = { ...next, kind }
  if (status !== call.status) next = { ...next, status }
  if (content !== call.content) next = rewriteField(next, 'content', content)
  if (rawInput !== call.rawInput) next = rewriteField(next, 'rawInput', rawInput)
  if (rawOutput !== call.rawOutput) next = rewriteField(next, 'rawOutput', rawOutput)
  if (locations !== call.locations) next = { ...next, locations }
  if (serializedLength(next) <= MAX_LIVE_TOOL_CALL_TOTAL_CHARS) {
    if (next !== call) {
      logToolCallClampOnce(sessionId, call.toolCallId, 'Clamped oversized tool call fields')
    }
    return next
  }
  logToolCallClampOnce(sessionId, call.toolCallId, 'Degraded oversized tool call')
  const reduced: Record<string, unknown> = { toolCallId: call.toolCallId }
  if (typeof next.title === 'string') reduced.title = next.title
  // kind/status are already hint-clamped; gate them anyway so a non-string
  // agent value cannot carry an unbounded payload into the subset.
  for (const key of ['kind', 'status'] as const) {
    if (next[key] !== undefined && serializedLength(next[key]) <= MAX_LIVE_TOOL_CALL_FIELD_CHARS) {
      reduced[key] = next[key]
    }
  }
  // Render fields ride along only while individually bounded — a location
  // path or object output could itself be the unaccounted payload.
  if (
    next.locations !== undefined &&
    serializedLength(next.locations) <= MAX_LIVE_TOOL_CALL_FIELD_CHARS
  ) {
    reduced.locations = next.locations
  }
  if (next.rawOutput !== undefined) reduced.rawOutput = next.rawOutput
  // The host bounds the record's prompt (8000 chars) and other strings.
  if (next.subagent !== undefined && serializedLength(next.subagent) <= MAX_SUBAGENT_RECORD_CHARS) {
    reduced.subagent = next.subagent
  }
  if (
    next.subagentControl !== undefined &&
    serializedLength(next.subagentControl) <= MAX_SUBAGENT_RECORD_CHARS
  ) {
    reduced.subagentControl = next.subagentControl
  }
  if (typeof next.parentToolCallId === 'string' && next.parentToolCallId.length <= 512) {
    reduced.parentToolCallId = next.parentToolCallId
  }
  if (
    Array.isArray(next.subagentMessages) &&
    serializedLength(next.subagentMessages) <= MAX_LIVE_TOOL_CALL_FIELD_CHARS
  ) {
    reduced.subagentMessages = next.subagentMessages
  }
  if (
    typeof next.terminalOutput === 'string' &&
    next.terminalOutput.length <= MAX_LIVE_TOOL_CALL_FIELD_CHARS
  ) {
    reduced.terminalOutput = next.terminalOutput
  }
  if (typeof next.terminalExitCode === 'number' && Number.isFinite(next.terminalExitCode)) {
    reduced.terminalExitCode = next.terminalExitCode
  }
  for (const key of ['timestamp', 'seq'] as const) {
    if (typeof next[key] === 'number') reduced[key] = next[key]
  }
  // Re-measure like the durable mirror: every field above is individually
  // bounded, so this only trips if a future field slips through — the bound
  // must provably hold rather than be assumed.
  return serializedLength(reduced) <= MAX_LIVE_TOOL_CALL_TOTAL_CHARS ? (reduced as T) : null
}

/** The seq a bubble's durable twin carries in the host log. */
function hostSeqOf(message: ChatMessage): number | undefined {
  return message.hostSeq ?? message.seq
}

/**
 * True when `payload` already holds the window's oldest bubble, so paging from
 * it lands right before that bubble. A cached copy left by a durability probe
 * stops at the host seq it was read at, and live events never extend it. A head
 * without a host seq (this client's optimistic `turn:*` prompt, whose echo is
 * deduped) is never proven covered: its `seq` is a renderer counter.
 */
function payloadReachesHead(payload: SessionPayload, head: ChatMessage): boolean {
  if (head.id.startsWith(SWITCH_SPLICE_ID_PREFIX)) return true
  if (payload.messages.some((m) => m.id === head.id)) return true
  const lastSeq = payload.metadata.lastSeq
  return head.hostSeq !== undefined && lastSeq !== undefined && head.hostSeq <= lastSeq
}

/**
 * Durability-probe bookkeeping. A cold-cache over-budget session fires one
 * async `loadSessionPayload` roundtrip; `inFlightDurabilityProbes` dedupes it
 * and `untrimmableSessions` remembers sessions with no durable history (probe
 * resolved `null`) so they never lose messages. Both are cleared per session
 * on drop.
 */
const inFlightDurabilityProbes = new Set<SessionId>()

/**
 * Bytes of active scroll-back pages the reader just pulled in, by session.
 * Budget enforcement does not immediately evict the page that was just
 * restored under the reader (which would make every scroll-up a load→trim
 * loop); `clearSessionBackfill` releases the allowance when they return to the
 * live edge, and enforcement then applies again.
 */
const backfillProtectedBytes = new Map<SessionId, number>()

/** Per-session LRU clock for budget eviction. Higher = more recently active. */
const transcriptRecency = new Map<SessionId, number>()
let transcriptRecencyCounter = 0

export function touchTranscriptSession(sessionId: SessionId): void {
  transcriptRecencyCounter += 1
  transcriptRecency.set(sessionId, transcriptRecencyCounter)
}

function sessionRecency(state: AcpState, sessionId: SessionId): number {
  const touched = transcriptRecency.get(sessionId)
  if (touched !== undefined) return touched
  const session = state.sessions[sessionId]
  return session?.createdAt ?? 0
}

/** Sessions the reader currently has on screen (hot panes / active tab). */
function isSessionViewedForBudget(state: AcpState, sessionId: SessionId): boolean {
  const viewing = useChatActivityStore.getState().viewing
  if (viewing.length > 0) return viewing.includes(sessionId)
  return state.activeSessionId === sessionId
}

const untrimmableSessions = new Set<SessionId>()

interface ProbeVersionKey {
  messages?: ChatMessage[]
  toolCalls?: ToolCall[]
  agentSwitches?: AcpState['agentSwitches'][SessionId]
  plans?: AcpState['plans'][SessionId]
  commands?: AcpState['commands'][SessionId]
}

/**
 * Sessions whose current content version produced a payload probe (or a trim
 * pass) with no reclaim progress. Re-probing the same unchanged content would
 * only re-read the full host payload and can oscillate forever between two
 * over-budget active turns, so the exact content version is remembered until
 * the session's transcript maps change or the session is dropped.
 */
const probeExhaustedVersions = new Map<SessionId, ProbeVersionKey>()

function sameProbeVersion(a: ProbeVersionKey, b: ProbeVersionKey): boolean {
  return (
    a.messages === b.messages &&
    a.toolCalls === b.toolCalls &&
    a.agentSwitches === b.agentSwitches &&
    a.plans === b.plans &&
    a.commands === b.commands
  )
}

function probeVersionKey(state: AcpState, sessionId: SessionId): ProbeVersionKey {
  return {
    messages: state.messages[sessionId],
    toolCalls: state.toolCalls[sessionId],
    agentSwitches: state.agentSwitches[sessionId],
    plans: state.plans[sessionId],
    commands: state.commands[sessionId]
  }
}

function isProbeExhausted(state: AcpState, sessionId: SessionId): boolean {
  const recorded = probeExhaustedVersions.get(sessionId)
  return recorded !== undefined && sameProbeVersion(recorded, probeVersionKey(state, sessionId))
}

function markProbeExhausted(state: AcpState, sessionId: SessionId): void {
  probeExhaustedVersions.set(sessionId, probeVersionKey(state, sessionId))
}

interface SessionSizeCacheEntry {
  messages?: ChatMessage[]
  toolCalls?: ToolCall[]
  agentSwitches?: AcpState['agentSwitches'][SessionId]
  plans?: AcpState['plans'][SessionId]
  commands?: AcpState['commands'][SessionId]
  bytes: number
}

const sessionSizeCache = new Map<SessionId, SessionSizeCacheEntry>()

function measuredSessionBytes(state: AcpState, sessionId: SessionId): number {
  const messages = state.messages[sessionId]
  const toolCalls = state.toolCalls[sessionId]
  const agentSwitches = state.agentSwitches[sessionId]
  const plans = state.plans[sessionId]
  const commands = state.commands[sessionId]
  const cached = sessionSizeCache.get(sessionId)
  if (
    cached &&
    cached.messages === messages &&
    cached.toolCalls === toolCalls &&
    cached.agentSwitches === agentSwitches &&
    cached.plans === plans &&
    cached.commands === commands
  ) {
    return cached.bytes
  }
  const bytes = estimateTranscriptBytes({
    messages,
    toolCalls,
    agentSwitches,
    plans,
    commands
  })
  sessionSizeCache.set(sessionId, {
    messages,
    toolCalls,
    agentSwitches,
    plans,
    commands,
    bytes
  })
  return bytes
}

/**
 * Probe/seed a session's full host payload so segment trimming is lossless.
 * Returns true when the payload is cached (safe to trim oldest persisted
 * segments); returns false and fires a one-shot background probe otherwise.
 * Sessions with no durable history (`live_only` / degraded host → probe
 * resolves `null`) are marked untrimmable and keep every message.
 */
function ensurePayloadForTrim(
  sessionId: SessionId,
  state: AcpState = useAcpStore.getState()
): boolean {
  // No durable host persistence means there is nothing to probe or reload:
  // never trim or evict the only copy (P0-1).
  if (!isHostPersistenceAvailable()) return false
  if (untrimmableSessions.has(sessionId)) return false
  if (isProbeExhausted(state, sessionId)) return false
  const cached = getCachedSessionPayload(sessionId)
  if (cached) {
    // A cached payload only proves coverage for what the host actually
    // returned (and at the watermark it was read at).
    return hostCoverageForSession(sessionId) !== undefined
  }
  if (inFlightDurabilityProbes.has(sessionId)) return false
  inFlightDurabilityProbes.add(sessionId)
  const generation = sessionPayloadReadGeneration(sessionId)
  void loadSessionPayload(sessionId)
    .then((payload) => {
      // Close/delete wins the race: a probe resolving after the session was
      // dropped must not resurrect a pin or its cache/coverage. The read
      // generation is invalidated on close; also guard on the store.
      if (!isSessionPayloadReadCurrent(sessionId, generation)) return
      if (!(sessionId in useAcpStore.getState().messages)) return
      if (payload) {
        // Pin BEFORE inserting: an insert on a cache at its budget would
        // otherwise evict the new entry immediately (unpinned), forcing a
        // re-probe/host refetch churn on later flushes.
        markSessionPayloadPinned(sessionId)
        setCachedSessionPayload(sessionId, payload, { hostConfirmed: true })
        enforceTranscriptByteBudgetNow()
        return
      }
      untrimmableSessions.add(sessionId)
      void logFrontendError({
        level: 'warn',
        source: 'acp.store',
        message: `Transcript budget trim skipped for session ${sessionId}: no durable history`
      })
    })
    .catch((err: unknown) => {
      // Probe failure (IPC error): warn and allow a retry on the next
      // over-budget enforcement (the session is not marked untrimmable).
      void logFrontendError({
        level: 'warn',
        source: 'acp.store',
        message: `Durability probe failed for session ${sessionId}: ${String(err)}`
      })
    })
    .finally(() => {
      // Release the in-flight slot on EVERY settlement so a rejected probe
      // (or a seeded payload later evicted from the cache) can re-probe on
      // the next over-budget enforcement.
      inFlightDurabilityProbes.delete(sessionId)
    })
  return false
}

/** First message index that must stay in memory (never drop unpersisted tail). */
function protectedTailStartIndex(state: AcpState, sessionId: SessionId): number {
  const messages = state.messages[sessionId] ?? []
  if (messages.length === 0) return 0
  // Always retain the newest message so a viewed transcript never goes blank.
  let start = messages.length - 1
  // An in-flight streaming tail (the trailing run of streaming bubbles) is
  // never trimmed. Historical completed bubbles that happen to retain a stale
  // flag are not the active tail.
  let tail = messages.length - 1
  while (tail >= 0 && messages[tail].streaming === true) {
    start = tail
    tail -= 1
  }
  const session = state.sessions[sessionId]
  const busy =
    isAcpSessionProtected(state, sessionId) ||
    Boolean(session && (session.openTurnId || session.activeTurn || session.agentWorking))
  if (busy) {
    // Keep the whole in-flight turn from its prompt onward.
    const lastUser = lastUserIndex(messages)
    if (lastUser >= 0) start = Math.min(start, lastUser)
  }
  // An unanswered trailing user prompt may still be waiting to persist.
  if (messages[messages.length - 1]?.role === 'user') {
    const lastUser = lastUserIndex(messages)
    if (lastUser >= 0) start = Math.min(start, lastUser)
  }
  return Math.max(0, Math.min(start, messages.length - 1))
}

function droppableToolCall(call: ToolCall): boolean {
  if (call.restoredSummary === true) return false
  // Subagent dispatch rows are transcript structure; never drop them.
  if (call.subagent !== undefined) return false
  return call.status === 'completed' || call.status === 'failed'
}

/**
 * Local timeline seq of a message (the renderer counter live messages and
 * tool calls share; host seq for payload-restored records). Used to keep the
 * active turn's tool cards out of the trimmable prefix.
 */
function localSeqOf(message: ChatMessage): number | undefined {
  if (typeof message.seq === 'number' && Number.isFinite(message.seq)) return message.seq
  return typeof message.hostSeq === 'number' && Number.isFinite(message.hostSeq)
    ? message.hostSeq
    : undefined
}

/**
 * Tool calls at or after this seq belong to the active protected turn and
 * must never be trimmed. `Number.NEGATIVE_INFINITY` protects every call.
 */
function protectedTurnToolCutoff(state: AcpState, sessionId: SessionId): number {
  const session = state.sessions[sessionId]
  const busy =
    isAcpSessionProtected(state, sessionId) ||
    Boolean(session && (session.openTurnId || session.activeTurn || session.agentWorking))
  if (!busy) return Number.POSITIVE_INFINITY
  const messages = state.messages[sessionId] ?? []
  const lastUser = lastUserIndex(messages)
  if (lastUser < 0) return Number.NEGATIVE_INFINITY
  const seq = localSeqOf(messages[lastUser])
  return seq === undefined ? Number.NEGATIVE_INFINITY : seq
}

/**
 * The host-seq interval of older history that scroll-up can actually backfill
 * for the current window head. `loadOlderMessages` restores persisted tool
 * cards only when a non-empty older message page sits before the head and the
 * card's seq lies in that page's `[oldestRowSeq, headSeq)` span. A chat whose
 * head is the payload's first row has no older page: nothing can be recovered
 * independently.
 */
function hostBackfillIntervalForHead(
  payload: SessionPayload | undefined,
  head: ChatMessage | undefined
): { start: number; end: number } | null {
  if (!payload || !head) return null
  if (head.id.startsWith(SWITCH_SPLICE_ID_PREFIX)) return null
  const rows = renderableRows(payload)
  const index = anchorIndex(rows, head.id, hostSeqOf(head))
  if (index <= 0) return null
  const end = hostSeqOf(head) ?? hostSeqOf(rows[index])
  if (typeof end !== 'number' || !Number.isFinite(end)) return null
  let start: number | undefined
  for (const row of rows.slice(0, index)) {
    const seq = hostSeqOf(row)
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue
    start = start === undefined ? seq : Math.min(start, seq)
  }
  if (start === undefined || start >= end) return null
  return { start, end }
}

/**
 * Tool cards this budget pass may actually release: finished/failed calls
 * (not subagents/restored summaries), outside the active turn, carrying a
 * host seq, present in the cached host payload, AND with their host seq
 * strictly inside the older message page interval a scroll-up can restore.
 * Merely existing in the payload is not enough: when the window only holds
 * the payload's page head (e.g. one prompt + one completed Bot tool card, no
 * earlier page), dropping the card would lose it forever.
 */
function recoverableHostToolCallIds(
  payload: SessionPayload | undefined,
  head: ChatMessage | undefined
): ReadonlySet<string> {
  const ids = new Set<string>()
  if (!payload) return ids
  const interval = hostBackfillIntervalForHead(payload, head)
  if (!interval) return ids
  const { visible, hidden } = partitionTranscriptTurns(payload.messages)
  const persistedCalls = dropHiddenToolCalls(
    restoredToolCalls(payload).map(withSubagentIngest),
    visible,
    hidden
  )
  for (const call of persistedCalls) {
    if (typeof call.seq !== 'number' || !Number.isFinite(call.seq)) continue
    if (call.seq < interval.start || call.seq >= interval.end) continue
    if (typeof call.toolCallId === 'string' && call.toolCallId.length > 0) {
      ids.add(call.toolCallId)
    }
  }
  return ids
}

function canTrimToolCall(
  call: ToolCall,
  cutoffSeq: number,
  recoverableIds: ReadonlySet<string>
): boolean {
  if (!droppableToolCall(call)) return false
  if (typeof call.seq !== 'number' || !Number.isFinite(call.seq)) return false
  if (call.seq >= cutoffSeq) return false
  return recoverableIds.has(call.toolCallId)
}

function toolCallSavedBytes(call: ToolCall, summary: ToolCall | null): number {
  return estimateToolCallBytes(call) - (summary ? estimateRecordBytes(summary) : 0)
}

/**
 * Global chat-history byte budget enforcement (Item #270).
 *
 * Measures every session's retained transcript maps and, while the global
 * total exceeds {@link transcriptByteBudget}:
 * 1. Evicts whole persisted, non-viewed, non-protected background sessions
 *    first in LRU/cold order, using #269's `transcriptReleased` + cold
 *    snapshot contract so return/switch-back lazy-hydrates from the host.
 * 2. If still over, trims the oldest persisted prefix (messages + finished
 *    tool calls, preserving file-change summaries) from sessions whose full
 *    host payload is cached. Streaming output, optimistic/pending prompts,
 *    running tool calls/subagents, approvals/questions and protected turns
 *    are never dropped.
 *
 * Returns a store patch containing only the maps that changed, or `null` when
 * no eviction/trim was needed.
 */
export function enforceTranscriptMemoryBudget(
  state: AcpState,
  options: { budget?: number } = {}
): Partial<AcpState> | null {
  const budget = options.budget ?? transcriptByteBudget()
  let working = state
  const modified = new Set<keyof AcpState>()
  const assign = <K extends keyof AcpState>(key: K, value: AcpState[K]): void => {
    if (working[key] === value) return
    working = { ...working, [key]: value }
    modified.add(key)
  }

  const sizes = new Map<SessionId, number>()
  const ids = new Set<SessionId>()
  for (const record of [
    state.messages,
    state.toolCalls,
    state.agentSwitches,
    state.plans,
    state.commands
  ]) {
    for (const id of Object.keys(record)) ids.add(id)
  }
  for (const id of ids) {
    const bytes = measuredSessionBytes(state, id)
    if (bytes > 0) sizes.set(id, bytes)
  }

  const protectedBackfill = (): number => {
    let protectedBytes = 0
    for (const [id, allowance] of backfillProtectedBytes) {
      protectedBytes += Math.min(allowance, sizes.get(id) ?? 0)
    }
    return protectedBytes
  }
  const currentTotal = (): number => {
    let total = 0
    for (const bytes of sizes.values()) total += bytes
    return total
  }
  const countedTotal = (): number => Math.max(0, currentTotal() - protectedBackfill())

  if (countedTotal() <= budget) return null

  const evicted: SessionId[] = []
  const candidates = [...sizes.keys()].sort(
    (a, b) => sessionRecency(state, a) - sessionRecency(state, b) || a.localeCompare(b)
  )

  // Pass 1: whole-session eviction of cold, persisted, non-protected chats.
  for (const sessionId of candidates) {
    if (countedTotal() <= budget) break
    if (!sizes.has(sessionId)) continue
    if (isSessionViewedForBudget(working, sessionId)) continue
    if (!canReleaseSessionTranscript(working, sessionId)) continue
    const dropped = dropSessionTranscriptState(working, sessionId, { keepLiveSwitchLinks: true })
    for (const key of Object.keys(dropped) as (keyof SessionTranscriptState)[]) {
      assign(key, dropped[key] as never)
    }
    const session = working.sessions[sessionId]
    if (session) {
      const previous = working.coldSessionSnapshots?.[sessionId]
      const snapshot = {
        scrollTop: previous?.scrollTop ?? 0,
        atBottom: previous?.atBottom ?? true,
        capturedAt: Date.now()
      }
      const coldSessionSnapshots = {
        ...(working.coldSessionSnapshots ?? {}),
        [sessionId]: snapshot
      }
      const entries = Object.entries(coldSessionSnapshots)
      if (entries.length > MAX_COLD_SESSION_SNAPSHOTS) {
        entries.sort((a, b) => a[1].capturedAt - b[1].capturedAt)
        for (const [key] of entries.slice(0, entries.length - MAX_COLD_SESSION_SNAPSHOTS)) {
          delete coldSessionSnapshots[key]
        }
      }
      assign('coldSessionSnapshots', coldSessionSnapshots)
      assign('sessions', {
        ...working.sessions,
        [sessionId]: { ...session, transcriptReleased: true }
      })
    }
    sizes.delete(sessionId)
    sessionSizeCache.delete(sessionId)
    evicted.push(sessionId)
  }

  // Pass 2: segment trimming on remaining sessions with cached host payloads.
  const trimCandidates = [...sizes.keys()].sort((a, b) => {
    const viewedA = isSessionViewedForBudget(working, a) ? 1 : 0
    const viewedB = isSessionViewedForBudget(working, b) ? 1 : 0
    if (viewedA !== viewedB) return viewedA - viewedB
    return sessionRecency(state, a) - sessionRecency(state, b) || a.localeCompare(b)
  })
  const trimmed: SessionId[] = []
  for (const sessionId of trimCandidates) {
    if (countedTotal() <= budget) break
    if (!sizes.has(sessionId)) continue
    if (!isHostPersistenceAvailable()) break
    if (untrimmableSessions.has(sessionId)) continue
    if (isProbeExhausted(working, sessionId)) continue
    // A replay is actively replacing this transcript; never trim it mid-flight.
    if (working.sessions[sessionId]?.replaying) continue
    if ((backfillProtectedBytes.get(sessionId) ?? 0) > 0) continue

    const messages = working.messages[sessionId] ?? []
    const calls = working.toolCalls[sessionId] ?? []
    if (messages.length === 0 && calls.length === 0) continue

    // P0-2: before any host full-payload read, prove this session actually has
    // a reclaimable prefix (messages outside the protected tail, or old tool
    // cards outside the active turn). An active 33 MiB turn with nothing
    // trimmable never probes the host at all.
    const structuralMinKeep = protectedTailStartIndex(working, sessionId)
    const activeCutoff = protectedTurnToolCutoff(working, sessionId)
    const hasMessagePrefix = messages.length > 0 && structuralMinKeep > 0
    const hasToolCandidates = calls.some((call) => {
      if (!droppableToolCall(call)) return false
      if (typeof call.seq !== 'number' || !Number.isFinite(call.seq)) return false
      return call.seq < activeCutoff
    })
    if (!hasMessagePrefix && !hasToolCandidates) continue

    if (!ensurePayloadForTrim(sessionId, working)) continue
    const coverage = hostCoverageForSession(sessionId)
    if (!coverage) continue
    markSessionPayloadPinned(sessionId)

    const reductionNeeded = countedTotal() - budget
    // Prefix trimming may only drop messages the host has confirmed persisted;
    // the protected tail and any unconfirmed newer content stay in memory.
    const minKeep = Math.min(
      structuralMinKeep,
      hostConfirmedPrefixLength(working, sessionId, messages, coverage)
    )
    const cachedPayload = getCachedSessionPayload(sessionId)
    let keptStart = 0
    let saved = 0
    const droppedCalls = new Map<string, ToolCall | null>()
    const dropCall = (call: ToolCall): number => {
      if (droppedCalls.has(call.toolCallId)) return 0
      const summary = fileChangeSummary(call)
      droppedCalls.set(call.toolCallId, summary)
      return toolCallSavedBytes(call, summary)
    }
    const dropCallsBefore = (cutoffSeq: number, recoverableIds: ReadonlySet<string>): void => {
      for (const call of calls) {
        if (droppedCalls.has(call.toolCallId)) continue
        if (!canTrimToolCall(call, cutoffSeq, recoverableIds)) continue
        saved += dropCall(call)
      }
    }

    while (saved < reductionNeeded && keptStart < minKeep) {
      const current = messages[keptStart]
      if (!current || !isMessageHostConfirmed(working, sessionId, current, coverage)) break
      saved += estimateMessageBytes(current)
      keptStart += 1
      const next = messages[keptStart]
      const cutoff = next ? localSeqOf(next) : Number.POSITIVE_INFINITY
      if (cutoff !== undefined && cutoff !== Number.POSITIVE_INFINITY) {
        dropCallsBefore(cutoff, recoverableHostToolCallIds(cachedPayload, next))
      }
    }
    if (saved < reductionNeeded) {
      // Independent tool-card trimming is only lossless for cards a scroll-up
      // page can restore: seq strictly inside the older page interval before
      // the post-trim window head. Page-head-only chats have an empty interval.
      const finalHead = messages[keptStart]
      const recoverableIds = recoverableHostToolCallIds(cachedPayload, finalHead)
      for (const call of [...calls].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
        if (saved >= reductionNeeded) break
        if (droppedCalls.has(call.toolCallId)) continue
        if (!canTrimToolCall(call, activeCutoff, recoverableIds)) continue
        saved += dropCall(call)
      }
    }
    if (keptStart === 0 && droppedCalls.size === 0) {
      markProbeExhausted(working, sessionId)
      continue
    }

    if (keptStart > 0) {
      assign('messages', {
        ...working.messages,
        [sessionId]: messages.slice(keptStart)
      })
    }
    if (droppedCalls.size > 0) {
      const survivors: ToolCall[] = []
      for (const call of calls) {
        if (!droppedCalls.has(call.toolCallId)) {
          survivors.push(call)
          continue
        }
        const summary = droppedCalls.get(call.toolCallId)
        if (summary) survivors.push(summary)
      }
      assign('toolCalls', { ...working.toolCalls, [sessionId]: survivors })
    }
    const nextBytes = measuredSessionBytes(working, sessionId)
    sizes.set(sessionId, nextBytes)
    trimmed.push(sessionId)
  }

  if (modified.size === 0) return null
  void logFrontendError({
    level: 'info',
    source: 'acp.transcriptBudget',
    message: `Transcript byte budget enforced: evicted ${evicted.length} cold session(s), trimmed ${trimmed.length} session(s), retained ${currentTotal()} of ${budget} bytes`
  })
  const patch: Partial<AcpState> = {}
  for (const key of modified) {
    ;(patch as Record<string, unknown>)[key] = working[key]
  }
  return patch
}

/** Apply budget enforcement immediately against the live store. */
export function enforceTranscriptByteBudgetNow(): void {
  const state = useAcpStore.getState()
  const patch = enforceTranscriptMemoryBudget(state)
  if (patch) useAcpStore.setState(patch)
}

/** Mark a session's transcript maps as recently touched for LRU eviction. */
export function noteTranscriptStateChange(state: AcpState, prev: AcpState): void {
  if (state.messages !== prev.messages) {
    for (const [id, list] of Object.entries(state.messages)) {
      if (prev.messages[id] !== list) touchTranscriptSession(id)
    }
  }
  if (state.toolCalls !== prev.toolCalls) {
    for (const [id, list] of Object.entries(state.toolCalls)) {
      if (prev.toolCalls[id] !== list) touchTranscriptSession(id)
    }
  }
  if (state.activeSessionId !== prev.activeSessionId && state.activeSessionId) {
    touchTranscriptSession(state.activeSessionId)
  }
}

/**
 * Drop per-session module-level bookkeeping so a closed/deleted session never
 * leaks a backfill allowance, an in-flight load guard, a stale history
 * watermark, a durability-probe/untrimmable mark, a pending prompt command, or
 * a live-switch link (a recreated session must re-establish its own; a
 * resolving probe must not resurrect a pin). Runs on every close, including a
 * close that keeps the transcript maps for an open chat tab.
 */
export function dropSessionBookkeeping(
  sessionId: SessionId,
  opts: { keepLiveSwitchLinks?: boolean } = {}
): void {
  invalidateSessionPayloadReads(sessionId)
  backfillProtectedBytes.delete(sessionId)
  transcriptRecency.delete(sessionId)
  sessionSizeCache.delete(sessionId)
  // A pending (unconfirmed) prompt command — its reconcile timer, store flag and
  // wire-turn tracking — dies with the session: nothing may resend into it.
  clearPromptReconcile(sessionId)
  activeWirePromptTurns.delete(sessionId)
  echoedWirePromptTurns.delete(sessionId)
  loadingOlderSessions.delete(sessionId)
  forgetHistoryHead(sessionId)
  historySeqWatermarks.delete(sessionId)
  forgetWakeTurnAgents(sessionId)
  inFlightDurabilityProbes.delete(sessionId)
  untrimmableSessions.delete(sessionId)
  probeExhaustedVersions.delete(sessionId)
  forgetRegistryMcpServers(sessionId)
  forgetComposerSession(sessionId)
  // A close that keeps the transcript for an open tab keeps the links too: a
  // later history reopen re-splices the pre-switch conversation through them.
  if (opts.keepLiveSwitchLinks) return
  // Live-switch source links die with either endpoint: the target's entry
  // outright, and any entry pointing at the dropped session as source.
  liveSwitchSources.delete(sessionId)
  for (const [target, link] of liveSwitchSources) {
    if (link.sourceId === sessionId) liveSwitchSources.delete(target)
  }
}

/** Test-only: reset budget bookkeeping/overrides between tests. */
export function _resetTranscriptBudgetForTesting(): void {
  transcriptRecency.clear()
  transcriptRecencyCounter = 0
  backfillProtectedBytes.clear()
  sessionSizeCache.clear()
  untrimmableSessions.clear()
  inFlightDurabilityProbes.clear()
  probeExhaustedVersions.clear()
}

export type SessionTranscriptState = Pick<
  AcpState,
  | 'messages'
  | 'toolCalls'
  | 'agentSwitches'
  | 'commands'
  | 'commandsSeq'
  | 'sessionUsage'
  | 'turnTelemetry'
  | 'plans'
>

/**
 * Free per-session transcript maps held in the WebView heap, plus the
 * session's bookkeeping (`dropSessionBookkeeping`), clamp-log dedup entries
 * and payload pin. Disk history is untouched — reopen lazy-loads via
 * `openHistorySession`. Call only after any needed `persistSession` so the
 * last mirror is flushed. Idempotent.
 */
export function dropSessionTranscriptState(
  state: SessionTranscriptState,
  sessionId: SessionId,
  opts: { keepLiveSwitchLinks?: boolean } = {}
): SessionTranscriptState {
  dropSessionBookkeeping(sessionId, opts)
  forgetTurnTelemetry(sessionId)
  forgetHostReports(sessionId)
  for (const call of state.toolCalls[sessionId] ?? []) {
    clampedToolCallIds.delete(clampLogKey(call.toolCallId))
  }
  releaseSessionPayloadCache(sessionId)
  return {
    messages: dropRecordKey(state.messages, sessionId),
    toolCalls: dropRecordKey(state.toolCalls, sessionId),
    agentSwitches: dropRecordKey(state.agentSwitches, sessionId),
    commands: dropRecordKey(state.commands, sessionId),
    commandsSeq: dropRecordKey(state.commandsSeq, sessionId),
    sessionUsage: dropRecordKey(state.sessionUsage, sessionId),
    turnTelemetry: dropRecordKey(state.turnTelemetry ?? {}, sessionId),
    plans: dropRecordKey(state.plans, sessionId)
  }
}

// --- Streaming coalescing (rAF-batched set()) -------------------------------
//
// Buffer streaming chunk/tool-call updates so ≤1 Zustand `set()` fires per
// animation frame. Flushed synchronously on turn-complete / agent-error /
// transport disconnect so the final transcript is consistent before status
// flips. Replay mode (`session.replaying`) keeps its immediate `set()` (the
// replay replaces the transcript, not a per-token storm).

interface CoalescedUpdate {
  sessionId: SessionId
  apply: (s: AcpState) => Partial<AcpState>
}

let coalescedBuffer: CoalescedUpdate[] = []

/**
 * Hard caps on the ingestion buffer. A malformed/unknown session or a stuck
 * producer must never be able to grow the pending queue without bound; hitting
 * either cap flushes synchronously, preserving order while bounding memory.
 */
export const MAX_PENDING_CHUNK_BATCHES = 64
export const MAX_COALESCED_UPDATES = 512

interface PendingChunkBatch {
  sessionId: SessionId
  /** Session/agent/role/message identity: only identical consecutive runs merge. */
  key: string
  event: MessageChunkEvent
  eventSeq: number | undefined
  wakeAgent: boolean
}

/**
 * Consecutive main-agent text chunks merged before they enter the coalesced
 * update queue. A burst of 50 raw chunks targeting the same bubble becomes one
 * pending batch and one store apply closure; a boundary event materializes and
 * flushes it synchronously before the boundary is applied.
 */
let pendingChunkBatches: PendingChunkBatch[] = []

function pendingChunkKey(e: MessageChunkEvent): string {
  return `${e.sessionId}\u0000${e.agentId}\u0000${e.role}\u0000${e.messageId ?? ''}`
}

function hasPendingChunkBatch(tier: FlushTier): boolean {
  return pendingChunkBatches.some((batch) => tierMatches(tier, batch.sessionId))
}

/**
 * Tiered flush clock (see `transcript-flush-clock.ts`): the watched session
 * flushes on rAF at most every ~30 ms, background sessions on a 500–1000 ms
 * timer, and the 250 ms backstop protects suspended rAF plus the
 * minimized/hidden bounded-receive path (shared `use-visibility-state`
 * lifecycle). Window restore flushes every buffered session synchronously.
 */
const coalesceClock = createFlushClock({
  isWatched: (sessionId) => isWatchedSession(sessionId),
  flush: (tier) => flushCoalescedTier(tier),
  hasPending: (tier) =>
    hasPendingChunkBatch(tier) ||
    coalescedBuffer.some((update) => tierMatches(tier, update.sessionId)),
  isWindowVisible: () => getWindowLifecycleSnapshot().terminalVisible
})

/**
 * The chats on screen: every chat a visible pane (or the quick-chat view)
 * shows, as `useShellUnreadTracker` publishes it on each tab switch. The shared
 * window lifecycle gates watching: a minimized/hidden window watches nothing.
 * Before the shell has published anything (tests, the first frame) the store's
 * `activeSessionId` stands in. `activeSessionId` alone is not enough: it is set
 * once when a chat is created and never follows a tab switch, so the chat the
 * reader is looking at would stream on the background clock.
 */
export function isWatchedSession(sessionId: SessionId): boolean {
  if (!getWindowLifecycleSnapshot().terminalVisible) return false
  const viewing = useChatActivityStore.getState().viewing
  if (viewing.length > 0) return viewing.includes(sessionId)
  return useAcpStore.getState().activeSessionId === sessionId
}

function tierMatches(tier: FlushTier, sessionId: SessionId): boolean {
  if (tier === 'all') return true
  const watched = isWatchedSession(sessionId)
  return tier === 'watched' ? watched : !watched
}

// The shared window lifecycle is the sole window-state source for streaming
// scheduling. Subscribe lazily while updates are pending (so plain store tests
// do not install bare listeners at import time) and drop it once drained.
let stopWindowLifecycleWatch: (() => void) | null = null
let watchedWindowVisible = true

function handleWindowLifecycleChange(): void {
  const visible = getWindowLifecycleSnapshot().terminalVisible
  if (visible === watchedWindowVisible) return
  const becameVisible = visible
  watchedWindowVisible = visible
  if (becameVisible) {
    // Returning user: land every buffered session now, in arrival order, so
    // the panels waking up read one complete snapshot with no duplicates.
    if (coalescedBuffer.length > 0 || pendingChunkBatches.length > 0) {
      flushCoalescedSync()
      return
    }
  }
  coalesceClock.refresh()
}

function ensureWindowLifecycleWatch(): void {
  if (stopWindowLifecycleWatch) return
  stopWindowLifecycleWatch = subscribeWindowLifecycle(handleWindowLifecycleChange)
  // startMonitor() (inside the first subscribe) refreshes the snapshot
  // synchronously from the current DOM state; read it AFTER subscribing.
  watchedWindowVisible = getWindowLifecycleSnapshot().terminalVisible
}

function releaseWindowLifecycleWatchIfIdle(): void {
  if (!stopWindowLifecycleWatch) return
  if (coalescedBuffer.length > 0 || pendingChunkBatches.length > 0) return
  stopWindowLifecycleWatch()
  stopWindowLifecycleWatch = null
}

// A chat switched to may hold updates armed on the background timer: re-arm
// them on the frame clock so the newly shown chat catches up on the next frame.
// A chat switched away from re-tiers the other way (watched rAF -> background).
useChatActivityStore.subscribe((state, prev) => {
  if (state.viewing === prev.viewing) return
  for (const sessionId of state.viewing) touchTranscriptSession(sessionId)
  enforceTranscriptByteBudgetNow()
  if (coalescedBuffer.length === 0 && pendingChunkBatches.length === 0) return
  const noted = new Set<SessionId>()
  for (const { sessionId } of coalescedBuffer) {
    if (noted.has(sessionId) || !state.viewing.includes(sessionId)) continue
    noted.add(sessionId)
    coalesceClock.note(sessionId)
  }
  for (const { sessionId } of pendingChunkBatches) {
    if (noted.has(sessionId) || !state.viewing.includes(sessionId)) continue
    noted.add(sessionId)
    coalesceClock.note(sessionId)
  }
  coalesceClock.refresh()
})

/** Each session's in-flight `loadOlderMessages` (one load at a time; a second call shares it). */
const loadingOlderSessions = new Map<SessionId, Promise<LoadOlderResult>>()

/** Test-only: clear the scroll-back byte allowances between tests. */
export function _resetBackfillForTesting(): void {
  backfillProtectedBytes.clear()
}

/**
 * Move pending text-chunk batches of `tier` into the coalesced update queue,
 * one apply per merged batch, in arrival order. The caller flushes immediately
 * afterwards (clock tick or boundary flush), so each merged run commits once.
 */
function materializePendingChunkBatchesWhere(matches: (sessionId: SessionId) => boolean): void {
  if (pendingChunkBatches.length === 0) return
  const remaining: PendingChunkBatch[] = []
  for (const batch of pendingChunkBatches) {
    if (!matches(batch.sessionId)) {
      remaining.push(batch)
      continue
    }
    coalescedBuffer.push({
      sessionId: batch.sessionId,
      apply: buildChunkApply(batch.event, batch.eventSeq, batch.wakeAgent, true)
    })
  }
  pendingChunkBatches = remaining
}

function materializePendingChunkBatches(tier: FlushTier): void {
  materializePendingChunkBatchesWhere((sessionId) => tierMatches(tier, sessionId))
}

/**
 * Buffer one main-agent text chunk, merging it into the previous pending batch
 * when its session/agent/role/message identity matches. The batch is bounded
 * and scheduled on the same tiered flush clock as the rest of streaming.
 */
function bufferTextChunk(
  e: MessageChunkEvent,
  eventSeq: number | undefined,
  wakeAgent: boolean
): void {
  if (e.content.type !== 'text') return
  const key = pendingChunkKey(e)
  const last = pendingChunkBatches[pendingChunkBatches.length - 1]
  if (last && last.key === key) {
    ensureWindowLifecycleWatch()
    const previousText = last.event.content.text ?? ''
    const nextText = e.content.text ?? ''
    last.event = {
      ...last.event,
      content: { ...last.event.content, text: previousText + nextText }
    }
    // Re-note the session: a tab switch between chunks must re-tier the batch
    // from the background timer onto the watched frame clock.
    coalesceClock.note(e.sessionId)
    return
  }
  if (pendingChunkBatches.length >= MAX_PENDING_CHUNK_BATCHES) flushCoalescedSync()
  pendingChunkBatches.push({
    sessionId: e.sessionId,
    key,
    event: { ...e, content: { ...e.content } },
    eventSeq,
    wakeAgent
  })
  ensureWindowLifecycleWatch()
  coalesceClock.note(e.sessionId)
}

/**
 * Drain the coalesced buffer and apply a single merged `set()`. Each buffered
 * update is applied against a working copy so the second event sees the first
 * event's result; buffered text deltas are sealed into their blocks BEFORE
 * the `set()` returns its patch. Global byte-budget eviction/trim runs once on
 * the committed state (store-level guard), keeping one commit per flush.
 */
function applyCoalescedUpdates(updates: CoalescedUpdate[]): void {
  if (updates.length === 0) return
  useAcpStore.setState((s) => {
    // One shallow copy for the whole batch, patched in place: spreading the
    // full store state per buffered update made a 50-update flush copy every
    // store key 100 times. Each `apply` still sees the previous one's result.
    const working: AcpState = updates.length === 1 ? s : { ...s }
    const merged: Partial<AcpState> = {}
    for (const { apply } of updates) {
      const patch = apply(working)
      if (updates.length > 1) Object.assign(working, patch)
      Object.assign(merged, patch)
    }
    // Seal the buffered text deltas into their block copies BEFORE building
    // the returned patch so the committed state holds the full text.
    sealPendingTextDeltas()
    return merged
  })
}

function settleCoalesceScheduling(): void {
  if (coalescedBuffer.length > 0 || pendingChunkBatches.length > 0) return
  coalesceClock.cancel()
  releaseWindowLifecycleWatchIfIdle()
}

function flushCoalescedTier(tier: FlushTier): void {
  materializePendingChunkBatches(tier)
  const updates: CoalescedUpdate[] = []
  const remaining: CoalescedUpdate[] = []
  for (const update of coalescedBuffer) {
    if (tierMatches(tier, update.sessionId)) updates.push(update)
    else remaining.push(update)
  }
  coalescedBuffer = remaining
  applyCoalescedUpdates(updates)
  settleCoalesceScheduling()
}

/**
 * Land one session's buffered text + queued tool updates synchronously, in
 * arrival order, WITHOUT touching other (background) sessions. Ordinary tool
 * events use this ordering boundary instead of a global flush.
 */
function flushCoalescedSessionSync(sessionId: SessionId): void {
  materializePendingChunkBatchesWhere((candidate) => candidate === sessionId)
  const updates: CoalescedUpdate[] = []
  const remaining: CoalescedUpdate[] = []
  for (const update of coalescedBuffer) {
    if (update.sessionId === sessionId) updates.push(update)
    else remaining.push(update)
  }
  coalescedBuffer = remaining
  applyCoalescedUpdates(updates)
  coalesceClock.refresh()
  settleCoalesceScheduling()
}

/**
 * Cancel any pending schedule and flush every session synchronously
 * (turn-complete / disconnect / approval / question / error / window restore).
 */
export function flushCoalescedSync(): void {
  coalesceClock.cancel()
  flushCoalescedTier('all')
  // Defensive: a seal cannot survive a flush (sealPendingTextDeltas ran inside
  // the setState updater), but never leave buffered deltas dangling if an
  // updater threw before reaching the seal.
  textDeltaParts.clear()
  settleCoalesceScheduling()
}

/** Test-only: drain the coalesced buffer synchronously. */
export function _flushCoalescedForTesting(): void {
  flushCoalescedSync()
}

/** Test-only: reset coalescing state (clear buffer + cancel pending schedule). */
export function _resetCoalesceForTesting(): void {
  coalesceClock.resetForTesting()
  coalescedBuffer = []
  pendingChunkBatches = []
  textDeltaParts.clear()
  releaseWindowLifecycleWatchIfIdle()
}

/** Test-only: check whether a coalesce flush is pending. */
export function _isCoalescePendingForTesting(): boolean {
  return coalesceClock.isArmed() || coalescedBuffer.length > 0 || pendingChunkBatches.length > 0
}

/** Test-only: current ingestion queue sizes (bounded-buffer proof). */
export function _pendingEventQueueSizesForTesting(): {
  chunkBatches: number
  coalescedUpdates: number
} {
  return { chunkBatches: pendingChunkBatches.length, coalescedUpdates: coalescedBuffer.length }
}

/** Test-only: clear the loading-older guard set. */
export function _resetLoadingOlderForTesting(): void {
  loadingOlderSessions.clear()
}

/** Test-only: current size of the clamp-log dedup set (bounded-cache proof). */
export function _clampedToolCallIdsSizeForTesting(): number {
  return clampedToolCallIds.size
}

/** Queue a streaming update for rAF-batched `set()`. */
function coalesceSet(sessionId: SessionId, apply: (s: AcpState) => Partial<AcpState>): void {
  // Bound the pending event queue: flush synchronously before crossing the cap
  // rather than letting an unusual producer grow the WebView heap unbounded.
  if (coalescedBuffer.length >= MAX_COALESCED_UPDATES) flushCoalescedSync()
  coalescedBuffer.push({ sessionId, apply })
  ensureWindowLifecycleWatch()
  coalesceClock.note(sessionId)
}

/** Store the latest turn telemetry snapshot, piggybacking the coalesce clock. */
function publishTurnTelemetry(
  sessionId: SessionId,
  snapshot: TurnTelemetrySnapshot | null,
  useCoalesce: boolean,
  set: (apply: (s: AcpState) => Partial<AcpState>) => void
): void {
  if (!snapshot) return
  const apply = (s: AcpState): Partial<AcpState> => ({
    turnTelemetry: { ...(s.turnTelemetry ?? {}), [sessionId]: snapshot }
  })
  if (useCoalesce) coalesceSet(sessionId, apply)
  else set(apply)
}

// Window visibility/focus/minimize transitions arrive through the shared
// `use-visibility-state` subscription above — never a second DOM/Tauri listener.

type TranscriptSliceState = Pick<
  AcpState,
  | 'messages'
  | 'toolCalls'
  | 'plans'
  | 'commands'
  | 'commandsSeq'
  | 'turnTelemetry'
  | 'loadOlderMessages'
  | 'clearSessionBackfill'
  | '_onUserPrompt'
  | '_onMessageChunk'
  | '_onToolCall'
  | '_onToolCallUpdate'
  | '_onPlanUpdate'
  | '_onCommandsUpdate'
  | '_onModeUpdate'
  | '_onPermissionState'
  | '_onModelsUpdate'
  | '_onConfigOptionsUpdate'
  | '_onSessionInfoUpdate'
  | '_onUsageUpdate'
>

/** Fold a plan tool into `plans` and log a replacement or a clear. */
function planPatch(
  plans: AcpState['plans'],
  sessionId: SessionId,
  tool: ToolCall
): Partial<AcpState> {
  const change = plansAfterToolCall(plans, sessionId, tool)
  if (!change) return {}
  if (change.kind === 'new' || change.kind === 'clear') {
    const count = change.plans[sessionId]?.length ?? 0
    void logFrontendError({
      level: 'info',
      source: 'planSession',
      message:
        change.kind === 'clear'
          ? `Cleared the plan for session ${sessionId} from a plan tool`
          : `Replaced the plan for session ${sessionId} from a plan tool (${count} entries)`
    })
  }
  return { plans: change.plans }
}

function buildChunkApply(
  e: MessageChunkEvent,
  eventSeq: number | undefined,
  wakeAgent: boolean,
  useCoalesce: boolean
): (s: AcpState) => Partial<AcpState> {
  return (s: AcpState): Partial<AcpState> => {
    const sess = s.sessions[e.sessionId]
    // Drop chunks for unknown/closed sessions (no orphan state) —
    // unless a session/load replay is in flight: the session stays 'closed'
    // until the load IPC resolves, but its replayed chunks must land.
    // Re-check ownership here: a coalesced chunk queued before an agent
    // switch/reopen must not land in the replaced agent's transcript.
    if (
      !sess ||
      (sess.agentId !== e.agentId && !wakeAgent) ||
      (sess.status === 'closed' && !sess.replaying && !wakeAgent)
    )
      return {}
    const role = e.role as MessageRole
    // F-2 sibling: bound non-text block payloads (image/resource base64) at
    // ingest — the host forwards blocks verbatim and unbounded.
    const content = clampLiveContentBlock(e.content)
    // Replayed user-role chunks (the agent re-streaming the accepted prompt
    // on session/load) carry WIRE text kept RAW while streaming — the
    // framing may split across several chunks, so a partial prefix must not
    // be parsed. `finalizeStreaming` normalizes the completed user bubble
    // once the stream ends. Agent/thought prose is never touched.
    // Server-history mode: the fetched payload is the authoritative
    // pre-reconnect transcript (CAP-3 replay contract) and replayed content
    // is seq-deduped at the handler top, so a chunk that survives is
    // genuinely new — the replay window must never replace the transcript
    // (desktop keeps the replace: the agent's re-stream is its only history
    // source) nor merge into a restored (never-streaming) bubble, so
    // replayed content can never splice into it.
    const serverReplayWindow = isServerHistoryMode() && Boolean(sess.replaying)
    // In server-history mode restored bubbles are never streaming, so a
    // replay-window chunk must not splice into an idle history reply. A
    // live continuation of an OPEN turn restored mid-stream (attachLiveTurn
    // sets openTurnId + replaying:'streaming') has already passed the
    // handler-top seq dedupe and belongs to that turn's trailing bubble, so
    // it merges like the desktop path instead of splitting into a second
    // bubble (#98 CH-4).
    const liveServerReplayContinuation = serverReplayWindow && Boolean(sess.openTurnId)
    // First replayed chunk: the agent is re-streaming the full conversation,
    // which supersedes the locally persisted mirror. Replace the transcript
    // (avoids duplicating history) and let later chunks append after it.
    // Stale tool calls from a previous live period are dropped too — the
    // replay re-delivers the conversation's tool calls, and keeping the old
    // list would render each of them twice.
    if (sess.replaying === 'pending' && !isServerHistoryMode()) {
      // A whitespace-only first chunk must not count as "real replay
      // content" — replacing the mirror with it would blank the chat.
      if (content.type === 'text' && !(content.text ?? '').trim().length) return {}
      // User chunks stay in RAW wire form while streaming (the framing may
      // split across chunks — normalizing a prefix would misparse it);
      // `finalizeStreaming` normalizes the completed bubble once the stream
      // ends.
      const message: ChatMessage = {
        id: newId('msg'),
        role,
        blocks: [content],
        streaming: true,
        timestamp: Date.now(),
        seq: nextSeq(),
        messageId: e.messageId
      }
      // spec-agent-switch-live-merged-transcript: a replay on a session
      // carrying a live-spliced band re-streams only ITS OWN durable log —
      // keep the projected pre-switch records across the replace or the
      // merged view collapses to post-switch turns with an orphaned
      // separator on `agentSwitches`.
      const preservedSplicedMessages = (s.messages[e.sessionId] ?? []).filter((m) =>
        m.id.startsWith(SWITCH_SPLICE_ID_PREFIX)
      )
      const preservedSplicedToolCalls = (s.toolCalls[e.sessionId] ?? []).filter((t) =>
        t.toolCallId.startsWith(SWITCH_SPLICE_ID_PREFIX)
      )
      return {
        messages: {
          ...s.messages,
          [e.sessionId]: [...preservedSplicedMessages, message]
        },
        toolCalls: { ...s.toolCalls, [e.sessionId]: preservedSplicedToolCalls },
        // CAP-2: the replay mirror replaces the transcript — switches stay
        // (same-session replay never re-authors markers; the host owns them
        // and the watermark guard dedups live events).
        sessions: {
          ...s.sessions,
          [e.sessionId]: { ...sess, replaying: 'streaming' }
        }
      }
    }
    const list = s.messages[e.sessionId] ?? []
    const last = list[list.length - 1]
    // Attach to the trailing assistant/user message for this turn (including
    // chunks that arrive after streaming was finalized but IPC lagged) —
    // UNLESS a tool call landed after that message. Coalescing across a tool
    // boundary would fold a post-tool text run back into the pre-tool bubble,
    // collapsing the real `text → tool → text` order into one position.
    // spec-agent-switch-live-merged-transcript: a spliced record
    // (`switch-splice:` id) is projected pre-switch history, never the live
    // tail — a new-session chunk must open its own bubble below the switch
    // separator instead of growing the last old transcript bubble.
    const tools = s.toolCalls[e.sessionId] ?? []
    const sameMessageId = Boolean(e.messageId && last?.messageId && last.messageId === e.messageId)
    // A chunk that carries messageId belongs to that ACP message. Do not
    // fold it into a tail that has no id, or a different id, via the
    // streaming heuristic.
    const idBlocksHeuristic = Boolean(e.messageId) && last?.messageId !== e.messageId
    const heuristicMerge =
      !idBlocksHeuristic &&
      Boolean(last) &&
      last?.role === role &&
      !last?.id.startsWith(SWITCH_SPLICE_ID_PREFIX) &&
      (last?.streaming ||
        ((!serverReplayWindow || liveServerReplayContinuation) &&
          hasActiveAssistantTail(list, role))) &&
      !toolIntervened(tools, last!)
    if (
      last &&
      last.role === role &&
      !last.id.startsWith(SWITCH_SPLICE_ID_PREFIX) &&
      !toolIntervened(tools, last) &&
      (sameMessageId || heuristicMerge)
    ) {
      // `own` = coalesced path: appendBlocks amortizes the text merge per
      // flush (copy-on-first-touch + buffered deltas sealed in
      // flushCoalescedTier) instead of copying the full text per chunk. User
      // runs keep the RAW wire text here too — `wireBlocksToDisplay` runs
      // once in `finalizeStreaming` against the fully-joined text, so it
      // never sees a partial framing (and the amortized delta buffer never
      // races the normalization).
      const merged = appendBlocks(last.blocks, content, useCoalesce)
      const updated: ChatMessage = {
        ...last,
        blocks: merged,
        streaming: true,
        messageId: last.messageId ?? e.messageId
      }
      return { messages: { ...s.messages, [e.sessionId]: [...list.slice(0, -1), updated] } }
    }
    if (!mayStartChunkMessage(sess, list, role)) return {}
    // Ignore an empty leading text chunk (avoids a flashing empty bubble).
    if (content.type === 'text' && !(content.text ?? '').length) return {}
    // Raw wire form while streaming — normalized at stream end (above).
    const message: ChatMessage = {
      id: newId('msg'),
      role,
      blocks: [content],
      streaming: true,
      timestamp: Date.now(),
      seq: nextSeq(),
      hostSeq: eventSeq,
      messageId: e.messageId
    }
    return { messages: { ...s.messages, [e.sessionId]: [...list, message] } }
  }
}

export const createTranscriptSlice: StateCreator<AcpState, [], [], TranscriptSliceState> = (
  set,
  get
) => ({
  messages: {},
  toolCalls: {},
  plans: {},
  commands: {},
  commandsSeq: {},
  turnTelemetry: {},

  // --- Live window: scroll-up lazy-load -------------------------------------

  /**
   * Lazy-load older messages from the cached full payload on scroll-up.
   * Reads the full payload via `loadSessionPayload` (cached module-side so
   * re-hydrations don't re-read disk), finds messages older than the
   * window's oldest retained id, and prepends the next `count` into the
   * in-memory window. A switched chat pages on past its own head into the
   * spliced bands of earlier agents, read from each source session's log.
   * Idempotent at the history head (no infinite loop).
   * Reversible trim — disk format unchanged.
   */
  loadOlderMessages: (sessionId, count) => {
    // One load per session at a time (rapid scroll-up): a call while one
    // runs waits for that load and gets its result.
    const running = loadingOlderSessions.get(sessionId)
    if (running) return running
    const run = (async (): Promise<LoadOlderResult> => {
      try {
        const payloadGeneration = sessionPayloadReadGeneration(sessionId)
        const reopenGeneration = sessionReopenGenerations.get(sessionId) ?? 0
        const stillCurrent = (): boolean =>
          (sessionReopenGenerations.get(sessionId) ?? 0) === reopenGeneration &&
          isSessionPayloadReadCurrent(sessionId, payloadGeneration)
        // Best-effort read: a disk/server failure must not surface as an
        // unhandled promise rejection in the UI — the reader keeps the current
        // view and can retry by scrolling up again.
        let payload = await loadSessionPayload(sessionId).catch((e: unknown) => {
          console.warn('[acp] loadOlderMessages: payload read failed', e)
          return null
        })
        if (!stillCurrent()) return 'failed'
        if (!payload) return 'failed'
        const headAtRead = get().messages[sessionId]?.[0]
        if (headAtRead && !payloadReachesHead(payload, headAtRead)) {
          try {
            payload = (await reloadSessionPayloadFromHost(sessionId)) ?? payload
          } catch {
            void logFrontendError({
              level: 'warn',
              source: 'acp.loadOlderMessages',
              message: `Host re-read for session ${sessionId.slice(0, 8)}… failed; scroll-back waits for the next scroll-up instead of paging from a stale copy`
            })
            return 'failed'
          }
        }
        // Re-read current state after the async gap — new chunks may have arrived.
        if (!stillCurrent()) return 'failed'
        const head = get().messages[sessionId]?.[0]
        if (!head) return 'failed'
        const origin = spliceOrigin(head.id)
        let older: ChatMessage[] | null
        // Payload ids, kept only when the head anchored on its renderer seq. Only
        // then can a live bubble's persisted twin sit inside the page under
        // another id: a host-stamped head anchors exactly.
        let persistedIds: Set<string> | null = null
        if (origin) {
          older = await olderInSourceBand(origin, head, count, get().agentSwitches[sessionId] ?? [])
        } else {
          // Hidden turns never render — the backfill window must not resurrect the
          // greeting prefix when scrolling to the transcript head.
          const fullMessages = renderableRows(payload)
          // An id miss means the live head is a locally-created bubble (`msg-*`
          // streams, whose twins carry `snapshot:*`/`user:seq-*` ids), or a
          // persisted install whose tail fold minted a window-local `snapshot:` id
          // before the backend deepened tail windows to a fold boundary. The seq
          // anchor finds the persisted bubble that contains the head's host seq.
          const oldestIdx = anchorIndex(fullMessages, head.id, hostSeqOf(head))
          if (oldestIdx === -1) {
            void logFrontendError({
              level: 'warn',
              source: 'acp.loadOlderMessages',
              message: `Oldest live message for session ${sessionId} is not in the persisted payload and could not be anchored by seq; older history will not load`
            })
            return 'failed'
          }
          if (fullMessages[oldestIdx].id !== head.id) {
            void logFrontendError({
              level: 'warn',
              source: 'acp.loadOlderMessages',
              message: `Oldest live message id for session ${sessionId} missing from persisted payload; anchored scroll-back by seq at index ${oldestIdx}`
            })
            if (head.hostSeq === undefined) persistedIds = new Set(fullMessages.map((m) => m.id))
          }
          older = fullMessages.slice(Math.max(0, oldestIdx - count), oldestIdx)
        }
        if (older === null) return 'failed'
        if (!stillCurrent()) return 'failed'
        // At the head of a band: a switched chat continues into the band spliced
        // before it.
        const crossedSeam = older.length === 0
        const seqAnchoredIds = crossedSeam ? null : persistedIds
        const page = crossedSeam
          ? await newestOfPreviousBand(
              get().agentSwitches[sessionId] ?? [],
              sessionId,
              origin?.sourceId ?? sessionId,
              count
            )
          : older
        if (!stillCurrent()) return 'failed'
        if (page.length === 0) {
          // Nothing older anywhere: this head is the start of the chat.
          noteHistoryHead(sessionId, head.id)
          return 'head'
        }
        set((s) => {
          // A close/delete/reopen during the awaits replaced the incarnation:
          // a late page must not append to the new session state.
          if (!stillCurrent()) return {}
          const live = s.messages[sessionId] ?? []
          // A trim during the awaits moved the head: this page no longer abuts it.
          if (live[0]?.id !== head.id) return {}
          // Under an id or host-seq anchor, and on every spliced page, each live
          // bubble's persisted twin sits at or after the head, so a page row
          // folds only by id. Equal text in the window is a later message, not
          // this one. A head anchored on its renderer seq (an unstamped live-only
          // bubble) can leave twins inside the page under another id. Those fold by host seq, or
          // by content against bubbles with no persisted identity, consumed
          // seam-ward so a repeated prompt deeper in the page keeps its copy.
          const liveIds = new Set(live.map((m) => m.id))
          const liveHostSeqs = new Set(live.map((m) => m.hostSeq))
          const twinUsed = new Array<boolean>(live.length).fill(false)
          const deduped: ChatMessage[] = []
          for (let i = page.length - 1; i >= 0; i -= 1) {
            const candidate = page[i]
            if (liveIds.has(candidate.id)) continue
            if (seqAnchoredIds) {
              if (candidate.seq !== undefined && liveHostSeqs.has(candidate.seq)) continue
              const candidateDistFromEnd = page.length - 1 - i
              const twin = live.findIndex(
                (m, index) =>
                  !twinUsed[index] &&
                  m.hostSeq === undefined &&
                  !seqAnchoredIds.has(m.id) &&
                  !m.id.startsWith(SWITCH_SPLICE_ID_PREFIX) &&
                  isPersistedTwin(
                    candidate,
                    m,
                    live.length - 1 - index - candidateDistFromEnd >= 0 &&
                      live.length - 1 - index - candidateDistFromEnd <= TWIN_SEAM_SLACK
                  )
              )
              if (twin !== -1) {
                twinUsed[twin] = true
                continue
              }
            }
            deduped.push(candidate)
          }
          deduped.reverse()
          if (deduped.length === 0) return {}
          const nextMessages = [...deduped, ...live]
          const liveCalls = s.toolCalls[sessionId] ?? []
          const liveCallIds = new Set(liveCalls.map((call) => call.toolCallId))
          const addedCalls: ToolCall[] = []
          const upgradedCalls = new Map<string, ToolCall>()
          if (!origin && payload && deduped.length > 0) {
            const newHeadSeq = hostSeqOf(deduped[0])
            const oldHeadSeq = hostSeqOf(head) ?? Number.POSITIVE_INFINITY
            if (newHeadSeq !== undefined) {
              const { visible, hidden } = partitionTranscriptTurns(payload.messages)
              const persistedCalls = dropHiddenToolCalls(
                restoredToolCalls(payload).map(withSubagentIngest),
                visible,
                hidden
              )
              for (const call of persistedCalls) {
                if (typeof call.seq !== 'number') continue
                if (call.seq < newHeadSeq || call.seq >= oldHeadSeq) continue
                if (liveCallIds.has(call.toolCallId)) {
                  const existing = liveCalls.find((c) => c.toolCallId === call.toolCallId)
                  if (existing?.restoredSummary === true && call.restoredSummary !== true) {
                    upgradedCalls.set(call.toolCallId, call)
                  }
                  continue
                }
                liveCallIds.add(call.toolCallId)
                addedCalls.push(call)
              }
            }
          }
          let nextCalls = liveCalls
          if (addedCalls.length > 0 || upgradedCalls.size > 0) {
            const merged = liveCalls.map((call) => upgradedCalls.get(call.toolCallId) ?? call)
            const ordered = [...merged, ...addedCalls]
              .map((call, index) => ({ call, index }))
              .sort((a, b) => {
                const seqA = typeof a.call.seq === 'number' ? a.call.seq : Number.POSITIVE_INFINITY
                const seqB = typeof b.call.seq === 'number' ? b.call.seq : Number.POSITIVE_INFINITY
                return seqA - seqB || a.index - b.index
              })
              .map((entry) => entry.call)
            nextCalls = ordered
          }
          // Protect the just-restored page from immediate re-trimming while the
          // reader is scrolled up; release on `clearSessionBackfill`.
          const restoredBytes =
            deduped.reduce((total, message) => total + estimateMessageBytes(message), 0) +
            addedCalls.reduce((total, call) => total + estimateToolCallBytes(call), 0)
          backfillProtectedBytes.set(
            sessionId,
            (backfillProtectedBytes.get(sessionId) ?? 0) + restoredBytes
          )
          return {
            messages: { ...s.messages, [sessionId]: nextMessages },
            ...(nextCalls !== liveCalls
              ? { toolCalls: { ...s.toolCalls, [sessionId]: nextCalls } }
              : {})
          }
        })
        return 'loaded'
      } finally {
        loadingOlderSessions.delete(sessionId)
      }
    })()
    loadingOlderSessions.set(sessionId, run)
    return run
  },

  clearSessionBackfill: (sessionId) => {
    // Reader returned to the live edge: release the scroll-back allowance and
    // immediately re-apply the global byte budget (a coalesced flush may never
    // arrive if the turn already ended).
    backfillProtectedBytes.delete(sessionId)
    enforceTranscriptByteBudgetNow()
  },

  _onUserPrompt: (e, eventSeq) => {
    flushCoalescedSync()
    // Ownership guard: a late echo from an agent the chat no longer runs on
    // must not render into this session's transcript or arm its turn flags.
    // The one exception is a background bot wake for this same session: the
    // wake driver resumes the chat on its own private agent id, so the
    // `[Orca:ITEMS]` / `bot-wake-*` prompt must be allowed through.
    const owner = get().sessions[e.sessionId]
    const promptText = (e.content ?? [])
      .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
      .join('')
    const wakePrompt =
      isBotWakeTurnId(e.turnId) || isOrcaItemWakeText(promptText) || isPeerMailText(promptText)
    if (owner && owner.agentId !== e.agentId && !wakePrompt) return
    // AD-6: an echo citing a turn id is the host's proof it ACCEPTED that
    // command (the driver sequences it on acceptance). Both steps run before
    // the replay-coverage drop, since a history-covered echo is the same proof:
    // the echo of THIS client's open wire turn is recorded (`runPromptTurn`
    // reads it when the dispatch reply is lost, so an accepted turn never
    // enters pending-reconcile), and a prompt already waiting to confirm stops
    // waiting and is never resent.
    if (e.turnId) {
      if (activeWirePromptTurns.get(e.sessionId) === e.turnId) {
        echoedWirePromptTurns.set(e.sessionId, e.turnId)
      }
      unconfirmedPromptStager.clearForReceipt({
        projectId: owner?.projectId ?? '',
        sessionId: e.sessionId,
        turnId: e.turnId,
        agentId: e.agentId
      })
      clearPromptReconcileForTurn(e.sessionId, e.turnId)
    }
    // CAP-3 replay contract: drop events the installed payload already covers.
    if (isHistoryCoveredEvent(e.sessionId, eventSeq)) return
    // Story 3: the echo of a summary-only handoff turn (no draft → no
    // optimistic user bubble) carries the summary wire text; it must not
    // render as a user bubble. The dispatch closure registered the turn id.
    if (e.turnId && handoffOnlyTurnIds.has(e.turnId)) {
      handoffOnlyTurnIds.delete(e.turnId)
      return
    }
    if (wakePrompt && owner) noteWakeTurnAgent(e.sessionId, e.agentId)
    // The echo carries the WIRE blocks (path-framed skills); normalize ONCE
    // here so both the trailing-blocks dedup (display vs display — the stored
    // optimistic message holds display blocks, and a raw wire-vs-display
    // compare would never match, appending a duplicate bubble) and the
    // appended message use the same chip-rendering display blocks.
    // F-2 sibling: bound non-text block payloads (attachment/resource data)
    // at ingest — the echo path carries the same unbounded wire blocks.
    const guarded = splitReadOnlyGuard(e.content ?? [])
    const subagentUpdate = parseSubagentUpdate(guarded.blocks)
    const content = [...wireBlocksToDisplay(guarded.blocks)].map(clampLiveContentBlock)
    // spec-agent-switch-separator-redesign: a framed `# Conversation
    // handoff` echo persisted by an OLD-format sender (queued flush on a
    // stale build, another client) arrives verbatim — strip the preamble
    // like the replay folds. `null` → the echo IS the summary: drop it.
    const first = content[0]
    if (first?.type === 'text' && typeof first.text === 'string') {
      const stripped = stripHandoffPreamble(first.text)
      if (stripped === null) {
        // Summary-only echo with attachments behind it: keep the attachments.
        if (content.length <= 1) return
        content.splice(0, 1)
      } else if (stripped !== first.text) {
        content[0] = { ...first, text: stripped }
      }
    }
    const now = Date.now()
    const wakeDuplicateBefore = e.turnId
      ? (get().messages[e.sessionId] ?? []).some((message) => message.id === `turn:${e.turnId}`)
      : false
    const wakeTelemetry =
      wakePrompt && owner && !wakeDuplicateBefore ? beginTurnTelemetry(e.sessionId, now) : null
    set((s) => {
      const session = s.sessions[e.sessionId]
      if (!session || (session.agentId !== e.agentId && !wakePrompt)) return {}
      const list = s.messages[e.sessionId] ?? []
      const sameBlocks = (left: ContentBlock[], right: ContentBlock[]): boolean =>
        JSON.stringify(left) === JSON.stringify(right)
      // spec-agent-switch-live-merged-transcript: `switch-splice:` records are
      // projected pre-switch history, never this session's own tail — an echo
      // whose blocks match a spliced old user message is genuinely new input,
      // not a duplicate of the optimistic bubble.
      const trailingUser = [...list]
        .reverse()
        .find(
          (message) =>
            message.role === 'user' &&
            !message.subagentUpdate &&
            !message.id.startsWith(SWITCH_SPLICE_ID_PREFIX)
        )
      const duplicate = e.turnId
        ? // A live echo that cites a turn id is identified by that id alone:
          // the sending tab's optimistic bubble is `turn:<turnId>`. Matching
          // blocks against an OLDER user message would drop a genuinely new
          // repeated prompt (e.g. "continue"/"是") from another client or a
          // reloaded observer and leave its activeTurn unset (#98 CH-1). The
          // block fallback remains only for the legacy no-turnId protocol.
          list.some((message) => message.id === `turn:${e.turnId}`)
        : Boolean(trailingUser && sameBlocks(trailingUser.blocks, content))
      // Issue #838: a live `user_prompt` echo means a turn is running — the
      // sending tab set `activeTurn` itself, but a second device (or a
      // reloaded tab that reconnected mid-turn) only sees this echo. Mark the
      // turn active whenever the session is not already busy so the spinner,
      // stop button, and queue flush work everywhere. Do NOT clear it here:
      // `_onPromptComplete`/`scheduleTurnEnd` own the close.
      const markTurnActive = wakePrompt
        ? !duplicate && !session.replaying
        : !duplicate &&
          !sessionTurnBusy(session) &&
          // Replayed echoes are history, not liveness proof: a dead turn's
          // persisted open user message must not re-arm the busy flags.
          !session.replaying &&
          session.status !== 'closed'
      const message: ChatMessage = {
        id: e.turnId ? `turn:${e.turnId}` : newId('msg'),
        role: 'user',
        blocks: content,
        streaming: false,
        timestamp: now,
        seq: nextSeq(),
        hostSeq: eventSeq,
        ...(guarded.guard ? { readOnlyGuard: guarded.guard } : {}),
        ...(subagentUpdate ? { subagentUpdate } : {})
      }
      if (duplicate) return {}
      return {
        messages: { ...s.messages, [e.sessionId]: [...list, message] },
        ...(wakeTelemetry
          ? { turnTelemetry: { ...(s.turnTelemetry ?? {}), [e.sessionId]: wakeTelemetry } }
          : {}),
        sessions: markTurnActive
          ? {
              ...s.sessions,
              [e.sessionId]: {
                ...session,
                ...(wakePrompt && session.status === 'closed' ? { status: 'active' as const } : {}),
                activeTurn: true,
                openTurnId: e.turnId ? `turn:${e.turnId}` : session.openTurnId
              }
            }
          : s.sessions
      }
    })
  },

  _onMessageChunk: (e, eventSeq) => {
    // Ownership guard (also repeated at the coalesced apply below): events
    // from a replaced agent must not feed collectors or grow this transcript.
    // A tracked background bot-wake agent is allowed for this session.
    const owner = get().sessions[e.sessionId]
    const wakeAgent = isWakeTurnAgent(e.sessionId, e.agentId)
    if (owner && owner.agentId !== e.agentId && !wakeAgent) return
    const commitCollector = commitMessageCollectors.get(e.sessionId)
    if (commitCollector) {
      if (e.role === 'agent' && e.content.type === 'text' && typeof e.content.text === 'string') {
        commitCollector.length += e.content.text.length
        if (commitCollector.length > MAX_COMMIT_MESSAGE_RESPONSE_CHARS) {
          commitCollector.reject(new Error('The ACP agent response was too large'))
        } else {
          commitCollector.chunks.push(e.content.text)
        }
      }
      return
    }
    const assistCollector = terminalAssistCollectors.get(e.sessionId)
    if (assistCollector) {
      if (e.role === 'agent' && e.content.type === 'text' && typeof e.content.text === 'string') {
        assistCollector.length += e.content.text.length
        if (assistCollector.length > MAX_TERMINAL_ASSIST_RESPONSE_CHARS) {
          assistCollector.reject(new Error('The ACP agent response was too large'))
        } else {
          assistCollector.chunks.push(e.content.text)
        }
      }
      return
    }
    const bugReportCollector = bugReportCollectors.get(e.sessionId)
    if (bugReportCollector) {
      if (e.role === 'agent' && e.content.type === 'text' && typeof e.content.text === 'string') {
        bugReportCollector.length += e.content.text.length
        if (bugReportCollector.length > MAX_BUG_REPORT_RESPONSE_CHARS) {
          bugReportCollector.reject(new Error('The ACP agent response was too large'))
        } else {
          bugReportCollector.chunks.push(e.content.text)
        }
      }
      return
    }
    // Replay mode replaces the transcript with an immediate set (not a
    // per-token storm). Normal streaming is coalesced via rAF so ≤1 set()
    // fires per animation frame.
    const session = get().sessions[e.sessionId]
    // Drop chunks for unknown/closed sessions immediately (no orphan state and
    // no buffered apply for an event that could never render). A session/load
    // replay keeps `replaying` truthy while status is closed and passes here.
    if (!session || (session.status === 'closed' && !session.replaying && !wakeAgent)) return
    const useCoalesce = !session.replaying
    const parentToolCallId = e.parentToolCallId
    if (parentToolCallId) {
      // Subagent text belongs to its dispatch card, which the open turn's
      // attach replay rebuilds, so it follows the tool-event coverage rule.
      if (isHistoryCoveredToolEvent(e.sessionId, eventSeq)) return
      const replaySeq = liveTurnReplaySeq(e.sessionId, eventSeq)
      const applyChild = (s: AcpState): Partial<AcpState> => {
        const sess = s.sessions[e.sessionId]
        if (!sess || (sess.agentId !== e.agentId && !wakeAgent)) return {}
        return appendSubagentChunk(s, { ...e, parentToolCallId }, replaySeq)
      }
      if (useCoalesce) {
        // Keep arrival order: buffered main-agent text of this session went first.
        materializePendingChunkBatchesWhere((sessionId) => sessionId === e.sessionId)
        coalesceSet(e.sessionId, applyChild)
      } else set(applyChild)
      return
    }
    // CAP-3 replay contract: drop chunks the installed payload already covers.
    if (isHistoryCoveredEvent(e.sessionId, eventSeq)) return
    // Turn telemetry: only real main-agent body/thought chunks count toward
    // TTFT / output tokens / model-active spans (subagent chunks returned above).
    if (e.role === 'agent' || e.role === 'thought') {
      publishTurnTelemetry(
        e.sessionId,
        trackTurnModelChunk(e.sessionId, e.content, Date.now()),
        useCoalesce,
        set
      )
    }
    if (useCoalesce && e.content.type === 'text') {
      bufferTextChunk(e, eventSeq, wakeAgent)
      return
    }
    const apply = buildChunkApply(e, eventSeq, wakeAgent, useCoalesce)
    if (useCoalesce) {
      coalesceSet(e.sessionId, apply)
    } else {
      set(apply)
    }
  },

  _onToolCall: (e, eventSeq) => {
    // Ordering boundary: land this session's buffered text before the tool
    // card; unrelated background sessions keep their own coalesce clocks.
    flushCoalescedSessionSync(e.sessionId)
    const hadCommit = commitMessageCollectors.has(e.sessionId)
    const hadAssist = terminalAssistCollectors.has(e.sessionId)
    const hadBugReport = bugReportCollectors.has(e.sessionId)
    if (hadCommit)
      rejectCommitMessageCollector(e.sessionId, 'The ACP agent attempted to use a tool')
    if (hadAssist)
      rejectTerminalAssistCollector(e.sessionId, 'The ACP agent attempted to use a tool')
    if (hadBugReport) rejectBugReportCollector(e.sessionId, 'The ACP agent attempted to use a tool')
    if (hadCommit || hadAssist || hadBugReport) return
    if (terminalAssistCollectors.has(e.sessionId)) {
      rejectTerminalAssistCollector(e.sessionId, 'The ACP agent attempted to use a tool')
      return
    }
    // CAP-3 replay contract: drop events the installed payload already covers,
    // unless the open turn's attach replay re-delivers them in full.
    if (isHistoryCoveredToolEvent(e.sessionId, eventSeq)) return
    dismissSettledChildApprovals(get, set, e.sessionId, e.toolCall)
    const replaySeq = liveTurnReplaySeq(e.sessionId, eventSeq)
    const session = get().sessions[e.sessionId]
    const useCoalesce = !session?.replaying
    // Turn telemetry: a new tool call closes the model run and opens a tool span.
    publishTurnTelemetry(
      e.sessionId,
      trackTurnToolStart(e.sessionId, e.toolCall.toolCallId, Date.now()),
      useCoalesce,
      set
    )
    const apply = (s: AcpState): Partial<AcpState> => {
      // Same guard as message chunks: never grow maps for unknown/closed sessions.
      if (!acceptsSessionTranscriptEvents(s.sessions[e.sessionId])) return {}
      // Stamp arrival time + monotonic seq (unless already present) so the UI
      // can interleave tool calls with messages on one chronological timeline.
      // A replayed card keeps its server seq, which places it among the
      // payload's messages instead of below them.
      // CAP-2/F-2: clamp rawOutput/title/content/rawInput/locations on the
      // initial call. Codex terminal chunks are accumulated first, then the
      // same bound applies so a long shell stream cannot bypass it.
      const prior = (s.toolCalls[e.sessionId] ?? []).find(
        (t) => t.toolCallId === e.toolCall.toolCallId
      )
      const stream = boundTerminalStream(applyTerminalStream(prior, e.toolCall))
      const stamped = clampLiveToolCallFields(e.sessionId, {
        ...withSubagentIngest(e.toolCall),
        ...stream,
        timestamp: typeof e.toolCall.timestamp === 'number' ? e.toolCall.timestamp : Date.now(),
        seq: typeof e.toolCall.seq === 'number' ? e.toolCall.seq : (replaySeq ?? nextSeq())
      })
      // Dropped entirely: even the structural subset exceeds the live bound
      // (the agent-sent toolCallId/kind/status alone is oversized).
      if (!stamped) return {}
      const marked = markPlanTool(stamped)
      // Upsert by toolCallId (replace-or-append) so reconnect-replay overlap
      // can't double-render a tool card — the latest call wins. The transport's
      // `seq <= last` drop is the seq-level guard; this upsert is the
      // toolCallId-level guard (a same-toolCallId re-emission carries a
      // different seq, so only the store can dedup it). Mirrors the merge-by-id
      // pattern in `_onToolCallUpdate` below.
      const list = s.toolCalls[e.sessionId] ?? []
      const idx = list.findIndex((t) => t.toolCallId === e.toolCall.toolCallId)
      if (idx === -1) {
        return {
          ...(planEventHasList(e.toolCall) ? planPatch(s.plans, e.sessionId, marked) : {}),
          toolCalls: {
            ...s.toolCalls,
            [e.sessionId]: [...list, marked]
          }
        }
      }
      // Preserve the original timeline placement: a replay (reconnect overlap)
      // must not move the card to a later position. The latest call fields
      // (title/status/content/...) win; the arrival-stamped seq + timestamp stay.
      // Re-clamp the MERGED call: only clamping the update would let
      // successive payloads accumulate distinct fields in the stored call
      // past the live bound.
      const merged = clampLiveToolCallFields(e.sessionId, {
        ...list[idx],
        ...marked,
        // A live event turns a restored summary into a real timeline card.
        restoredSummary: undefined,
        // A legacy record without ordering stamps adopts the live ones.
        timestamp: list[idx].timestamp ?? marked.timestamp,
        seq: list[idx].seq ?? marked.seq
      })
      if (!merged) return {}
      const stored = markPlanTool(merged)
      const next = [...list]
      next[idx] = stored
      return {
        ...(planEventHasList(e.toolCall)
          ? planPatch(s.plans, e.sessionId, { ...stored, rawInput: e.toolCall.rawInput })
          : {}),
        toolCalls: { ...s.toolCalls, [e.sessionId]: next }
      }
    }
    if (useCoalesce) {
      coalesceSet(e.sessionId, apply)
    } else {
      set(apply)
    }
  },

  _onToolCallUpdate: (e, eventSeq) => {
    // Ordering boundary: land this session's buffered text/tool call before
    // the update; unrelated background sessions stay buffered.
    flushCoalescedSessionSync(e.sessionId)
    // CAP-3 replay contract: drop events the installed payload already covers
    // (the restored card already reflects the persisted update), unless the
    // open turn's attach replay re-delivers them in full.
    if (isHistoryCoveredToolEvent(e.sessionId, eventSeq)) return
    dismissSettledChildApprovals(get, set, e.sessionId, e.update)
    const session = get().sessions[e.sessionId]
    const useCoalesce = !session?.replaying
    // Turn telemetry: a terminal update closes the tool's active span; an
    // in-flight update keeps an unseen call's span open.
    publishTurnTelemetry(
      e.sessionId,
      isTerminalToolStatus(e.update.status)
        ? trackTurnToolEnd(e.sessionId, e.update.toolCallId, Date.now())
        : trackTurnToolStart(e.sessionId, e.update.toolCallId, Date.now()),
      useCoalesce,
      set
    )
    const apply = (s: AcpState): Partial<AcpState> => {
      if (!acceptsSessionTranscriptEvents(s.sessions[e.sessionId])) return {}
      const list = s.toolCalls[e.sessionId] ?? []
      const idx = list.findIndex((t) => t.toolCallId === e.update.toolCallId)
      if (idx === -1) return {}
      // CAP-2/F-2: clamp rawOutput/title/content/rawInput/locations, and the
      // accumulated Codex terminal stream, so one giant payload cannot grow
      // the WebView heap. Then clamp the merged call: successive updates
      // carrying different fields would otherwise accumulate past the bound.
      const stream = boundTerminalStream(applyTerminalStream(list[idx], e.update))
      const clampedUpdate = clampLiveToolCallFields(e.sessionId, {
        ...withSubagentIngest(e.update),
        ...stream
      })
      if (!clampedUpdate) return {}
      // A live update turns a restored summary into a real timeline card.
      const merged = clampLiveToolCallFields(e.sessionId, {
        ...list[idx],
        ...clampedUpdate,
        restoredSummary: undefined,
        // A legacy record without ordering stamps adopts live ones, so it
        // still sorts and splits turns like every live-ingested call.
        timestamp: list[idx].timestamp ?? Date.now(),
        seq: list[idx].seq ?? nextSeq()
      })
      if (!merged) return {}
      // An update without `locations` keeps the stored ones: they were
      // bounded when stored, and a file-change summary may claim more paths
      // than the live bound (every file of a multi-file edit).
      const stored = markPlanTool(
        clampedUpdate.locations === undefined && list[idx].locations !== undefined
          ? { ...merged, locations: list[idx].locations }
          : merged
      )
      const next = [...list]
      next[idx] = stored
      return {
        ...(planEventHasList(e.update)
          ? planPatch(s.plans, e.sessionId, { ...stored, rawInput: e.update.rawInput })
          : {}),
        toolCalls: { ...s.toolCalls, [e.sessionId]: next }
      }
    }
    if (useCoalesce) {
      coalesceSet(e.sessionId, apply)
    } else {
      set(apply)
    }
  },

  _onPlanUpdate: (e) =>
    set((s) => {
      const entries = e.plan.entries ?? []
      if (entries.length === 0) {
        return { plans: dropPlanForSession(s.plans, e.sessionId) }
      }
      // Do not re-grow plan cache for closed/unknown sessions after eviction.
      if (!acceptsSessionTranscriptEvents(s.sessions[e.sessionId])) return {}
      return { plans: { ...s.plans, [e.sessionId]: entries } }
    }),

  _onCommandsUpdate: (e, point) =>
    set((s) => {
      if (!acceptsSessionTranscriptEvents(s.sessions[e.sessionId])) return {}
      return withCommands(s, e.sessionId, e.availableCommands ?? [], point)
    }),

  _onModeUpdate: (e) => {
    // A synthetic host-tier mode id is a host permission override, not the
    // engine's native working mode: record the host tier without overwriting
    // the native mode the engine keeps reporting.
    const hostTier = hostPermissionTierFromModeId(e.currentModeId)
    if (hostTier) {
      set((s) => {
        const session = s.sessions[e.sessionId]
        if (!session) return {}
        const availableModes =
          e.availableModes && e.availableModes.length > 0
            ? e.availableModes
            : session.modes?.availableModes
        return {
          sessions: {
            ...s.sessions,
            [e.sessionId]: {
              ...session,
              hostPermissionTier: hostTier,
              hostFullAccess: hostTier === 'full-access',
              modes: session.modes
                ? { ...session.modes, availableModes: availableModes ?? [] }
                : session.modes
            }
          }
        }
      })
      return
    }
    let preservedModeId: string | null = null
    set((s) => {
      const session = s.sessions[e.sessionId]
      if (!session) return {}
      const availableModes: SessionMode[] =
        e.availableModes && e.availableModes.length > 0
          ? e.availableModes
          : (session.modes?.availableModes ?? [])
      let currentModeId = e.currentModeId
      // Creation-default echo guard: a stale event can re-assert the mode the
      // session was created with while the session has moved to another
      // still-advertised value (e.g. a launcher pick applied after
      // `session/new`). Preserve the moved-off value; a NON-default incoming
      // value is a genuine agent-side change and applies normally.
      const movedOffMode = session.modes?.currentModeId
      const creationDefault = session.creationOptionDefaults?.modeId
      if (
        creationDefault !== undefined &&
        movedOffMode !== undefined &&
        movedOffMode !== e.currentModeId &&
        e.currentModeId === creationDefault &&
        availableModes.some((m) => m.id === movedOffMode)
      ) {
        currentModeId = movedOffMode
        if (!session.creationEchoLogged?.__mode__) preservedModeId = movedOffMode
      }
      return {
        sessions: {
          ...s.sessions,
          [e.sessionId]: {
            ...session,
            modes: { currentModeId, availableModes },
            ...(preservedModeId
              ? { creationEchoLogged: { ...session.creationEchoLogged, __mode__: true } }
              : {})
          }
        }
      }
    })
    if (preservedModeId) {
      void logFrontendError({
        level: 'warn',
        source: 'acp.modeEchoPreserved',
        message: `mode_update for session ${e.sessionId} re-asserted creation default '${e.currentModeId}'; kept current mode '${preservedModeId}'`
      })
    }
    cacheOptionsFromSession(set, get, e.sessionId)
  },

  // Authoritative permission DTO from the Rust DriverState: the host override
  // and effective state replace the renderer's projection. The raw 2-mode
  // projection never invents its own OR of host and native full access.
  _onPermissionState: (e) => {
    set((s) => {
      const session = s.sessions[e.sessionId]
      if (!session) return {}
      const permission = e.permission
      const hostTier = permission.hostOverride
      return {
        sessions: {
          ...s.sessions,
          [e.sessionId]: {
            ...session,
            permission,
            hostPermissionTier: hostTier,
            hostFullAccess: hostTier === 'full-access'
          }
        }
      }
    })
  },

  // A legacy-only session's model switch (Hermes Agent `session/set_model`):
  // the host sends the whole list, so it replaces the session's copy on every
  // client, not only the one that picked. The switch is one the agent just
  // accepted, so only the options cache is refreshed (the persisted-pick heal
  // would switch the chat back to an older saved model), and the accepted
  // model is saved, so a later heal on this client (a mode or options
  // update) reads it instead of the older pick.
  _onModelsUpdate: (e) => {
    set((s) => {
      const session = s.sessions[e.sessionId]
      if (!session) return {}
      const next = alignSessionModelProjection({ ...session, models: e.models })
      return {
        sessions: { ...s.sessions, [e.sessionId]: next },
        sessionIndex: withSessionModelOnIndex(s.sessionIndex, e.sessionId, next)
      }
    })
    const configId = writeOptionsCacheFromSession(set, get, e.sessionId)
    if (configId)
      persistComposerOptions(configId, { modelId: e.models.currentModelId }, e.sessionId)
  },

  _onConfigOptionsUpdate: (e) => {
    const preservedOptionIds: string[] = []
    set((s) => {
      const session = s.sessions[e.sessionId]
      if (!session) return {}
      const merged = mergeAgentConfigOptions(session.configOptions, e.configOptions, {
        creationValues: session.creationOptionDefaults?.configValues,
        onEchoPreserved: (optionId) => {
          if (!session.creationEchoLogged?.[optionId]) preservedOptionIds.push(optionId)
        }
      })
      let creationEchoLogged = session.creationEchoLogged
      if (preservedOptionIds.length > 0) {
        creationEchoLogged = { ...creationEchoLogged }
        for (const optionId of preservedOptionIds) creationEchoLogged[optionId] = true
      }
      const draft: AcpSession = {
        ...session,
        configOptions: merged,
        creationEchoLogged
      }
      const next = alignSessionModelProjection(draft)
      return {
        sessions: {
          ...s.sessions,
          [e.sessionId]: next
        },
        sessionIndex: withSessionModelOnIndex(s.sessionIndex, e.sessionId, next)
      }
    })
    for (const optionId of preservedOptionIds) {
      void logFrontendError({
        level: 'warn',
        source: 'acp.configOptionEchoPreserved',
        message: `config_option_update for session ${e.sessionId} re-asserted the creation default on '${optionId}'; kept the session's current value`
      })
    }
    cacheOptionsFromSession(set, get, e.sessionId)
  },

  _onSessionInfoUpdate: (e) => {
    // `title` is `undefined` when the field is absent (no change), `null` when
    // the agent explicitly cleared it, or a string when set. An omitted title
    // must leave the existing title (and the persisted index) untouched.
    // OpenCode compaction / retry markers can arrive with no title.
    const session = get().sessions[e.sessionId]
    if (!session) return
    const titleUpdate = e.title !== undefined
    const nextNotice = nextOpencodeNotice(session.opencodeNotice, e)
    const noticeChanged = !sameOpencodeNotice(session.opencodeNotice, nextNotice)
    if (!titleUpdate && !noticeChanged) return
    set((s) => {
      const current = s.sessions[e.sessionId]
      if (!current) return {}
      return {
        sessions: {
          ...s.sessions,
          [e.sessionId]: {
            ...current,
            title: titleUpdate ? (e.title ?? null) : current.title,
            opencodeNotice: nextNotice
          }
        }
      }
    })
    // Gate on sessionIndex membership so an un-promoted (ephemeral) pooled
    // session is never persisted by an event before `startChat` promotes it
    // (matches the prompt/error reducers). Notice-only updates stay in memory.
    if (
      titleUpdate &&
      get().sessions[e.sessionId] &&
      get().sessionIndex.some((entry) => entry.id === e.sessionId)
    ) {
      persistSession(get(), e.sessionId, (entries) => set({ sessionIndex: entries }))
    }
  },

  _onUsageUpdate: (e) => {
    const reportsTokens =
      Number.isFinite(e.used) && Number.isFinite(e.size) && e.size > 0 && e.used > 0
    const reportedLimit = e.rateLimit ?? e.limitReached
    if (!reportsTokens && !reportedLimit) return
    set((s) => {
      // Closed shells remain in `sessions` after eviction — still reject usage.
      if (!acceptsSessionTranscriptEvents(s.sessions[e.sessionId])) return {}
      const prev = s.sessionUsage[e.sessionId]
      if (!reportsTokens && reportedLimit) {
        return {
          sessionUsage: { ...s.sessionUsage, [e.sessionId]: withRateLimit(prev, reportedLimit) }
        }
      }
      // Command Code sends its first `usage_update` only after the first turn
      // finished, so the first report already includes the conversation. Only
      // a report that lands on a still-empty session (OpenCode-style
      // bootstrap on session/new) is a static baseline; once the session has
      // a real user message, the first report's `used` is real conversation
      // usage, not a prefix to subtract.
      const hasRealUserMessage = (s.messages[e.sessionId] ?? []).some(
        (message) => message.role === 'user' && !message.subagentUpdate
      )
      const baselineUsed =
        prev && prev.used > 0 ? prev.baselineUsed : hasRealUserMessage ? 0 : e.used
      const cacheUsage = resolveReportedCacheUsage(e)
      const next: SessionUsage = {
        used: e.used,
        size: e.size,
        baselineUsed,
        updatedAt: Date.now(),
        source: 'reported',
        cacheReadTokens: cacheUsage.cacheReadTokens,
        uncachedInputTokens: cacheUsage.uncachedInputTokens,
        cacheHitRate: cacheUsage.cacheHitRate
      }
      if (e.cost && Number.isFinite(e.cost.amount) && e.cost.amount > 0 && e.cost.currency) {
        next.cost = { amount: e.cost.amount, currency: e.cost.currency }
      }
      const rateLimit = reportedLimit ?? prev?.rateLimit
      if (rateLimit) next.rateLimit = rateLimit
      return {
        sessionUsage: { ...s.sessionUsage, [e.sessionId]: next }
      }
    })
    // A real cache report also lands on the in-flight/last turn snapshot; the
    // bridge no-ops when there is no turn or the report carries no cache data.
    if (
      reportsTokens &&
      (e.cacheReadTokens != null || e.uncachedInputTokens != null || e.cacheHitRate != null) &&
      acceptsSessionTranscriptEvents(get().sessions[e.sessionId])
    ) {
      const snapshot = trackTurnCacheUsage(e.sessionId, e)
      if (snapshot) {
        set((s) => ({
          turnTelemetry: { ...(s.turnTelemetry ?? {}), [e.sessionId]: snapshot }
        }))
      }
    }
  }
})
