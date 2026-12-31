import { describe, expect, it } from 'vitest'
import type { SessionUsage, ToolCall } from '@/lib/acp-api'
import {
  CONTEXT_TOKEN_SEGMENT_KEYS,
  computeCacheHitRate,
  computeContextTokenBreakdown,
  ESTIMATED_BASELINE_TOKENS,
  type EstimatorMessage,
  estimateContentBlocksTokens,
  estimateTextTokens,
  IncrementalContextUsageEstimator,
  inferModelContextWindow,
  resolveEffectiveSessionUsage,
  resolveReportedCacheUsage
} from './context-usage-estimator'

function userMessage(text = 'hello'): EstimatorMessage {
  return { role: 'user', blocks: [{ type: 'text', text }] }
}

function assistantMessage(text: string): EstimatorMessage {
  return { role: 'agent', blocks: [{ type: 'text', text }] }
}

function thoughtMessage(text: string): EstimatorMessage {
  return { role: 'thought', blocks: [{ type: 'text', text }] }
}

function reported(overrides: Partial<SessionUsage> = {}): SessionUsage {
  return {
    used: 50_000,
    size: 200_000,
    baselineUsed: 10_000,
    updatedAt: 1,
    source: 'reported',
    ...overrides
  }
}

function segmentSum(breakdown: ReturnType<typeof computeContextTokenBreakdown>): number {
  return breakdown.segments.reduce((sum, segment) => sum + segment.tokens, 0)
}

describe('estimateTextTokens', () => {
  it('returns 0 for empty/whitespace-free empty text', () => {
    expect(estimateTextTokens('')).toBe(0)
  })

  it('estimates ASCII at ~0.25 token/char and CJK at ~0.67 token/char', () => {
    expect(estimateTextTokens('hello world')).toBe(3) // 11 * 0.25 = 2.75 -> 3
    expect(estimateTextTokens('你好世界')).toBe(3) // 4 * 0.67 = 2.68 -> 3
    expect(estimateTextTokens('你好世界')).toBeGreaterThan(estimateTextTokens('abcd'))
    expect(estimateTextTokens('汉a')).toBe(1) // 0.67 + 0.25 = 0.92 -> 1
  })

  it('charges 1,000 tokens per image/media block', () => {
    expect(estimateContentBlocksTokens([{ type: 'image', data: 'abc' }])).toBe(1_000)
    expect(
      estimateContentBlocksTokens([
        { type: 'text', text: 'abcd' },
        { type: 'image', data: 'a' },
        { type: 'resource', uri: 'file:///x' }
      ])
    ).toBe(2_001)
  })
})

describe('inferModelContextWindow', () => {
  it.each([
    ['gemini-2.5-pro', 1_000_000],
    ['gemini-3-flash', 1_000_000],
    ['deepseek-v4', 1_000_000],
    ['deepseek-flash', 1_000_000],
    ['minimax-m4', 1_000_000],
    ['claude-sonnet-4-5', 200_000],
    ['claude-opus-4-5', 200_000],
    ['gpt-5-codex', 200_000],
    ['o3-mini', 200_000],
    ['minimax-m2.5', 200_000],
    ['minimax-m3', 200_000],
    ['deepseek-chat', 128_000],
    ['gpt-4o-mini', 128_000],
    ['qwen-max', 128_000],
    ['glm-4', 128_000],
    ['command-code-unknown', 128_000],
    [null, 128_000],
    [undefined, 128_000],
    ['', 128_000]
  ])('maps %s to %d', (modelId, expected) => {
    expect(inferModelContextWindow(modelId)).toBe(expected)
  })
})

