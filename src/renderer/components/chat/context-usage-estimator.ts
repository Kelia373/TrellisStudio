import type { ContentBlock, SessionUsage, ToolCall } from '@/lib/acp-api'
import { shouldShowSessionUsage } from './context-usage-utils'

/**
 * Pure context-window estimation helpers.
 *
 * Two layers:
 * 1. Agent-reported `SessionUsage` (always preferred when displayable/usable).
 * 2. Local transcript estimation for agents that never report usage (or whose
 *    first report is still bootstrap-only).
 *
 * Everything here is deterministic and side-effect free so both the store and
 * the UI can derive the same numbers without touching React.
 */

/** Estimated static prefix (system prompt + tool definitions) when no report exists. */
export const ESTIMATED_BASELINE_TOKENS = 4_000

const DEFAULT_CONTEXT_WINDOW = 128_000
const MEDIA_BLOCK_TOKENS = 1_000
const CJK_TOKENS_PER_CHAR = 0.67
const OTHER_TOKENS_PER_CHAR = 0.25

// CJK ideographs, kana, Hangul, CJK punctuation/full-width forms.
const CJK_CHAR =
  /[\u2e80-\u2fdf\u3000-\u303f\u3040-\u30ff\u3100-\u312f\u3190-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/

const MEDIA_BLOCK_TYPES = new Set(['image', 'audio', 'video', 'media', 'resource', 'resource_link'])
const SKILL_BLOCK_TYPES = new Set(['skill', 'skill_reference', 'skill-reference'])
const INJECTED_CONTEXT_BLOCK_TYPES = new Set(['context', 'injected_context', 'injected-context'])

/** Lightweight estimator input: a chat row (store `ChatMessage` fits structurally). */
export interface EstimatorMessage {
  role: string
  blocks?: readonly ContentBlock[]
  /** Host sub-agent event rows are user-role but never real user turns. */
  subagentUpdate?: unknown
  handoffBoundary?: boolean
}

export interface SessionEstimateInput {
  messages: readonly EstimatorMessage[]
  toolCalls?: readonly ToolCall[]
  modelId?: string | null
  now?: number
  /** Override the static bootstrap prefix (defaults to 4,000). */
  baselineUsed?: number
  /** Known injected-context token metadata (bot/instruction blocks). */
  injectedContextTokens?: number
  /** Known skill-context token metadata. */
  skillTokens?: number
}

export type ContextTokenSegmentKey =
  | 'systemAndTools'
  | 'injectedContext'
  | 'skills'
  | 'userMessages'
  | 'toolCalls'
  | 'thinking'
  | 'assistantReply'

export const CONTEXT_TOKEN_SEGMENT_KEYS: readonly ContextTokenSegmentKey[] = [
  'systemAndTools',
  'injectedContext',
  'skills',
  'userMessages',
  'toolCalls',
  'thinking',
  'assistantReply'
]

export interface ContextTokenSegment {
  key: ContextTokenSegmentKey
  tokens: number
  percent: number
}

export interface ContextTokenBreakdown {
  totalTokens: number
  /** True when the total is locally estimated; false when it is a real report. */
  estimated: boolean
  segments: ContextTokenSegment[]
  /** Real prompt-cache read tokens reported by the agent; null when unreported. */
  cacheReadTokens?: number | null
  /** Real uncached input tokens reported by the agent; null when unreported. */
  uncachedInputTokens?: number | null
  /** 0..1 cache hit rate from real reported cache tokens; null when unreported. */
  cacheHitRate?: number | null
}

export interface CacheUsageInput {
  cacheReadTokens?: number | null
  uncachedInputTokens?: number | null
  cacheHitRate?: number | null
}

export interface ResolvedCacheUsage {
  cacheReadTokens: number | null
  uncachedInputTokens: number | null
  cacheHitRate: number | null
}

export interface ResolveEffectiveSessionUsageInput {
  reportedUsage?: SessionUsage | null
  messages: readonly EstimatorMessage[]
  toolCalls?: readonly ToolCall[]
  modelId?: string | null
  now?: number
}

export interface ComputeContextTokenBreakdownInput {
  /** Effective usage (reported or estimated), as returned by resolveEffectiveSessionUsage. */
  usage?: SessionUsage | null
  messages: readonly EstimatorMessage[]
  toolCalls?: readonly ToolCall[]
  modelId?: string | null
  injectedContextTokens?: number
  skillTokens?: number
  /** Fallback bootstrap prefix when no usage object is supplied. */
  baselineUsed?: number
}

function finiteNonNegative(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * 0..1 cache hit rate from real reported token counts. Returns null unless
 * both cacheRead and uncachedInput are real finite non-negative numbers with
 * a positive denominator — never derived from local estimates.
 */
export function computeCacheHitRate(
  cacheReadTokens?: number | null,
  uncachedInputTokens?: number | null
): number | null {
  if (!finiteNonNegative(cacheReadTokens) || !finiteNonNegative(uncachedInputTokens)) return null
  const total = cacheReadTokens + uncachedInputTokens
  if (total <= 0) return null
  return Math.min(1, Math.max(0, cacheReadTokens / total))
}

/**
 * Normalize cache metrics from an agent report. Any invalid/missing field
 * becomes null; `cacheHitRate` is recomputed from real token counts when
 * possible, otherwise falls back to an explicitly reported valid rate.
 */
export function resolveReportedCacheUsage(
  input: CacheUsageInput | null | undefined
): ResolvedCacheUsage {
  const cacheReadTokens = finiteNonNegative(input?.cacheReadTokens) ? input.cacheReadTokens : null
  const uncachedInputTokens = finiteNonNegative(input?.uncachedInputTokens)
    ? input.uncachedInputTokens
    : null
  const computed = computeCacheHitRate(cacheReadTokens, uncachedInputTokens)
  const reportedRate =
    typeof input?.cacheHitRate === 'number' &&
    Number.isFinite(input.cacheHitRate) &&
    input.cacheHitRate >= 0 &&
    input.cacheHitRate <= 1
      ? input.cacheHitRate
      : null
  return {
    cacheReadTokens,
    uncachedInputTokens,
    cacheHitRate: computed ?? reportedRate
  }
}

function isCjkChar(char: string): boolean {
  return CJK_CHAR.test(char)
}

interface TextCharCounts {
  cjk: number
  other: number
}

function countTextChars(text: string): TextCharCounts {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (isCjkChar(char)) cjk += 1
    else other += 1
  }
  return { cjk, other }
}

function textTokensFromCounts(counts: TextCharCounts): number {
  return counts.cjk * CJK_TOKENS_PER_CHAR + counts.other * OTHER_TOKENS_PER_CHAR
}

/**
 * Character counts for `nextText`, reusing `prev` when `nextText` is an
 * in-place append to `prevText` (the streaming tail case). The resulting
 * counts are identical to a full scan so token estimates stay bit-identical.
 */
function nextTextCounts(
  prev: TextCharCounts | undefined,
  prevText: string | undefined,
  nextText: string
): TextCharCounts {
  if (!nextText) return { cjk: 0, other: 0 }
  if (
    prev &&
    prevText !== undefined &&
    nextText.length > prevText.length &&
    nextText.startsWith(prevText)
  ) {
    const delta = countTextChars(nextText.slice(prevText.length))
    return { cjk: prev.cjk + delta.cjk, other: prev.other + delta.other }
  }
  return countTextChars(nextText)
}

function rawTextTokens(text: string): number {
  if (!text) return 0
  return textTokensFromCounts(countTextChars(text))
}

/**
 * Estimate tokens for plain text without rounding (use this in streaming
 * accumulators so per-chunk rounding does not drift).
 */
export function estimateTextTokensRaw(text: string): number {
  return rawTextTokens(text)
}

/**
 * Lightweight token estimate for a string: CJK ~0.67 token/char, ASCII and
 * other scripts ~0.25 token/char, rounded up so any non-empty text is >= 1.
 */
export function estimateTextTokens(text: string): number {
  const raw = rawTextTokens(text)
  return raw > 0 ? Math.ceil(raw) : 0
}

function skillOrContextKind(block: ContentBlock): 'skill' | 'injected' | null {
  if (SKILL_BLOCK_TYPES.has(block.type)) return 'skill'
  if (INJECTED_CONTEXT_BLOCK_TYPES.has(block.type)) return 'injected'
  return null
}

function rawBlockTokens(block: ContentBlock): number {
  if (block.type === 'text') return rawTextTokens(block.text ?? '')
  const typed = skillOrContextKind(block)
  if (typed && typeof block.text === 'string') return rawTextTokens(block.text)
  // Image / media / resource blocks are charged a flat 1,000 tokens each.
  if (MEDIA_BLOCK_TYPES.has(block.type) || typeof block.text !== 'string') {
    return MEDIA_BLOCK_TOKENS
  }
  return rawTextTokens(block.text)
}

/** Fractional token estimate for a content block. */
export function estimateContentBlockTokensRaw(block: ContentBlock): number {
  return rawBlockTokens(block)
}

/** Fractional token estimate for a list of content blocks. */
export function estimateContentBlocksTokensRaw(
  blocks: readonly ContentBlock[] | undefined
): number {
  if (!blocks || blocks.length === 0) return 0
  let total = 0
  for (const block of blocks) total += rawBlockTokens(block)
  return total
}

/**
 * Integer token estimate for content blocks. Text blocks use the CJK/ASCII
 * per-character estimate; each image/media block costs a flat 1,000 tokens.
 */
export function estimateContentBlocksTokens(blocks: readonly ContentBlock[] | undefined): number {
  const raw = estimateContentBlocksTokensRaw(blocks)
  return raw > 0 ? Math.ceil(raw) : 0
}

const MODEL_CONTEXT_WINDOWS: ReadonlyArray<{ tokens: number; keywords: readonly string[] }> = [
  {
    tokens: 1_000_000,
    keywords: ['gemini-2.5', 'gemini-3', 'deepseek-v4', 'deepseek-flash', 'minimax-m4']
  },
  {
    tokens: 200_000,
    keywords: [
      'claude',
      'sonnet',
      'opus',
      'haiku',
      'gpt-5',
      'codex',
      'o3',
      'o4',
      'minimax-m2',
      'minimax-m3'
    ]
  },
  {
    tokens: 128_000,
    keywords: ['deepseek', 'gpt-4o', 'qwen', 'glm']
  }
]

/** Infer the context window (tokens) for a model id, falling back to 128K. */
export function inferModelContextWindow(modelId?: string | null): number {
  const id = (modelId ?? '').trim().toLowerCase()
  if (!id) return DEFAULT_CONTEXT_WINDOW
  for (const entry of MODEL_CONTEXT_WINDOWS) {
    if (entry.keywords.some((keyword) => id.includes(keyword))) return entry.tokens
  }
  return DEFAULT_CONTEXT_WINDOW
}

function hasRealUserMessage(messages: readonly EstimatorMessage[]): boolean {
  return messages.some((message) => message.role === 'user' && !message.subagentUpdate)
}

function stringifyEstimateValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    const encoded = JSON.stringify(value)
    return typeof encoded === 'string' ? encoded : String(value)
  } catch {
    return String(value)
  }
}

