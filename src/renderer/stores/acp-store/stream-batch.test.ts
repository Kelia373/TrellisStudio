/**
 * Streaming message_chunk batching at the store ingestion boundary:
 * consecutive same-session/role text chunks merge into one pending batch,
 * boundary events flush synchronously in strict order, and the ingestion queue
 * stays bounded even under an unknown-session flood.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/acp-agents-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-agents-persistence')>()
  return {
    ...actual,
    loadAgentConfigs: vi.fn(async () => []),
    saveAgentConfigs: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async () => null),
    loadSessionPayloadTail: vi.fn(async () => null)
  }
})
vi.mock('@/lib/acp-mcp-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-mcp-persistence')>()
  return {
    ...actual,
    loadMcpServers: vi.fn(async () => []),
    saveMcpServers: vi.fn(async () => {})
  }
})
vi.mock('@/stores/workspace-store', () => ({
  agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
  getAllLeafPanes: () => [],
  getAllTreeRoots: () => [],
  findPaneContainingTab: () => null,
  getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
  useWorkspaceStore: {
    subscribe: () => () => {},
    getState: () => ({ addAgentChatTab: vi.fn(), removeTab: vi.fn(), root: null })
  }
}))
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))

import {
  _flushCoalescedForTesting,
  _isCoalescePendingForTesting,
  _pendingEventQueueSizesForTesting,
  _resetCoalesceForTesting,
  useAcpStore
} from '@/stores/acp-store'
import { MAX_COALESCED_UPDATES, MAX_PENDING_CHUNK_BATCHES } from './slices/transcript'
import { FRESH, flushTurnEnd, seedSession } from './testkit'

function pushChunk(sessionId: string, text: string, extra: Record<string, unknown> = {}): void {
  useAcpStore.getState()._onMessageChunk({
    agentId: 'agent-1',
    sessionId,
    role: 'agent',
    content: { type: 'text', text },
    ...extra
  } as never)
}

function messageTexts(sessionId: string): string[] {
  return (useAcpStore.getState().messages[sessionId] ?? []).flatMap((message) =>
    message.blocks.map((block) => block.text ?? '')
  )
}

describe('message_chunk ingestion batching', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetCoalesceForTesting()
    useAcpStore.setState(FRESH)
  })

  afterEach(() => {
    _resetCoalesceForTesting()
  })

  it('merges 50 consecutive chunks and flushes them before tool_call and prompt_complete', async () => {
    seedSession('s1', 'agent-1', true)
    useAcpStore.setState({ activeSessionId: 's1' })
    const chunks = Array.from({ length: 50 }, (_, index) => `[${index}]token `)
    const expected = chunks.join('')

    let subscriberCalls = 0
    const unsubscribe = useAcpStore.subscribe(() => {
      subscriberCalls += 1
    })
    try {
      for (const chunk of chunks) pushChunk('s1', chunk)
      // The whole burst is one merged pending batch and no set() has fired yet.
      expect(subscriberCalls).toBe(0)
      expect(_pendingEventQueueSizesForTesting()).toEqual({
        chunkBatches: 1,
        coalescedUpdates: 0
      })
      expect(_isCoalescePendingForTesting()).toBe(true)

      const messageSeqBeforeTool = (() => {
        useAcpStore.getState()._onToolCall({
          agentId: 'agent-1',
          sessionId: 's1',
          toolCall: { toolCallId: 'tc-1', title: 'Read', status: 'pending' }
        })
        // The tool_call boundary flushes the buffered text synchronously.
        return useAcpStore.getState().messages.s1?.[0]?.seq ?? -1
      })()
      expect(messageTexts('s1')).toEqual([expected])
      expect(subscriberCalls).toBeLessThanOrEqual(2)

      // A chunk after the tool call must open a new bubble below the tool card.
      pushChunk('s1', 'after tool')
      useAcpStore.getState()._onPromptComplete({
        agentId: 'agent-1',
        sessionId: 's1',
        stopReason: 'end_turn'
      })
      await flushTurnEnd()

      const state = useAcpStore.getState()
      expect(messageTexts('s1')).toEqual([expected, 'after tool'])
      expect(state.messages.s1?.[1]?.streaming).toBe(false)
      expect(subscriberCalls).toBeLessThan(50)
      expect(subscriberCalls).toBeLessThanOrEqual(5)

      const toolCall = state.toolCalls.s1?.find((call) => call.toolCallId === 'tc-1')
      expect(toolCall).toBeDefined()
      expect(messageSeqBeforeTool).toBeGreaterThan(0)
      expect(toolCall?.seq).toBeGreaterThan(messageSeqBeforeTool)
      expect(state.messages.s1?.[1]?.seq).toBeGreaterThan(toolCall?.seq ?? 0)
      expect(state.sessions.s1?.activeTurn).toBe(false)
    } finally {
      unsubscribe()
    }
  })

  it('flushes buffered text synchronously on prompt_complete and keeps exact content', async () => {
    seedSession('s1', 'agent-1', true)
    pushChunk('s1', 'zero-')
    pushChunk('s1', 'loss-')
    pushChunk('s1', 'text')
    expect(_pendingEventQueueSizesForTesting().chunkBatches).toBe(1)

    useAcpStore.getState()._onPromptComplete({
      agentId: 'agent-1',
      sessionId: 's1',
      stopReason: 'end_turn'
    })
    expect(_pendingEventQueueSizesForTesting().chunkBatches).toBe(0)
    expect(messageTexts('s1')).toEqual(['zero-loss-text'])
    await flushTurnEnd()
    expect(useAcpStore.getState().messages.s1?.[0]?.streaming).toBe(false)
  })

  it('keeps subagent chunks and host seq order out of the main text batch', () => {
    seedSession('s1', 'agent-1', true)
    useAcpStore.getState()._onToolCall({
      agentId: 'agent-1',
      sessionId: 's1',
      toolCall: { toolCallId: 'd1', status: 'in_progress', title: 'Delegate' }
    })
    _flushCoalescedForTesting()

    pushChunk('s1', 'main-before', { messageId: 'm-main' })
    useAcpStore.getState()._onMessageChunk({
      agentId: 'agent-1',
      sessionId: 's1',
      role: 'agent',
      content: { type: 'text', text: 'child text' },
      parentToolCallId: 'd1'
    })
    pushChunk('s1', 'main-after', { messageId: 'm-main' })
    _flushCoalescedForTesting()

    const state = useAcpStore.getState()
    expect(messageTexts('s1')).toEqual(['main-beforemain-after'])
    const dispatch = state.toolCalls.s1?.find((call) => call.toolCallId === 'd1')
    expect(dispatch?.subagentMessages?.map((message) => message.text)).toEqual(['child text'])
    expect(messageTexts('s1').join('')).not.toContain('child text')
  })

  it('drops unknown-session chunk floods without buffering and bounds the queue for registered sessions', () => {
    seedSession('s1', 'agent-1', true)
    let maxBatches = 0
    let maxUpdates = 0
    for (let index = 0; index < 5000; index++) {
      pushChunk(`ghost-${index % 50}`, `ghost-${index}`)
      const sizes = _pendingEventQueueSizesForTesting()
      maxBatches = Math.max(maxBatches, sizes.chunkBatches)
      maxUpdates = Math.max(maxUpdates, sizes.coalescedUpdates)
    }
    expect(maxBatches).toBe(0)
    expect(maxUpdates).toBe(0)
    expect(useAcpStore.getState().messages['ghost-0']).toBeUndefined()
    expect(_isCoalescePendingForTesting()).toBe(false)

    // Alternating message ids defeat consecutive-run merging: the pending queue
    // must hit its cap and flush synchronously rather than grow without bound.
    for (let index = 0; index < 400; index++) {
      pushChunk('s1', `chunk-${index}`, { messageId: `m-${index % 2}` })
      const sizes = _pendingEventQueueSizesForTesting()
      maxBatches = Math.max(maxBatches, sizes.chunkBatches)
      maxUpdates = Math.max(maxUpdates, sizes.coalescedUpdates)
      expect(sizes.chunkBatches).toBeLessThanOrEqual(MAX_PENDING_CHUNK_BATCHES)
      expect(sizes.coalescedUpdates).toBeLessThanOrEqual(MAX_COALESCED_UPDATES)
    }
    expect(maxBatches).toBeLessThanOrEqual(MAX_PENDING_CHUNK_BATCHES)
    expect(maxUpdates).toBeLessThanOrEqual(MAX_COALESCED_UPDATES)
    _flushCoalescedForTesting()
    expect(_pendingEventQueueSizesForTesting()).toEqual({ chunkBatches: 0, coalescedUpdates: 0 })
  })
})
