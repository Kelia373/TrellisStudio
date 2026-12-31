/**
 * Item #268 performance proof: ChatInputBar's context-usage estimation on a
 * synthetic long session (143,000 transcript chars + 100 × 8 KiB tool outputs).
 *
 * Usage (same command, baseline vs branch module):
 *   bun scripts/bench/item-268-context-usage.ts src/renderer/components/chat/context-usage-estimator.ts
 *
 * The script mirrors ChatInputBar's closed-popover work per stream flush:
 * - baseline module: resolveEffectiveSessionUsage + computeContextTokenBreakdown
 *   (the old composer memo pair, both scanning the full transcript every tick);
 * - branch module (exports IncrementalContextUsageEstimator): incremental
 *   update + resolveEffectiveSessionUsage; the breakdown stays lazy until opened.
 */

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const moduleArg = process.argv[2] ?? 'src/renderer/components/chat/context-usage-estimator.ts'
const mod = (await import(pathToFileURL(resolve(moduleArg)).href)) as Record<string, unknown>

type Block = { type: string; text?: string }
type EstimatorMessage = { role: string; blocks?: Block[]; subagentUpdate?: unknown }
type ToolCall = {
  toolCallId: string
  title?: string
  status?: string
  rawInput?: unknown
  rawOutput?: unknown
}

type EstimatorModule = {
  resolveEffectiveSessionUsage: (input: {
    reportedUsage: ReportedUsage | null
    messages: readonly EstimatorMessage[]
    toolCalls?: readonly ToolCall[]
    modelId?: string | null
    now?: number
  }) => EffectiveUsage | null
  computeContextTokenBreakdown: (input: {
    usage?: EffectiveUsage | null
    messages: readonly EstimatorMessage[]
    toolCalls?: readonly ToolCall[]
    modelId?: string | null
  }) => { totalTokens: number }
  IncrementalContextUsageEstimator?: new () => {
    reset(): void
    update(messages: readonly EstimatorMessage[], toolCalls?: readonly ToolCall[]): void
    resolveEffectiveSessionUsage: (input: {
      reportedUsage?: ReportedUsage | null
      modelId?: string | null
      now?: number
    }) => EffectiveUsage | null
    computeContextTokenBreakdown: (input: {
      usage?: EffectiveUsage | null
      modelId?: string | null
    }) => { totalTokens: number }
  }
}

type ReportedUsage = {
  used: number
  size: number
  baselineUsed: number
  updatedAt: number
  source: 'reported'
}
type EffectiveUsage = ReportedUsage & { estimated?: boolean }

const HARNESS = mod as unknown as EstimatorModule
const MODEL_ID = 'claude-sonnet-4-5'
const TICKS = 100
const ROUNDS = 5

const PATTERN = 'Trellis 上下文估算 context usage abcdef 0123456789\n'
const OUTPUT_PATTERN = 'line of tool output 0123456789 abcdef\n'

function repeated(pattern: string, length: number): string {
  const whole = Math.floor(length / pattern.length)
  const rest = length - whole * pattern.length
  return pattern.repeat(whole) + pattern.slice(0, rest)
}

const HISTORY_CHARS = 143_000
const MESSAGE_COUNT = 100
const messages: EstimatorMessage[] = []
let remaining = HISTORY_CHARS
for (let i = 0; i < MESSAGE_COUNT; i += 1) {
  const share = i === MESSAGE_COUNT - 1 ? remaining : Math.floor(remaining / (MESSAGE_COUNT - i))
  const role = i % 2 === 0 ? 'user' : 'agent'
  messages.push({ role, blocks: [{ type: 'text', text: repeated(PATTERN, share) }] })
  remaining -= share
}

const toolCalls: ToolCall[] = Array.from({ length: 100 }, (_, i) => ({
  toolCallId: `tool-${i}`,
  title: 'read_file',
  status: 'completed',
  rawInput: { path: `src/module-${i}.ts` },
  rawOutput: repeated(OUTPUT_PATTERN, 8192)
}))

const reportedUsage: ReportedUsage = {
  used: 82_000,
  size: 200_000,
  baselineUsed: 10_000,
  updatedAt: 1,
  source: 'reported'
}