describe('resolveEffectiveSessionUsage', () => {
  it('keeps a Command Code first report (baseline 0) as real reported usage', () => {
    const firstReport = reported({ used: 12_345, baselineUsed: 0 })
    const usage = resolveEffectiveSessionUsage({
      reportedUsage: firstReport,
      messages: [userMessage('hello'), assistantMessage('hi')]
    })
    expect(usage).toEqual({
      ...firstReport,
      estimated: false,
      cacheReadTokens: null,
      uncachedInputTokens: null,
      cacheHitRate: null
    })
  })

  it('shows a sub-1% reported usage instead of hiding it behind a percent floor', () => {
    const tiny = reported({ used: 600, size: 200_000, baselineUsed: 0 })
    const usage = resolveEffectiveSessionUsage({
      reportedUsage: tiny,
      messages: [userMessage()]
    })
    expect(usage).not.toBeNull()
    expect(usage?.used).toBe(600)
    expect(usage?.estimated).toBe(false)
    expect((usage!.used / usage!.size) * 100).toBeLessThan(1)
  })

  it('falls back to a local estimate with a 4K baseline and inferred window', () => {
    const usage = resolveEffectiveSessionUsage({
      reportedUsage: null,
      messages: [userMessage('帮我检查一下这个文件'), assistantMessage('好的')],
      modelId: 'claude-sonnet-4-5',
      now: 123
    })
    expect(usage).not.toBeNull()
    expect(usage?.estimated).toBe(true)
    expect(usage?.baselineUsed).toBe(ESTIMATED_BASELINE_TOKENS)
    expect(usage?.baselineUsed).toBe(4_000)
    expect(usage?.size).toBe(200_000)
    expect(usage?.used).toBeGreaterThan(4_000)
    expect(usage?.used).toBeLessThanOrEqual(200_000)
    expect(usage?.updatedAt).toBe(123)
  })

  it('defaults the inferred window to 128K for an unknown model', () => {
    const usage = resolveEffectiveSessionUsage({
      reportedUsage: undefined,
      messages: [userMessage('hello')],
      modelId: 'some-future-model',
      now: 1
    })
    expect(usage?.estimated).toBe(true)
    expect(usage?.size).toBe(128_000)
    expect(usage?.baselineUsed).toBe(4_000)
  })

  it('estimates once a real user turn exists even when the report is bootstrap-only', () => {
    const usage = resolveEffectiveSessionUsage({
      reportedUsage: reported({ used: 10_000, baselineUsed: 10_000 }),
      messages: [userMessage('continue')],
      modelId: 'deepseek-chat',
      now: 1
    })
    expect(usage?.estimated).toBe(true)
    expect(usage?.size).toBe(128_000)
    expect(usage?.baselineUsed).toBe(4_000)
  })

  it('stays hidden without a real user message (subagent rows do not count)', () => {
    expect(
      resolveEffectiveSessionUsage({
        reportedUsage: null,
        messages: [{ role: 'assistant' }, { role: 'user', subagentUpdate: { kind: 'progress' } }]
      })
    ).toBeNull()
    expect(
      resolveEffectiveSessionUsage({
        reportedUsage: reported({ used: 10_000, baselineUsed: 10_000 }),
        messages: [{ role: 'assistant' }]
      })
    ).toBeNull()
  })
})