function rawToolCallTokens(call: ToolCall): number {
  const parts = [
    call.title ?? '',
    stringifyEstimateValue(call.rawInput),
    stringifyEstimateValue(call.rawOutput),
    stringifyEstimateValue(call.content)
  ]
  return rawTextTokens(parts.filter((part) => part.length > 0).join('\n'))
}

interface RawVisibleTokenSegments {
  injectedContext: number
  skills: number
  userMessages: number
  toolCalls: number
  thinking: number
  assistantReply: number
}

function rawVisibleSegments(
  messages: readonly EstimatorMessage[],
  toolCalls: readonly ToolCall[] | undefined,
  injectedContextTokens: number | undefined,
  skillTokens: number | undefined
): RawVisibleTokenSegments {
  const raw: RawVisibleTokenSegments = {
    injectedContext: Math.max(0, Number(injectedContextTokens ?? 0) || 0),
    skills: Math.max(0, Number(skillTokens ?? 0) || 0),
    userMessages: 0,
    toolCalls: 0,
    thinking: 0,
    assistantReply: 0
  }
  for (const message of messages) {
    if (message.role === 'user' && message.subagentUpdate) continue
    const blocks = message.blocks ?? []
    for (const block of blocks) {
      const tokens = rawBlockTokens(block)
      const kind = skillOrContextKind(block)
      if (kind === 'skill') {
        raw.skills += tokens
        continue
      }
      if (kind === 'injected') {
        raw.injectedContext += tokens
        continue
      }
      if (message.role === 'user') raw.userMessages += tokens
      else if (message.role === 'thought') raw.thinking += tokens
      else if (message.role === 'agent') raw.assistantReply += tokens
      // Unknown roles are not part of the visible context accounting.
    }
  }
  for (const call of toolCalls ?? []) {
    raw.toolCalls += rawToolCallTokens(call)
  }
  return raw
}

