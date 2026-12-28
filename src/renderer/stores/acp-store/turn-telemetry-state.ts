/**
 * Store-side bridge between ACP streaming events and the pure turn-telemetry
 * reducer. Keeps the per-session in-flight accumulator in a module map and
 * returns JSON snapshots for `AcpState.turnTelemetry`.
 */

import {
  type CacheUsageInput,
  estimateContentBlocksTokensRaw
} from '@/components/chat/context-usage-estimator'
import {
  buildTurnTelemetrySnapshot,
  finishTurnTelemetry,
  recordTurnCacheUsage,
  recordTurnModelOutput,
  recordTurnToolEnd,
  recordTurnToolStart,
  startTurnTelemetry,
  type TurnTelemetrySnapshot,
  type TurnTelemetryState
} from '@/components/chat/turn-telemetry'
import type { ContentBlock, PromptUsage, SessionId } from '@/lib/acp-api'

const drafts = new Map<SessionId, TurnTelemetryState>()

export function beginTurnTelemetry(sessionId: SessionId, startedAt: number): TurnTelemetrySnapshot {
  const state = startTurnTelemetry(startedAt)
  drafts.set(sessionId, state)
  return buildTurnTelemetrySnapshot(state)
}

export function trackTurnModelChunk(
  sessionId: SessionId,
  content: ContentBlock,
  at: number
): TurnTelemetrySnapshot | null {
  const state = drafts.get(sessionId)
  if (!state || state.endedAt !== null) return null
  const tokens = estimateContentBlocksTokensRaw([content])
  if (tokens <= 0) return null
  const next = recordTurnModelOutput(state, tokens, at)
  if (next === state) return null
  drafts.set(sessionId, next)
  return buildTurnTelemetrySnapshot(next)
}

export function trackTurnToolStart(
  sessionId: SessionId,
  toolCallId: string,
  at: number
): TurnTelemetrySnapshot | null {
  const state = drafts.get(sessionId)
  if (!state || state.endedAt !== null) return null
  const next = recordTurnToolStart(state, toolCallId, at)
  drafts.set(sessionId, next)
  return buildTurnTelemetrySnapshot(next)
}

export function trackTurnToolEnd(
  sessionId: SessionId,
  toolCallId: string,
  at: number
): TurnTelemetrySnapshot | null {
  const state = drafts.get(sessionId)
  if (!state || state.endedAt !== null) return null
  const next = recordTurnToolEnd(state, toolCallId, at)
  if (next === state) return null
  drafts.set(sessionId, next)
  return buildTurnTelemetrySnapshot(next)
}

/** Record real reported cache metrics on the current/last turn snapshot. */
export function trackTurnCacheUsage(
  sessionId: SessionId,
  input: CacheUsageInput
): TurnTelemetrySnapshot | null {
  const state = drafts.get(sessionId)
  if (!state) return null
  const next = recordTurnCacheUsage(state, input)
  drafts.set(sessionId, next)
  return buildTurnTelemetrySnapshot(next)
}

/**
 * Record real reported cache usage even when no local draft exists (a turn
 * opened by another device's echo or a background bot wake). A missing draft
 * gets an honest empty accumulator stamped at `at`; the terminator still owns
 * the final `endedAt`.
 */
export function recordTurnCacheUsageSnapshot(
  sessionId: SessionId,
  input: CacheUsageInput,
  at: number
): TurnTelemetrySnapshot {
  const state = drafts.get(sessionId) ?? startTurnTelemetry(at)
  const next = recordTurnCacheUsage(state, input)
  drafts.set(sessionId, next)
  return buildTurnTelemetrySnapshot(next)
}

/**
 * Map standard ACP `PromptResponse.usage` onto the cache metrics the composer
 * ring consumes. Per ACP `Usage` semantics `inputTokens` includes cached input
 * (cached reads and writes are parts of it); the uncached input is what remains
 * after removing cache reads, so the hit rate is `cachedRead / inputTokens`.
 * Unreported fields stay null so the UI renders an honest `—` instead of a
 * fabricated rate.
 */
export function cacheUsageFromPromptUsage(
  usage: PromptUsage | undefined | null
): CacheUsageInput | null {
  if (!usage) return null
  const nonNegative = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  const cacheReadTokens = nonNegative(usage.cachedReadTokens)
  const inputTokens = nonNegative(usage.inputTokens)
  const uncachedInputTokens =
    inputTokens !== null ? Math.max(0, inputTokens - (cacheReadTokens ?? 0)) : null
  if (cacheReadTokens === null && uncachedInputTokens === null) return null
  return {
    cacheReadTokens,
    uncachedInputTokens
  }
}

export function endTurnTelemetry(sessionId: SessionId, at: number): TurnTelemetrySnapshot | null {
  const state = drafts.get(sessionId)
  if (!state || state.endedAt !== null) return null
  const next = finishTurnTelemetry(state, at)
  drafts.set(sessionId, next)
  return buildTurnTelemetrySnapshot(next)
}

export function forgetTurnTelemetry(sessionId: SessionId): void {
  drafts.delete(sessionId)
}

export function _resetTurnTelemetryForTesting(): void {
  drafts.clear()
}