describe('cache hit rate (real reported tokens only)', () => {
  it('computes cacheRead / (cacheRead + uncachedInput) from reported token counts', () => {
    expect(computeCacheHitRate(300, 700)).toBeCloseTo(0.3, 10)
    expect(computeCacheHitRate(0, 500)).toBe(0)
    expect(computeCacheHitRate(500, 0)).toBe(1)
    expect(resolveReportedCacheUsage({ cacheReadTokens: 250, uncachedInputTokens: 750 })).toEqual({
      cacheReadTokens: 250,
      uncachedInputTokens: 750,
      cacheHitRate: 0.25
    })
  })

  it('never fabricates a rate when the underlying report is missing or invalid', () => {
    expect(computeCacheHitRate(undefined, 700)).toBeNull()
    expect(computeCacheHitRate(300, null)).toBeNull()
    expect(computeCacheHitRate(0, 0)).toBeNull()
    expect(computeCacheHitRate(-1, 10)).toBeNull()
    expect(resolveReportedCacheUsage(undefined)).toEqual({
      cacheReadTokens: null,
      uncachedInputTokens: null,
      cacheHitRate: null
    })
    expect(resolveReportedCacheUsage({ cacheReadTokens: 300 })).toEqual({
      cacheReadTokens: 300,
      uncachedInputTokens: null,
      cacheHitRate: null
    })
  })

  it('carries reported cache metrics in session usage, breakdown, and keeps estimates null', () => {
    const reportedUsage = reported({ cacheReadTokens: 400, uncachedInputTokens: 600 })
    const effective = resolveEffectiveSessionUsage({
      reportedUsage,
      messages: [userMessage()]
    })
    expect(effective?.cacheReadTokens).toBe(400)
    expect(effective?.uncachedInputTokens).toBe(600)
    expect(effective?.cacheHitRate).toBeCloseTo(0.4, 10)

    const breakdown = computeContextTokenBreakdown({
      usage: effective!,
      messages: [userMessage()]
    })
    expect(breakdown.cacheReadTokens).toBe(400)
    expect(breakdown.uncachedInputTokens).toBe(600)
    expect(breakdown.cacheHitRate).toBeCloseTo(0.4, 10)

    const estimated = resolveEffectiveSessionUsage({
      reportedUsage: null,
      messages: [userMessage()],
      modelId: 'deepseek-chat'
    })
    expect(estimated?.cacheReadTokens).toBeNull()
    expect(estimated?.uncachedInputTokens).toBeNull()
    expect(estimated?.cacheHitRate).toBeNull()
    const estimatedBreakdown = computeContextTokenBreakdown({
      usage: estimated,
      messages: [userMessage()]
    })
    expect(estimatedBreakdown.cacheReadTokens).toBeNull()
    expect(estimatedBreakdown.uncachedInputTokens).toBeNull()
    expect(estimatedBreakdown.cacheHitRate).toBeNull()
  })
})