function ceilTokens(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.ceil(value)
}

interface VisibleTokenSegments {
  injectedContext: number
  skills: number
  userMessages: number
  toolCalls: number
  thinking: number
  assistantReply: number
}

function ceilRawVisibleSegments(raw: RawVisibleTokenSegments): VisibleTokenSegments {
  return {
    injectedContext: ceilTokens(raw.injectedContext),
    skills: ceilTokens(raw.skills),
    userMessages: ceilTokens(raw.userMessages),
    toolCalls: ceilTokens(raw.toolCalls),
    thinking: ceilTokens(raw.thinking),
    assistantReply: ceilTokens(raw.assistantReply)
  }
}

function visibleSegments(
  messages: readonly EstimatorMessage[],
  toolCalls: readonly ToolCall[] | undefined,
  injectedContextTokens: number | undefined,
  skillTokens: number | undefined
): VisibleTokenSegments {
  return ceilRawVisibleSegments(
    rawVisibleSegments(messages, toolCalls, injectedContextTokens, skillTokens)
  )
}

const VISIBLE_SEGMENT_KEYS = [
  'injectedContext',
  'skills',
  'userMessages',
  'toolCalls',
  'thinking',
  'assistantReply'
] as const

function sumVisible(segments: VisibleTokenSegments): number {
  let total = 0
  for (const key of VISIBLE_SEGMENT_KEYS) total += segments[key]
  return total
}