function tickMessages(prev: EstimatorMessage[], tick: number): EstimatorMessage[] {
  const last = prev[prev.length - 1]
  const block = last.blocks![0]
  const suffix = ` stream ${tick} 追加`
  return [
    ...prev.slice(0, -1),
    {
      ...last,
      blocks: [{ ...block, text: (block.text ?? '') + suffix }]
    }
  ]
}

let sink = 0

function runRound(reported: ReportedUsage | null): {
  ms: number
  finalMessages: EstimatorMessage[]
  finalEffective: EffectiveUsage | null
  incremental: InstanceType<NonNullable<EstimatorModule['IncrementalContextUsageEstimator']>> | null
} {
  const incrementalCtor = HARNESS.IncrementalContextUsageEstimator
  const incremental = incrementalCtor ? new incrementalCtor() : null
  let current = messages
  const start = performance.now()
  for (let tick = 0; tick <= TICKS; tick += 1) {
    if (tick > 0) current = tickMessages(current, tick)
    if (incremental) {
      incremental.update(current, toolCalls)
      const effective = incremental.resolveEffectiveSessionUsage({
        reportedUsage: reported,
        modelId: MODEL_ID,
        now: 1
      })
      sink += effective?.used ?? 0
    } else {
      const effective = HARNESS.resolveEffectiveSessionUsage({
        reportedUsage: reported,
        messages: current,
        toolCalls,
        modelId: MODEL_ID,
        now: 1
      })
      const breakdown = HARNESS.computeContextTokenBreakdown({
        usage: effective,
        messages: current,
        toolCalls,
        modelId: MODEL_ID
      })
      sink += (effective?.used ?? 0) + breakdown.totalTokens
    }
  }
  const ms = performance.now() - start
  const finalEffective = incremental
    ? incremental.resolveEffectiveSessionUsage({
        reportedUsage: reported,
        modelId: MODEL_ID,
        now: 1
      })
    : HARNESS.resolveEffectiveSessionUsage({
        reportedUsage: reported,
        messages: current,
        toolCalls,
        modelId: MODEL_ID,
        now: 1
      })
  return {
    ms,
    finalMessages: current,
    finalEffective,
    incremental
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function measure(reported: ReportedUsage | null): {
  medianMs: number
  minMs: number
  maxMs: number
  perTickMs: number
  equivalence: boolean
} {
  // Warmup (JIT / module caches), outside the reported samples.
  const warm = runRound(reported)
  const finalMessages = warm.finalMessages
  const warmIncremental = warm.incremental
  let equivalence = true
  if (warmIncremental) {
    const baselineEffective = HARNESS.resolveEffectiveSessionUsage({
      reportedUsage: reported,
      messages: finalMessages,
      toolCalls,
      modelId: MODEL_ID,
      now: 1
    })
    const baselineBreakdown = HARNESS.computeContextTokenBreakdown({
      usage: baselineEffective,
      messages: finalMessages,
      toolCalls,
      modelId: MODEL_ID
    })
    const incrementalBreakdown = warmIncremental.computeContextTokenBreakdown({
      usage: warmIncremental.resolveEffectiveSessionUsage({
        reportedUsage: reported,
        modelId: MODEL_ID,
        now: 1
      }),
      modelId: MODEL_ID
    })
    equivalence =
      JSON.stringify(warm.finalEffective) === JSON.stringify(baselineEffective) &&
      JSON.stringify(incrementalBreakdown) === JSON.stringify(baselineBreakdown)
    sink += baselineBreakdown.totalTokens + incrementalBreakdown.totalTokens
  }
  const samples: number[] = []
  for (let round = 0; round < ROUNDS; round += 1) {
    samples.push(runRound(reported).ms)
  }
  return {
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    perTickMs: median(samples) / (TICKS + 1),
    equivalence
  }
}

const mode = HARNESS.IncrementalContextUsageEstimator ? 'after' : 'before'
const estimated = measure(null)
const reported = measure(reportedUsage)
console.log(
  JSON.stringify(
    {
      module: moduleArg,
      mode,
      fixture: {
        transcriptChars: HISTORY_CHARS,
        messages: MESSAGE_COUNT,
        toolCalls: toolCalls.length,
        toolOutputCharsEach: 8192,
        ticks: TICKS,
        rounds: ROUNDS
      },
      scenarios: {
        noReportedUsage: estimated,
        reportedUsage: reported
      },
      sink
    },
    null,
    2
  )
)