describe('computeContextTokenBreakdown', () => {
  const messages: EstimatorMessage[] = [
    userMessage('请帮我看看这段代码'),
    assistantMessage('好的，我先读取文件。'),
    thoughtMessage('思考一下：需要检查类型定义'),
    userMessage('继续'),
    assistantMessage('完成。')
  ]
  const toolCalls: ToolCall[] = [
    {
      toolCallId: 't1',
      title: 'read_file',
      status: 'completed',
      rawInput: { path: 'src/app.ts' },
      rawOutput: 'export const app = 1'
    },
    {
      toolCallId: 't2',
      title: 'edit_file',
      status: 'completed',
      rawInput: { path: 'src/app.ts', diff: '...' },
      rawOutput: { ok: true }
    }
  ]

  it('calibrates systemAndTools so segments sum exactly to a real reported total', () => {
    const usage = reported({ used: 80_000, size: 200_000, baselineUsed: 10_000 })
    const breakdown = computeContextTokenBreakdown({ usage, messages, toolCalls })
    expect(breakdown.estimated).toBe(false)
    expect(breakdown.totalTokens).toBe(80_000)
    expect(breakdown.segments.map((s) => s.key)).toEqual([...CONTEXT_TOKEN_SEGMENT_KEYS])
    expect(segmentSum(breakdown)).toBe(breakdown.totalTokens)

    const system = breakdown.segments.find((s) => s.key === 'systemAndTools')!
    const visibleSum = segmentSum(breakdown) - system.tokens
    expect(system.tokens).toBe(Math.max(0, 80_000 - visibleSum))
    expect(visibleSum).toBeGreaterThan(0)

    const percentSum = breakdown.segments.reduce((sum, segment) => sum + segment.percent, 0)
    expect(percentSum).toBeCloseTo(100, 5)
  })

  it('keeps an exact total even when local visible estimates overshoot a small report', () => {
    const usage = reported({ used: 15, baselineUsed: 0 })
    const breakdown = computeContextTokenBreakdown({ usage, messages, toolCalls })
    expect(breakdown.estimated).toBe(false)
    expect(breakdown.totalTokens).toBe(15)
    expect(segmentSum(breakdown)).toBe(15)
    expect(breakdown.segments.find((s) => s.key === 'systemAndTools')?.tokens).toBe(0)
    expect(breakdown.segments.every((s) => s.tokens >= 0 && Number.isInteger(s.tokens))).toBe(true)
  })

  it('routes injected context and skill metadata into their own segments', () => {
    const usage = reported({ used: 40_000, baselineUsed: 2_000 })
    const breakdown = computeContextTokenBreakdown({
      usage,
      messages: [userMessage('hello')],
      injectedContextTokens: 1_200,
      skillTokens: 800
    })
    expect(breakdown.segments.find((s) => s.key === 'injectedContext')?.tokens).toBe(1_200)
    expect(breakdown.segments.find((s) => s.key === 'skills')?.tokens).toBe(800)
    expect(segmentSum(breakdown)).toBe(40_000)
  })

  it('classifies typed skill/context blocks from the transcript too', () => {
    const breakdown = computeContextTokenBreakdown({
      usage: null,
      messages: [
        {
          role: 'user',
          blocks: [
            { type: 'text', text: 'hello' },
            { type: 'skill', text: 'skill body text here' },
            { type: 'context', text: 'injected context body' }
          ]
        }
      ]
    })
    expect(breakdown.segments.find((s) => s.key === 'skills')?.tokens).toBeGreaterThan(0)
    expect(breakdown.segments.find((s) => s.key === 'injectedContext')?.tokens).toBeGreaterThan(0)
  })

  it('uses the baseline estimate when there is no real report', () => {
    const breakdown = computeContextTokenBreakdown({
      usage: null,
      messages: [userMessage('hello world'), assistantMessage('done')],
      toolCalls: [{ toolCallId: 't1', title: 'search', rawInput: 'find x' }]
    })
    expect(breakdown.estimated).toBe(true)
    expect(breakdown.segments.find((s) => s.key === 'systemAndTools')?.tokens).toBe(
      ESTIMATED_BASELINE_TOKENS
    )
    expect(breakdown.totalTokens).toBe(segmentSum(breakdown))
    expect(breakdown.totalTokens).toBeGreaterThan(ESTIMATED_BASELINE_TOKENS)
    const byKey = Object.fromEntries(breakdown.segments.map((s) => [s.key, s.tokens]))
    expect(byKey.userMessages).toBeGreaterThan(0)
    expect(byKey.assistantReply).toBeGreaterThan(0)
    expect(byKey.toolCalls).toBeGreaterThan(0)
    expect(byKey.injectedContext).toBe(0)
    expect(byKey.skills).toBe(0)
    expect(byKey.systemAndTools).toBe(ESTIMATED_BASELINE_TOKENS)
  })

  it('aligns with an estimated effective usage total and sums exactly', () => {
    const estimatedUsage = resolveEffectiveSessionUsage({
      reportedUsage: null,
      messages,
      toolCalls,
      modelId: 'deepseek-chat',
      now: 1
    })!
    const breakdown = computeContextTokenBreakdown({
      usage: estimatedUsage,
      messages,
      toolCalls,
      modelId: 'deepseek-chat'
    })
    expect(breakdown.estimated).toBe(true)
    expect(breakdown.totalTokens).toBe(estimatedUsage.used)
    expect(segmentSum(breakdown)).toBe(estimatedUsage.used)
    expect(breakdown.segments.find((s) => s.key === 'thinking')?.tokens).toBeGreaterThan(0)
  })

  it('counts media blocks at 1,000 tokens in the visible segment', () => {
    const breakdown = computeContextTokenBreakdown({
      usage: reported({ used: 20_000, baselineUsed: 0 }),
      messages: [
        {
          role: 'user',
          blocks: [
            { type: 'text', text: 'ab' },
            { type: 'image', data: 'base64' }
          ]
        }
      ]
    })
    const userSeg = breakdown.segments.find((s) => s.key === 'userMessages')!
    expect(userSeg.tokens).toBeGreaterThanOrEqual(1_000)
    expect(segmentSum(breakdown)).toBe(20_000)
  })
})