/**
 * Scale visible segments down proportionally so their integer sum is exactly
 * `budget`. Used only when the local estimate exceeds a real reported total.
 */
function fitVisibleToBudget(segments: VisibleTokenSegments, budget: number): VisibleTokenSegments {
  const total = sumVisible(segments)
  if (total <= budget) return segments
  const safeBudget = Math.max(0, Math.floor(budget))
  if (total <= 0 || safeBudget <= 0) {
    return {
      injectedContext: 0,
      skills: 0,
      userMessages: 0,
      toolCalls: 0,
      thinking: 0,
      assistantReply: 0
    }
  }
  const scaled: VisibleTokenSegments = {
    injectedContext: 0,
    skills: 0,
    userMessages: 0,
    toolCalls: 0,
    thinking: 0,
    assistantReply: 0
  }
  const fractions: Array<{ key: (typeof VISIBLE_SEGMENT_KEYS)[number]; fraction: number }> = []
  let used = 0
  for (const key of VISIBLE_SEGMENT_KEYS) {
    const exact = (segments[key] * safeBudget) / total
    const base = Math.floor(exact)
    scaled[key] = base
    used += base
    fractions.push({ key, fraction: exact - base })
  }
  let remainder = safeBudget - used
  // Largest-remainder distribution keeps the exact total deterministic.
  fractions.sort((a, b) => b.fraction - a.fraction)
  for (let i = 0; i < fractions.length && remainder > 0; i += 1) {
    scaled[fractions[i].key] += 1
    remainder -= 1
  }
  return scaled
}

function segmentPercent(tokens: number, totalTokens: number): number {
  if (totalTokens <= 0) return 0
  return Math.min(100, Math.max(0, (tokens / totalTokens) * 100))
}

const EMPTY_CACHE_USAGE: ResolvedCacheUsage = {
  cacheReadTokens: null,
  uncachedInputTokens: null,
  cacheHitRate: null
}

