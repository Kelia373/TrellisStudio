import { type CacheUsageInput, resolveReportedCacheUsage } from './context-usage-estimator'

/**
 * Pure per-turn performance telemetry: TTFT, generation/end-to-end TPS and the
 * three-track timing distribution (model / tool / other).
 *
 * Reduced from streaming events (turn start, model output chunks, tool
 * start/end, turn end) and serialized as plain JSON — no React or store
 * imports. All timestamps are epoch milliseconds.
 */

export interface TimeSpan {
  /** Absolute timestamp (ms) for state-level spans. */
  start: number
  end: number
}

export interface TurnTelemetrySpans {
  /** Normalized to [0, 1] relative to the turn interval. */
  model: TimeSpan[]
  tool: TimeSpan[]
  other: TimeSpan[]
}

export interface TurnTelemetrySnapshot {
  /** Prompt send timestamp (ms). */
  startedAt: number
  /** First body/thought output chunk timestamp (ms); null until one arrives. */
  firstTokenAt: number | null
  /** Turn end timestamp (ms); null while the turn is still running. */
  endedAt: number | null
  /** Time to first token: firstTokenAt - startedAt. */
  ttftMs: number | null
  /** End-to-end elapsed duration (frozen at endedAt once the turn ends). */
  endToEndMs: number
  /** Estimated output tokens (assistant body + thinking chunks). */
  outputTokens: number
  /** Sum of model output segments (ms). */
  modelActiveMs: number
  /** Sum of tool execution segments (ms), unioned across concurrent tools. */
  toolActiveMs: number
  /** max(0, endToEndMs - modelActiveMs - toolActiveMs). */
  otherMs: number
  /** Generation TPS: outputTokens / (modelActiveMs / 1000). */
  modelTps: number | null
  /** End-to-end throughput: outputTokens / (endToEndMs / 1000). */
  endToEndTps: number | null
  spans: TurnTelemetrySpans
  /** Real prompt-cache read tokens reported by the agent; null when unreported. */
  cacheReadTokens?: number | null
  /** Real uncached input tokens reported by the agent; null when unreported. */
  uncachedInputTokens?: number | null
  /**
   * 0..1 cache hit rate computed only from real reported cacheRead /
   * (cacheRead + uncachedInput); null when the underlying agent reports none.
   */
  cacheHitRate?: number | null
}

/**
 * Accumulator carried while a turn runs. Exported so the store bridge can
 * keep per-session drafts; the UI only consumes `TurnTelemetrySnapshot`.
 */
export interface TurnTelemetryState {
  startedAt: number
  firstTokenAt: number | null
  endedAt: number | null
  lastActivityAt: number
  outputTokens: number
  /** Closed absolute-ms spans; the still-open model run lives in `openModelStart`. */
  modelSpans: TimeSpan[]
  /** Closed absolute-ms tool spans; open calls live in `openTools`. */
  toolSpans: TimeSpan[]
  openModelStart: number | null
  /** toolCallId -> start timestamp for tools still running. */
  openTools: Record<string, number>
  /** Real reported cache token counts; null until the agent reports them. */
  cacheReadTokens: number | null
  uncachedInputTokens: number | null
  cacheHitRate: number | null
}

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'cancelled'])

/** True when a tool status ends the tool's active execution. */
export function isTerminalToolStatus(status: string | undefined | null): boolean {
  return Boolean(status && TERMINAL_TOOL_STATUSES.has(status))
}

export function startTurnTelemetry(startedAt: number): TurnTelemetryState {
  return {
    startedAt,
    firstTokenAt: null,
    endedAt: null,
    lastActivityAt: startedAt,
    outputTokens: 0,
    modelSpans: [],
    toolSpans: [],
    openModelStart: null,
    openTools: {},
    cacheReadTokens: null,
    uncachedInputTokens: null,
    cacheHitRate: null
  }
}

function bumpActivity(state: TurnTelemetryState, at: number): number {
  return Number.isFinite(at) && at > state.lastActivityAt ? at : state.lastActivityAt
}

/**
 * Record one streamed assistant/thought chunk. `tokens` may be fractional so
 * streaming callers can accumulate raw estimates without per-chunk rounding.
 */