describe('IncrementalContextUsageEstimator', () => {
  function expectExactMatch(
    estimator: IncrementalContextUsageEstimator,
    messages: EstimatorMessage[],
    toolCalls: ToolCall[],
    options: { reportedUsage?: SessionUsage | null; modelId?: string } = {}
  ): void {
    const modelId = options.modelId ?? 'claude-sonnet-4-5'
    const reportedUsage = options.reportedUsage ?? null
    estimator.update(messages, toolCalls)
    const incrementalEffective = estimator.resolveEffectiveSessionUsage({
      reportedUsage,
      modelId,
      now: 42
    })
    const expectedEffective = resolveEffectiveSessionUsage({
      reportedUsage,
      messages,
      toolCalls,
      modelId,
      now: 42
    })
    expect(incrementalEffective).toEqual(expectedEffective)
    const incrementalBreakdown = estimator.computeContextTokenBreakdown({
      usage: incrementalEffective,
      modelId,
      injectedContextTokens: 123,
      skillTokens: 45
    })
    const expectedBreakdown = computeContextTokenBreakdown({
      usage: expectedEffective,
      messages,
      toolCalls,
      modelId,
      injectedContextTokens: 123,
      skillTokens: 45
    })
    expect(incrementalBreakdown).toEqual(expectedBreakdown)
  }

  function codeBlock(language: string, code: string): { type: 'text'; text: string } {
    return { type: 'text', text: `\`\`\`${language}\n${code}\n\`\`\`` }
  }

  it('matches the full-scan estimator across multi-turn text, code, media, skill/context blocks and large tool output', () => {
    const messages: EstimatorMessage[] = [
      userMessage('请帮我检查 src/app.ts 的类型问题'),
      assistantMessage('好的，我先读取文件。'),
      { role: 'thought', blocks: [{ type: 'text', text: '先看导出类型与调用链' }] },
      {
        role: 'agent',
        blocks: [
          { type: 'text', text: '发现一处问题：' },
          codeBlock('ts', 'export const app: number = "x"'),
          { type: 'skill', text: 'skill body 技能内容' },
          { type: 'context', text: 'injected context 注入上下文' }
        ]
      },
      {
        role: 'user',
        subagentUpdate: { kind: 'progress' },
        blocks: [{ type: 'text', text: 'ignored' }]
      },
      {
        role: 'user',
        blocks: [
          { type: 'image', data: 'base64' },
          { type: 'text', text: '截图' }
        ]
      },
      userMessage('继续'),
      assistantMessage('完成。')
    ]
    const toolCalls: ToolCall[] = [
      {
        toolCallId: 't1',
        title: 'read_file',
        status: 'completed',
        rawInput: { path: 'src/app.ts' },
        rawOutput: 'x'.repeat(8192)
      },
      {
        toolCallId: 't2',
        title: 'edit_file',
        status: 'pending',
        rawInput: { path: 'src/app.ts', diff: '...' },
        content: [{ type: 'diff', path: 'src/app.ts', oldText: 'a', newText: 'b' }]
      }
    ]
    const estimator = new IncrementalContextUsageEstimator()
    expectExactMatch(estimator, messages, toolCalls)
    expectExactMatch(estimator, messages, toolCalls, {
      reportedUsage: reported({
        used: 80_000,
        cacheReadTokens: 50_000,
        uncachedInputTokens: 20_000
      })
    })
    expect(
      estimator.resolveEffectiveSessionUsage({
        reportedUsage: reported({ used: 80_000 }),
        modelId: 'claude-sonnet-4-5'
      })?.estimated
    ).toBe(false)
    expect(
      estimator.resolveEffectiveSessionUsage({
        reportedUsage: reported({ used: 80_000 }),
        modelId: 'claude-sonnet-4-5'
      })?.cacheReadTokens
    ).toBeNull()
  })

  it('tracks streaming appends, tail edits, tool pending→completed, truncation, replay and reset without drift', () => {
    const estimator = new IncrementalContextUsageEstimator()
    const tools: ToolCall[] = [
      {
        toolCallId: 't1',
        title: 'run_command',
        status: 'pending',
        rawInput: { command: 'bun test' }
      }
    ]
    const first: EstimatorMessage[] = [
      userMessage('开始'),
      { role: 'agent', blocks: [{ type: 'text', text: 'hello' }] }
    ]
    expectExactMatch(estimator, first, tools)

    // Streaming append into the tail message (object + blocks replaced each tick).
    const streamed = [...first]
    for (const chunk of [' world', ' 你好', ' 世界', ' \n```ts\nconst x = 1\n```']) {
      const last = streamed[streamed.length - 1]
      const lastBlock = last.blocks![last.blocks!.length - 1]
      streamed[streamed.length - 1] = {
        ...last,
        blocks: [
          ...last.blocks!.slice(0, -1),
          { ...lastBlock, text: (lastBlock.text ?? '') + chunk }
        ]
      }
      expectExactMatch(estimator, streamed, tools)
    }

    // Append a new thought + agent tail.
    streamed.push(thoughtMessage('继续思考'))
    expectExactMatch(estimator, streamed, tools)
    streamed.push({ role: 'agent', blocks: [{ type: 'text', text: '' }] })
    expectExactMatch(estimator, streamed, tools)

    // Tool result pending → completed (new tool call object, big output).
    const completedTools: ToolCall[] = [
      {
        ...tools[0],
        status: 'completed',
        rawOutput: 'ok\n'.repeat(4096)
      }
    ]
    expectExactMatch(estimator, streamed, completedTools)

    // Tool output updated in place at the tail.
    const updatedTools: ToolCall[] = [
      { ...completedTools[0], rawOutput: completedTools[0].rawOutput + 'tail' }
    ]
    expectExactMatch(estimator, streamed, updatedTools)

    // Edit a middle message.
    const edited = streamed.map((message, index) =>
      index === 1
        ? { ...message, blocks: [{ type: 'text', text: 'rewritten history 历史' }] }
        : message
    )
    expectExactMatch(estimator, edited, updatedTools)

    // Truncate messages and tools.
    expectExactMatch(estimator, edited.slice(0, 2), updatedTools.slice(0, 0))
    expectExactMatch(estimator, edited.slice(1, 3), updatedTools)

    // Prepend older history (lazy backfill).
    const prepended: EstimatorMessage[] = [
      userMessage('更早的问题 1'),
      assistantMessage('更早的回答 1'),
      ...edited
    ]
    expectExactMatch(estimator, prepended, updatedTools)

    // History replay: completely fresh objects with the same content.
    const replayed = prepended.map((message) => ({
      ...message,
      blocks: message.blocks?.map((block) => ({ ...block }))
    }))
    expectExactMatch(
      estimator,
      replayed,
      updatedTools.map((call) => ({ ...call }))
    )
    // Replay once more with no content change must not double count.
    expectExactMatch(
      estimator,
      replayed.map((message) => ({ ...message, blocks: [...(message.blocks ?? [])] })),
      updatedTools
    )

    // Explicit reset + reload.
    estimator.reset()
    expect(
      estimator.resolveEffectiveSessionUsage({ reportedUsage: null, modelId: null })
    ).toBeNull()
    expectExactMatch(estimator, replayed, updatedTools)
  })

  it('reuses unchanged tool-call serialization on message-only updates', () => {
    let serializations = 0
    const rawOutput = {
      toJSON: () => {
        serializations += 1
        return { output: 'large-ish' }
      }
    }
    const tools: ToolCall[] = [
      { toolCallId: 't1', title: 'read_file', rawInput: { path: 'a.ts' }, rawOutput }
    ]
    const estimator = new IncrementalContextUsageEstimator()
    const messages: EstimatorMessage[] = [userMessage('first')]
    estimator.update(messages, tools)
    expect(estimator.resolveEffectiveSessionUsage({ reportedUsage: null })).not.toBeNull()
    expect(serializations).toBe(1)

    const nextMessages: EstimatorMessage[] = [
      ...messages,
      { role: 'agent', blocks: [{ type: 'text', text: 'reply' }] }
    ]
    estimator.update(nextMessages, tools)
    const effective = estimator.resolveEffectiveSessionUsage({ reportedUsage: null })
    expect(effective).not.toBeNull()
    const breakdown = estimator.computeContextTokenBreakdown({ usage: effective })
    expect(breakdown.totalTokens).toBeGreaterThan(0)
    expect(serializations).toBe(1)

    // A genuinely changed tool output re-serializes only that call.
    const nextTools: ToolCall[] = [
      tools[0],
      {
        toolCallId: 't2',
        title: 'other',
        rawInput: 'x',
        rawOutput: {
          toJSON: () => {
            serializations += 1
            return 'b'
          }
        }
      }
    ]
    estimator.update(nextMessages, nextTools)
    expect(serializations).toBe(2)
    expectExactMatch(estimator, nextMessages, nextTools)
  })
})