function buildBreakdown(
  systemAndTools: number,
  visible: VisibleTokenSegments,
  totalTokens: number,
  estimated: boolean,
  cache: ResolvedCacheUsage
): ContextTokenBreakdown {
  const tokensByKey: Record<ContextTokenSegmentKey, number> = {
    systemAndTools: Math.max(0, Math.round(systemAndTools)),
    injectedContext: visible.injectedContext,
    skills: visible.skills,
    userMessages: visible.userMessages,
    toolCalls: visible.toolCalls,
    thinking: visible.thinking,
    assistantReply: visible.assistantReply
  }
  const segments = CONTEXT_TOKEN_SEGMENT_KEYS.map((key) => ({
    key,
    tokens: tokensByKey[key],
    percent: segmentPercent(tokensByKey[key], totalTokens)
  }))
  return {
    totalTokens,
    estimated,
    segments,
    cacheReadTokens: cache.cacheReadTokens,
    uncachedInputTokens: cache.uncachedInputTokens,
    cacheHitRate: cache.cacheHitRate
  }
}

/**
 * Estimate a full `SessionUsage` from transcript content. `used` includes the
 * static bootstrap prefix (4,000) plus visible content, clamped to the
 * inferred context window.
 */
function estimateSessionUsageFromVisible(
  input: Pick<SessionEstimateInput, 'modelId' | 'now' | 'baselineUsed'>,
  visible: VisibleTokenSegments
): SessionUsage {
  const size = inferModelContextWindow(input.modelId)
  const baselineCandidate =
    typeof input.baselineUsed === 'number' &&
    Number.isFinite(input.baselineUsed) &&
    input.baselineUsed >= 0
      ? Math.round(input.baselineUsed)
      : ESTIMATED_BASELINE_TOKENS
  const used = Math.min(size, baselineCandidate + sumVisible(visible))
  return {
    used,
    size,
    baselineUsed: baselineCandidate,
    updatedAt: input.now ?? Date.now(),
    source: 'reported',
    estimated: true,
    ...EMPTY_CACHE_USAGE
  }
}

export function estimateSessionUsage(input: SessionEstimateInput): SessionUsage {
  const visible = visibleSegments(
    input.messages,
    input.toolCalls,
    input.injectedContextTokens,
    input.skillTokens
  )
  return estimateSessionUsageFromVisible(input, visible)
}

function resolveEffectiveSessionUsageFromVisible(
  input: Pick<ResolveEffectiveSessionUsageInput, 'modelId' | 'now'>,
  getVisible: () => VisibleTokenSegments,
  hasUser: boolean,
  reportedUsage: SessionUsage | null | undefined,
  hasDisplayableReport: boolean
): SessionUsage | null {
  if (hasDisplayableReport && reportedUsage) {
    return { ...reportedUsage, estimated: false, ...resolveReportedCacheUsage(reportedUsage) }
  }
  if (!hasUser) return null
  return estimateSessionUsageFromVisible(
    {
      modelId: input.modelId,
      now: input.now,
      baselineUsed: ESTIMATED_BASELINE_TOKENS
    },
    getVisible()
  )
}

/**
 * Resolve the usage the UI should show:
 * - a displayable agent report wins (`estimated: false`);
 * - otherwise, once the session has a real user turn, fall back to a local
 *   transcript estimate (`estimated: true`, 4K baseline, inferred window);
 * - an empty session with no report stays hidden (`null`).
 */
export function resolveEffectiveSessionUsage(
  input: ResolveEffectiveSessionUsageInput
): SessionUsage | null {
  const reported = shouldShowSessionUsage(input.reportedUsage, input.messages)
  const hasUser = Boolean(reported) || hasRealUserMessage(input.messages)
  return resolveEffectiveSessionUsageFromVisible(
    input,
    () => visibleSegments(input.messages, input.toolCalls, undefined, undefined),
    hasUser,
    reported,
    Boolean(reported)
  )
}

type BreakdownInputScalars = Pick<
  ComputeContextTokenBreakdownInput,
  'usage' | 'modelId' | 'injectedContextTokens' | 'skillTokens' | 'baselineUsed'
>