export function recordTurnModelOutput(
  state: TurnTelemetryState,
  tokens: number,
  at: number
): TurnTelemetryState {
  if (state.endedAt !== null) return state
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(at)) return state
  return {
    ...state,
    firstTokenAt: state.firstTokenAt ?? at,
    lastActivityAt: bumpActivity(state, at),
    outputTokens: state.outputTokens + tokens,
    openModelStart: state.openModelStart ?? at
  }
}

function closeOpenModelSpan(state: TurnTelemetryState, at: number): TurnTelemetryState {
  if (state.openModelStart === null) return state
  const start = state.openModelStart
  const end = Math.max(start, at)
  if (end <= start) {
    return { ...state, openModelStart: null }
  }
  return {
    ...state,
    modelSpans: [...state.modelSpans, { start, end }],
    openModelStart: null
  }
}

/** Record a tool starting (or being dispatched) at `at`. Closes the current model run. */
export function recordTurnToolStart(
  state: TurnTelemetryState,
  toolCallId: string,
  at: number
): TurnTelemetryState {
  if (state.endedAt !== null) return state
  if (!Number.isFinite(at)) return state
  if (toolCallId in state.openTools) {
    return { ...state, lastActivityAt: bumpActivity(state, at) }
  }
  const closed = closeOpenModelSpan(state, at)
  return {
    ...closed,
    lastActivityAt: bumpActivity(closed, at),
    openTools: { ...closed.openTools, [toolCallId]: at }
  }
}

/** Record a tool reaching a terminal status at `at`. */
export function recordTurnToolEnd(
  state: TurnTelemetryState,
  toolCallId: string,
  at: number
): TurnTelemetryState {
  if (state.endedAt !== null) return state
  if (!Number.isFinite(at)) return state
  const start = state.openTools[toolCallId]
  if (start === undefined) {
    return { ...state, lastActivityAt: bumpActivity(state, at) }
  }
  const nextOpen = { ...state.openTools }
  delete nextOpen[toolCallId]
  const end = Math.max(start, at)
  const toolSpans = end > start ? [...state.toolSpans, { start, end }] : state.toolSpans
  return {
    ...state,
    lastActivityAt: bumpActivity(state, at),
    toolSpans,
    openTools: nextOpen
  }
}

/**
 * Record real prompt-cache usage reported by the agent. Missing/invalid data
 * stays null; `cacheHitRate` is derived only from real reported token counts.
 * Allowed after turn end so a usage report arriving with the terminator still
 * lands on the finished snapshot.
 */
export function recordTurnCacheUsage(
  state: TurnTelemetryState,
  input: CacheUsageInput
): TurnTelemetryState {
  const resolved = resolveReportedCacheUsage(input)
  return {
    ...state,
    cacheReadTokens: resolved.cacheReadTokens,
    uncachedInputTokens: resolved.uncachedInputTokens,
    cacheHitRate: resolved.cacheHitRate
  }
}

/**
 * Close the turn at `endedAt`: finish the open model run and any tools still
 * running. Idempotent — a duplicate terminator leaves the first end intact.
 */
export function finishTurnTelemetry(
  state: TurnTelemetryState,
  endedAt: number
): TurnTelemetryState {
  if (state.endedAt !== null) return state
  const end = Math.max(
    state.startedAt,
    Number.isFinite(endedAt) ? endedAt : state.lastActivityAt,
    state.lastActivityAt
  )
  const closedModel = closeOpenModelSpan(state, end)
  let next: TurnTelemetryState = {
    ...closedModel,
    lastActivityAt: end,
    endedAt: end,
    openTools: {}
  }
  for (const start of Object.values(state.openTools)) {
    const toolEnd = Math.max(start, end)
    if (toolEnd > start) {
      next = {
        ...next,
        toolSpans: [...next.toolSpans, { start, end: toolEnd }]
      }
    }
  }
  return next
}

interface RawSpans {
  model: TimeSpan[]
  tool: TimeSpan[]
  other: TimeSpan[]
}

/** Clamp spans to [from, to], drop empty ones, sort and merge overlaps. */
function normalizeRawSpans(spans: readonly TimeSpan[], from: number, to: number): TimeSpan[] {
  const clamped: TimeSpan[] = []
  for (const span of spans) {
    const start = Math.min(to, Math.max(from, span.start))
    const end = Math.min(to, Math.max(from, span.end))
    if (end > start) clamped.push({ start, end })
  }
  clamped.sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: TimeSpan[] = []
  for (const span of clamped) {
    const last = merged[merged.length - 1]
    if (last && span.start <= last.end) {
      if (span.end > last.end) last.end = span.end
    } else {
      merged.push({ ...span })
    }
  }
  return merged
}