function computeContextTokenBreakdownFromVisible(
  input: BreakdownInputScalars,
  visible: VisibleTokenSegments
): ContextTokenBreakdown {
  const visibleSum = sumVisible(visible)
  const usage = input.usage
  const isRealReport =
    Boolean(usage) &&
    usage?.estimated !== true &&
    typeof usage?.used === 'number' &&
    Number.isFinite(usage.used) &&
    usage.used > 0

  if (isRealReport && usage) {
    const totalTokens = usage.used
    const fitted = fitVisibleToBudget(visible, totalTokens)
    const systemAndTools = Math.max(0, totalTokens - sumVisible(fitted))
    return buildBreakdown(
      systemAndTools,
      fitted,
      totalTokens,
      false,
      resolveReportedCacheUsage(usage)
    )
  }

  const baselineCandidate =
    typeof input.baselineUsed === 'number' &&
    Number.isFinite(input.baselineUsed) &&
    input.baselineUsed >= 0
      ? Math.round(input.baselineUsed)
      : typeof usage?.baselineUsed === 'number' &&
          Number.isFinite(usage.baselineUsed) &&
          usage.baselineUsed >= 0
        ? Math.round(usage.baselineUsed)
        : ESTIMATED_BASELINE_TOKENS

  // An estimated effective usage already carries a total; keep it exact if it
  // is present, else derive total = baseline + visible.
  if (usage && usage.estimated === true && Number.isFinite(usage.used) && usage.used > 0) {
    const totalTokens = usage.used
    const fitted = fitVisibleToBudget(visible, totalTokens)
    const systemAndTools = Math.max(0, totalTokens - sumVisible(fitted))
    return buildBreakdown(systemAndTools, fitted, totalTokens, true, EMPTY_CACHE_USAGE)
  }

  const totalTokens = baselineCandidate + visibleSum
  return buildBreakdown(baselineCandidate, visible, totalTokens, true, EMPTY_CACHE_USAGE)
}

/**
 * Break the context window into token segments. With a real reported `used`,
 * `systemAndTools` is calibrated as `max(0, reportedUsed - visibleSum)` (and
 * visible segments are scaled down if the estimate overshoots the report), so
 * the returned segment tokens always sum exactly to `totalTokens`.
 */
export function computeContextTokenBreakdown(
  input: ComputeContextTokenBreakdownInput
): ContextTokenBreakdown {
  const visible = visibleSegments(
    input.messages,
    input.toolCalls,
    input.injectedContextTokens,
    input.skillTokens
  )
  return computeContextTokenBreakdownFromVisible(input, visible)
}

// --- Incremental transcript cache -------------------------------------------
//
// The full-scan helpers above remain the rule source of truth. This cache only
// remembers each message block / tool-call field's already-computed token
// contribution so a streaming flush, a tail edit, a tool update, or a truncation
// recomputes just the changed items, then replays the same additions in the
// same order (so the result is bit-identical to the full scan).

type CountedSegment = 'skills' | 'injectedContext' | 'userMessages' | 'thinking' | 'assistantReply'

interface CachedBlockContribution {
  block: ContentBlock
  segment: CountedSegment | null
  tokens: number
  text?: string
  counts?: TextCharCounts
}

interface CachedMessageEntry {
  message: EstimatorMessage
  blocksRef: readonly ContentBlock[] | undefined
  role: string
  subagentUpdate: unknown
  realUser: boolean
  contributions: CachedBlockContribution[]
}

interface ToolFieldCache {
  source: unknown
  text: string
  counts: TextCharCounts
}

interface CachedToolCallEntry {
  call: ToolCall
  tokens: number
  title?: ToolFieldCache
  rawInput?: ToolFieldCache
  rawOutput?: ToolFieldCache
  content?: ToolFieldCache
}

function blockTokenText(block: ContentBlock): string | null {
  if (block.type === 'text') return block.text ?? ''
  const typed = skillOrContextKind(block)
  if (typed && typeof block.text === 'string') return block.text
  if (MEDIA_BLOCK_TYPES.has(block.type) || typeof block.text !== 'string') return null
  return block.text
}

function blockContributionSegment(block: ContentBlock, role: string): CountedSegment | null {
  const kind = skillOrContextKind(block)
  if (kind === 'skill') return 'skills'
  if (kind === 'injected') return 'injectedContext'
  if (role === 'user') return 'userMessages'
  if (role === 'thought') return 'thinking'
  if (role === 'agent') return 'assistantReply'
  return null
}

function buildBlockContribution(
  block: ContentBlock,
  segment: CountedSegment | null,
  prev: CachedBlockContribution | undefined
): CachedBlockContribution {
  if (prev && prev.block === block && prev.segment === segment) return prev
  if (segment === null) return { block, segment, tokens: 0 }
  const text = blockTokenText(block)
  if (text === null) return { block, segment, tokens: MEDIA_BLOCK_TOKENS }
  const counts = nextTextCounts(prev?.counts, prev?.text, text)
  return { block, segment, tokens: textTokensFromCounts(counts), text, counts }
}

function buildMessageEntry(
  message: EstimatorMessage,
  prev: CachedMessageEntry | undefined
): CachedMessageEntry {
  const role = message.role
  const blocks = message.blocks ?? []
  const realUser = role === 'user' && !message.subagentUpdate
  const contributions: CachedBlockContribution[] = []
  if (!(role === 'user' && message.subagentUpdate)) {
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i]
      const segment = blockContributionSegment(block, role)
      contributions.push(buildBlockContribution(block, segment, prev?.contributions[i]))
    }
  }
  return {
    message,
    blocksRef: message.blocks,
    role,
    subagentUpdate: message.subagentUpdate,
    realUser,
    contributions
  }
}

function cachedToolField(
  prev: ToolFieldCache | undefined,
  source: unknown,
  stringify: boolean
): ToolFieldCache {
  if (prev && Object.is(prev.source, source)) return prev
  const text = stringify ? stringifyEstimateValue(source) : typeof source === 'string' ? source : ''
  const counts = nextTextCounts(prev?.counts, prev?.text, text)
  return { source, text, counts }
}

function buildToolCallEntry(
  call: ToolCall,
  prev: CachedToolCallEntry | undefined
): CachedToolCallEntry {
  const title = cachedToolField(prev?.title, call.title ?? '', false)
  const rawInput = cachedToolField(prev?.rawInput, call.rawInput, true)
  const rawOutput = cachedToolField(prev?.rawOutput, call.rawOutput, true)
  const content = cachedToolField(prev?.content, call.content, true)
  const fields = [title, rawInput, rawOutput, content].filter((field) => field.text.length > 0)
  let cjk = 0
  let other = 0
  for (const field of fields) {
    cjk += field.counts.cjk
    other += field.counts.other
  }
  if (fields.length > 1) other += fields.length - 1
  return {
    call,
    tokens: textTokensFromCounts({ cjk, other }),
    title,
    rawInput,
    rawOutput,
    content
  }
}

function messageEntryMatches(entry: CachedMessageEntry, message: EstimatorMessage): boolean {
  return (
    entry.message === message &&
    entry.blocksRef === message.blocks &&
    entry.role === message.role &&
    entry.subagentUpdate === message.subagentUpdate
  )
}

const ESTIMATED_VISIBLE_CACHE_USER_ROW: readonly EstimatorMessage[] = [{ role: 'user' }]
const NO_USER_ROWS: readonly EstimatorMessage[] = []

/**
 * Stateful, incremental counterpart to `resolveEffectiveSessionUsage` +
 * `computeContextTokenBreakdown`. Call `update` whenever the transcript arrays
 * change, then resolve usage and derive the breakdown on demand.
 */
export class IncrementalContextUsageEstimator {
  private messages: CachedMessageEntry[] = []
  private toolCalls: CachedToolCallEntry[] = []

  /** Drop every cached entry (session switch / history replay reset). */
  reset(): void {
    this.messages = []
    this.toolCalls = []
  }

  update(messages: readonly EstimatorMessage[], toolCalls: readonly ToolCall[] | undefined): void {
    this.messages = this.reconcileMessages(messages)
    this.toolCalls = this.reconcileToolCalls(toolCalls ?? [])
  }