function sumSpanDurations(spans: readonly TimeSpan[]): number {
  let total = 0
  for (const span of spans) total += Math.max(0, span.end - span.start)
  return total
}

/** Complement of the covered intervals inside [from, to]. */
function complementSpans(covered: readonly TimeSpan[], from: number, to: number): TimeSpan[] {
  const merged = normalizeRawSpans(covered, from, to)
  const gaps: TimeSpan[] = []
  let cursor = from
  for (const span of merged) {
    if (span.start > cursor) gaps.push({ start: cursor, end: span.start })
    cursor = Math.max(cursor, span.end)
  }
  if (cursor < to) gaps.push({ start: cursor, end: to })
  return gaps
}

function rawSpansFromState(state: TurnTelemetryState, referenceEnd: number): RawSpans {
  const model: TimeSpan[] = [...state.modelSpans]
  if (state.openModelStart !== null) {
    const start = state.openModelStart
    const end = Math.max(start, referenceEnd)
    if (end > start) model.push({ start, end })
  }
  const tool: TimeSpan[] = [...state.toolSpans]
  for (const start of Object.values(state.openTools)) {
    const end = Math.max(start, referenceEnd)
    if (end > start) tool.push({ start, end })
  }
  const from = state.startedAt
  const normalizedModel = normalizeRawSpans(model, from, referenceEnd)
  const normalizedTool = normalizeRawSpans(tool, from, referenceEnd)
  const covered = normalizeRawSpans([...normalizedModel, ...normalizedTool], from, referenceEnd)
  const other = complementSpans(covered, from, referenceEnd)
  return { model: normalizedModel, tool: normalizedTool, other }
}

function normalizeToUnitSpans(
  spans: readonly TimeSpan[],
  startedAt: number,
  duration: number
): TimeSpan[] {
  if (duration <= 0) return []
  const normalized: TimeSpan[] = []
  for (const span of spans) {
    const start = Math.min(1, Math.max(0, (span.start - startedAt) / duration))
    const end = Math.min(1, Math.max(0, (span.end - startedAt) / duration))
    if (end > start) normalized.push({ start, end })
  }
  return normalized
}

/** Derive the UI-facing snapshot (all metrics + normalized spans). */
export function buildTurnTelemetrySnapshot(state: TurnTelemetryState): TurnTelemetrySnapshot {
  const referenceEnd = Math.max(
    state.startedAt,
    state.endedAt ?? Math.max(state.startedAt, state.lastActivityAt)
  )
  const endToEndMs = Math.max(0, referenceEnd - state.startedAt)
  const raw = rawSpansFromState(state, referenceEnd)
  const modelActiveMs = sumSpanDurations(raw.model)
  const toolActiveMs = sumSpanDurations(raw.tool)
  const outputTokens = Math.max(0, Math.round(state.outputTokens))
  const otherMs = Math.max(0, endToEndMs - modelActiveMs - toolActiveMs)
  const modelTps =
    outputTokens > 0 && modelActiveMs > 0 ? outputTokens / (modelActiveMs / 1000) : null
  const endToEndTps = outputTokens > 0 && endToEndMs > 0 ? outputTokens / (endToEndMs / 1000) : null
  return {
    startedAt: state.startedAt,
    firstTokenAt: state.firstTokenAt,
    endedAt: state.endedAt,
    ttftMs: state.firstTokenAt !== null ? Math.max(0, state.firstTokenAt - state.startedAt) : null,
    endToEndMs,
    outputTokens,
    modelActiveMs,
    toolActiveMs,
    otherMs,
    modelTps,
    endToEndTps,
    spans: {
      model: normalizeToUnitSpans(raw.model, state.startedAt, endToEndMs),
      tool: normalizeToUnitSpans(raw.tool, state.startedAt, endToEndMs),
      other: normalizeToUnitSpans(raw.other, state.startedAt, endToEndMs)
    },
    cacheReadTokens: state.cacheReadTokens,
    uncachedInputTokens: state.uncachedInputTokens,
    cacheHitRate: state.cacheHitRate
  }
}