  private reconcileMessages(messages: readonly EstimatorMessage[]): CachedMessageEntry[] {
    const old = this.messages
    const oldLen = old.length
    const newLen = messages.length
    let prefix = 0
    while (
      prefix < oldLen &&
      prefix < newLen &&
      messageEntryMatches(old[prefix], messages[prefix])
    ) {
      prefix += 1
    }
    if (prefix === oldLen && prefix === newLen) return old
    let suffix = 0
    while (
      suffix < oldLen - prefix &&
      suffix < newLen - prefix &&
      messageEntryMatches(old[oldLen - 1 - suffix], messages[newLen - 1 - suffix])
    ) {
      suffix += 1
    }
    const next = new Array<CachedMessageEntry>(newLen)
    for (let i = 0; i < prefix; i += 1) next[i] = old[i]
    for (let i = 0; i < suffix; i += 1) {
      next[newLen - 1 - i] = old[oldLen - 1 - i]
    }
    for (let i = prefix; i < newLen - suffix; i += 1) {
      next[i] = buildMessageEntry(messages[i], old[i])
    }
    return next
  }

  private reconcileToolCalls(toolCalls: readonly ToolCall[]): CachedToolCallEntry[] {
    const old = this.toolCalls
    const oldLen = old.length
    const newLen = toolCalls.length
    let prefix = 0
    while (prefix < oldLen && prefix < newLen && old[prefix].call === toolCalls[prefix]) {
      prefix += 1
    }
    if (prefix === oldLen && prefix === newLen) return old
    let suffix = 0
    while (
      suffix < oldLen - prefix &&
      suffix < newLen - prefix &&
      old[oldLen - 1 - suffix].call === toolCalls[newLen - 1 - suffix]
    ) {
      suffix += 1
    }
    const next = new Array<CachedToolCallEntry>(newLen)
    for (let i = 0; i < prefix; i += 1) next[i] = old[i]
    for (let i = 0; i < suffix; i += 1) {
      next[newLen - 1 - i] = old[oldLen - 1 - i]
    }
    for (let i = prefix; i < newLen - suffix; i += 1) {
      next[i] = buildToolCallEntry(toolCalls[i], old[i])
    }
    return next
  }

  private hasRealUser(): boolean {
    for (const entry of this.messages) {
      if (entry.realUser) return true
    }
    return false
  }

  private sumRawVisibleSegments(
    injectedContextTokens: number | undefined,
    skillTokens: number | undefined
  ): RawVisibleTokenSegments {
    const raw: RawVisibleTokenSegments = {
      injectedContext: Math.max(0, Number(injectedContextTokens ?? 0) || 0),
      skills: Math.max(0, Number(skillTokens ?? 0) || 0),
      userMessages: 0,
      toolCalls: 0,
      thinking: 0,
      assistantReply: 0
    }
    for (const entry of this.messages) {
      for (const contribution of entry.contributions) {
        switch (contribution.segment) {
          case 'skills':
            raw.skills += contribution.tokens
            break
          case 'injectedContext':
            raw.injectedContext += contribution.tokens
            break
          case 'userMessages':
            raw.userMessages += contribution.tokens
            break
          case 'thinking':
            raw.thinking += contribution.tokens
            break
          case 'assistantReply':
            raw.assistantReply += contribution.tokens
            break
          default:
            break
        }
      }
    }
    for (const toolCall of this.toolCalls) {
      raw.toolCalls += toolCall.tokens
    }
    return raw
  }

  private visibleSegments(
    injectedContextTokens: number | undefined,
    skillTokens: number | undefined
  ): VisibleTokenSegments {
    return ceilRawVisibleSegments(this.sumRawVisibleSegments(injectedContextTokens, skillTokens))
  }

  resolveEffectiveSessionUsage(
    input: Pick<ResolveEffectiveSessionUsageInput, 'reportedUsage' | 'modelId' | 'now'>
  ): SessionUsage | null {
    const hasUser = this.hasRealUser()
    const reported = shouldShowSessionUsage(
      input.reportedUsage,
      hasUser ? ESTIMATED_VISIBLE_CACHE_USER_ROW : NO_USER_ROWS
    )
    return resolveEffectiveSessionUsageFromVisible(
      input,
      () => this.visibleSegments(undefined, undefined),
      hasUser,
      reported,
      Boolean(reported)
    )
  }

  computeContextTokenBreakdown(input: BreakdownInputScalars): ContextTokenBreakdown {
    const visible = this.visibleSegments(input.injectedContextTokens, input.skillTokens)
    return computeContextTokenBreakdownFromVisible(input, visible)
  }
}
