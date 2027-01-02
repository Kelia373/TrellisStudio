/**
 * Item #270: global chat-history byte budget + lossless eviction/refill.
 *
 * Integration coverage across the transcript/session slices, the payload cache
 * and the host history boundary (mocked at the IPC/store edge):
 *  - global budget evicts cold persisted sessions via the #269 released contract;
 *  - unpersisted/unique content (streaming tail, active turn, in-flight tool,
 *    pending approval/question segments) is never evicted or trimmed;
 *  - alternating reads/writes across sessions keep the measured heap bounded;
 *  - switch-back hydration and scroll-up paging refill messages + tool calls
 *    in order, without duplicates or lost block structure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { hostPayloads } = vi.hoisted(() => ({ hostPayloads: new Map<string, unknown>() }))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => false),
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
    loadSessionPayload: vi.fn(
      async (id: string) => actual.getCachedSessionPayload(id) ?? hostPayloads.get(id) ?? null
    ),
    loadSessionPayloadTail: vi.fn(async () => null),
    reloadSessionPayloadFromHost: vi.fn(
      async (id: string) => hostPayloads.get(id) ?? actual.getCachedSessionPayload(id) ?? null
    )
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
  findPaneContainingTab: () => null,
  getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
  useWorkspaceStore: {
    getState: () => ({ addAgentChatTab: vi.fn(), root: null })
  }
}))
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn(async () => ({ success: false })),
      write: vi.fn(),
      writeDebounced: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true }))
    }
  }
})

import type { ChatMessage, ToolCall } from '@/lib/acp-api'
import {
  _clearPayloadCacheForTesting,
  type SessionPayload,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import {
  _setAcpTransportForTests,
  type AcpTransport,
  createAcpTransport
} from '@/lib/acp-transport'
import {
  _resetChatHistoryBudgetForTesting,
  _setTranscriptByteBudgetForTesting,
  estimateTranscriptBytes
} from '@/lib/chat-history-budget'
import { mockSessionIndexEntry } from '@/lib/test-utils/acp'
import {
  _resetBackfillForTesting,
  _resetCoalesceForTesting,
  _resetTranscriptBudgetForTesting,
  type AcpState,
  enforceTranscriptByteBudgetNow,
  useAcpStore
} from '@/stores/acp-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { FRESH } from './testkit'

function message(
  id: string,
  role: ChatMessage['role'],
  text: string,
  seq: number,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    id,
    role,
    blocks: [{ type: 'text', text }],
    streaming: false,
    timestamp: seq,
    seq,
    ...extra
  }
}

function metadata(id: string, messageCount: number, status: 'active' | 'closed' = 'active') {
  return mockSessionIndexEntry({
    id,
    agentId: 'agent-1',
    title: id,
    cwd: '/work',
    projectId: 'p1',
    createdAt: 1,
    lastActivityAt: 2,
    messageCount,
    status
  })
}

function payloadFor(
  id: string,
  messages: ChatMessage[],
  toolCalls?: ToolCall[],
  status: 'active' | 'closed' = 'active'
): SessionPayload {
  const maxSeq = Math.max(
    0,
    ...messages.map((m) => m.hostSeq ?? m.seq ?? 0),
    ...(toolCalls ?? []).map((c) => c.seq ?? 0)
  )
  return {
    metadata: {
      ...metadata(id, messages.length, status),
      lastSeq: maxSeq,
      durableSeq: maxSeq,
      logEpoch: 'epoch-1'
    },
    messages,
    ...(toolCalls ? { toolCalls } : {})
  }
}

function session(
  id: string,
  overrides: Partial<AcpState['sessions'][string]> = {}
): AcpState['sessions'][string] {
  return {
    id,
    agentId: 'agent-1',
    cwd: '/work',
    projectId: 'p1',
    status: 'active',
    title: id,
    activeTurn: false,
    openTurnId: null,
    modes: null,
    models: null,
    configOptions: [],
    lastError: null,
    createdAt: 1,
    ...overrides
  }
}

function measuredTotal(state: AcpState): number {
  const ids = new Set([
    ...Object.keys(state.messages),
    ...Object.keys(state.toolCalls),
    ...Object.keys(state.agentSwitches),
    ...Object.keys(state.plans),
    ...Object.keys(state.commands)
  ])
  let total = 0
  for (const id of ids) {
    total += estimateTranscriptBytes({
      messages: state.messages[id],
      toolCalls: state.toolCalls[id],
      agentSwitches: state.agentSwitches[id],
      plans: state.plans[id],
      commands: state.commands[id]
    })
  }
  return total
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetCoalesceForTesting()
  _resetBackfillForTesting()
  _resetTranscriptBudgetForTesting()
  _resetChatHistoryBudgetForTesting()
  _clearPayloadCacheForTesting()
  hostPayloads.clear()
  useChatActivityStore.setState({ viewing: [] })
  const transport = createAcpTransport({ force: 'tauri' })
  Object.assign(transport, {
    historyMode: () => 'tauri_store',
    hostHistoryMode: () => 'server'
  })
  _setAcpTransportForTests(transport as unknown as AcpTransport)
  useAcpStore.setState(FRESH)
})

describe('Item #270 global transcript byte budget', () => {
  it('evicts cold persisted background sessions first and keeps the viewed chat', () => {
    const big = Array.from({ length: 20 }, (_, i) =>
      message(`bg-${i}`, i % 2 === 0 ? 'user' : 'agent', `bg ${i} ${'x'.repeat(400)}`, i + 1)
    )
    const viewed = [
      message('v-0', 'user', 'viewed prompt', 1),
      message('v-1', 'agent', 'viewed reply', 2)
    ]
    setCachedSessionPayload('bg', payloadFor('bg', big), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { bg: session('bg'), view: session('view') },
      sessionIndex: [metadata('bg', big.length), metadata('view', viewed.length)],
      messages: { bg: big, view: viewed },
      // bg was touched before view -> LRU order picks bg first.
      activeSessionId: 'view'
    })
    const budget = estimateTranscriptBytes({ messages: viewed }) + 50
    expect(measuredTotal(useAcpStore.getState())).toBeGreaterThan(budget)
    _setTranscriptByteBudgetForTesting(budget)
    enforceTranscriptByteBudgetNow()

    const state = useAcpStore.getState()
    expect(state.messages.bg).toBeUndefined()
    expect(state.toolCalls.bg).toBeUndefined()
    expect(state.sessions.bg?.transcriptReleased).toBe(true)
    expect(state.coldSessionSnapshots.bg).toBeDefined()
    expect(state.messages.view).toEqual(viewed)
    expect(measuredTotal(state)).toBeLessThanOrEqual(budget)
  })

  it('never evicts or trims streaming, active-turn, in-flight tool or pending approval content', () => {
    const old = Array.from({ length: 6 }, (_, i) =>
      message(`old-${i}`, i % 2 === 0 ? 'user' : 'agent', `old ${i} ${'x'.repeat(500)}`, i + 1)
    )
    const activePrompt = message('turn:active', 'user', 'current prompt', 100)
    const streamingReply = message('msg-stream', 'agent', `streaming ${'y'.repeat(500)}`, 101, {
      streaming: true
    })
    const oldTool: ToolCall = {
      toolCallId: 'tc-old',
      title: 'read old',
      status: 'completed',
      seq: 2,
      rawInput: { blob: 'x'.repeat(400) }
    }
    const runningTool: ToolCall = {
      toolCallId: 'tc-running',
      title: 'running task',
      status: 'in_progress',
      seq: 102,
      rawInput: { blob: 'y'.repeat(400) }
    }
    const pendingQuestion = [
      message('pending-0', 'user', `pending ${'z'.repeat(800)}`, 1),
      message('pending-1', 'agent', `answer pending`, 2)
    ]
    const fullActive = [...old, activePrompt, streamingReply]
    setCachedSessionPayload('active', payloadFor('active', fullActive, [oldTool, runningTool]), {
      hostConfirmed: true
    })
    useAcpStore.setState({
      sessions: {
        active: session('active', { activeTurn: true, openTurnId: 'turn:active' }),
        pending: session('pending')
      },
      sessionIndex: [
        metadata('active', fullActive.length),
        metadata('pending', pendingQuestion.length)
      ],
      messages: { active: fullActive, pending: pendingQuestion },
      toolCalls: { active: [oldTool, runningTool] },
      pendingQuestions: {
        q1: {
          sessionId: 'pending',
          questionId: 'q1',
          questions: []
        } as unknown as AcpState['pendingQuestions'][string]
      },
      activeSessionId: 'active'
    })
    _setTranscriptByteBudgetForTesting(1200)
    enforceTranscriptByteBudgetNow()

    const state = useAcpStore.getState()
    // Active turn: old persisted prefix trimmed, but the in-flight suffix and
    // non-terminal tool call survive intact.
    expect(state.messages.active?.some((m) => m.id === 'old-0')).toBe(false)
    expect(state.messages.active?.some((m) => m.id === 'turn:active')).toBe(true)
    const streamStored = state.messages.active?.find((m) => m.id === 'msg-stream')
    expect(streamStored?.streaming).toBe(true)
    expect(streamStored?.blocks).toEqual(streamingReply.blocks)
    expect(state.toolCalls.active?.some((c) => c.toolCallId === 'tc-running')).toBe(true)
    // Pending-question session is protected: its whole transcript survives.
    expect(state.messages.pending).toEqual(pendingQuestion)
    expect(state.pendingQuestions.q1).toBeDefined()
  })

  it('keeps a background streaming session intact even when over budget', () => {
    const streaming = [
      message('s-0', 'user', `prompt ${'x'.repeat(400)}`, 1),
      message('s-1', 'agent', `live output ${'y'.repeat(400)}`, 2, { streaming: true })
    ]
    setCachedSessionPayload('stream', payloadFor('stream', streaming), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { stream: session('stream', { activeTurn: true, openTurnId: 'turn-live' }) },
      sessionIndex: [metadata('stream', streaming.length)],
      messages: { stream: streaming }
    })
    _setTranscriptByteBudgetForTesting(200)
    enforceTranscriptByteBudgetNow()

    const state = useAcpStore.getState()
    expect(state.sessions.stream?.transcriptReleased).toBeUndefined()
    expect(state.messages.stream?.map((m) => m.id)).toEqual(['s-0', 's-1'])
    expect(state.messages.stream?.[1].streaming).toBe(true)
  })

  it('bounds global memory across alternating multi-session reads and writes', () => {
    const budget = 8000
    _setTranscriptByteBudgetForTesting(budget)
    const ids = ['s1', 's2', 's3', 's4']
    const sessions: AcpState['sessions'] = {}
    const index = []
    for (const id of ids) {
      sessions[id] = session(id)
      index.push(metadata(id, 0))
    }
    useAcpStore.setState({ sessions, sessionIndex: index })

    for (let cycle = 0; cycle < 16; cycle += 1) {
      const id = ids[cycle % ids.length]
      useChatActivityStore.getState().setViewing([id])
      useAcpStore.setState({ activeSessionId: id })
      const state = useAcpStore.getState()
      const existing = state.messages[id] ?? []
      const next = [
        ...existing,
        message(
          `${id}-m${cycle}`,
          cycle % 2 === 0 ? 'user' : 'agent',
          `cycle ${cycle} ${'x'.repeat(300)}`,
          cycle + 1
        )
      ]
      const payload = payloadFor(id, next)
      hostPayloads.set(id, payload)
      setCachedSessionPayload(id, payload, { hostConfirmed: true })
      useAcpStore.setState({ messages: { ...state.messages, [id]: next } })
      enforceTranscriptByteBudgetNow()
      expect(measuredTotal(useAcpStore.getState())).toBeLessThanOrEqual(budget)
    }
  })

  it('refills an evicted session losslessly on switch-back (hydrateColdSession)', async () => {
    const messages: ChatMessage[] = [
      message('u1', 'user', 'first prompt', 1),
      {
        ...message('a1', 'agent', '', 2),
        blocks: [
          { type: 'text', text: 'reply one' },
          { type: 'text', text: '```termul-plan\n[]\n```' }
        ]
      },
      message('u2', 'user', 'second prompt', 3),
      message('a2', 'agent', 'reply two', 4)
    ]
    const toolCalls: ToolCall[] = [
      {
        toolCallId: 'tc-1',
        title: 'Edit a.ts',
        kind: 'edit',
        status: 'completed',
        seq: 2,
        rawInput: { path: 'a.ts' },
        content: [{ type: 'diff', path: 'a.ts', oldText: 'one', newText: 'two' }]
      },
      {
        toolCallId: 'tc-2',
        title: 'Read b.ts',
        kind: 'read',
        status: 'completed',
        seq: 4
      }
    ]
    // A closed, persisted background session with a full host payload.
    const full = payloadFor('cold', messages, toolCalls, 'closed')
    hostPayloads.set('cold', full)
    setCachedSessionPayload('cold', full, { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { cold: session('cold', { status: 'closed', deferredWake: true }) },
      sessionIndex: [metadata('cold', messages.length, 'closed')],
      messages: { cold: messages },
      toolCalls: { cold: toolCalls },
      activeSessionId: null
    })
    _setTranscriptByteBudgetForTesting(100)
    enforceTranscriptByteBudgetNow()
    const evicted = useAcpStore.getState()
    expect(evicted.messages.cold).toBeUndefined()
    expect(evicted.toolCalls.cold).toBeUndefined()
    expect(evicted.sessions.cold?.transcriptReleased).toBe(true)

    // Budget pressure gone: switching back hydrates from the host payload.
    _resetChatHistoryBudgetForTesting()
    await useAcpStore.getState().hydrateColdSession('cold')
    const restored = useAcpStore.getState()
    expect(restored.sessions.cold?.transcriptReleased).toBeUndefined()
    expect(restored.messages.cold?.map((m) => m.id)).toEqual(messages.map((m) => m.id))
    expect(restored.messages.cold?.[1].blocks).toEqual(messages[1].blocks)
    expect(restored.toolCalls.cold?.map((c) => c.toolCallId)).toEqual(['tc-1', 'tc-2'])
    expect(restored.toolCalls.cold?.[0].content).toEqual(toolCalls[0].content)
    const ids = restored.messages.cold?.map((m) => m.id) ?? []
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('refills trimmed history and old tool calls in order on scroll-up without duplicates', async () => {
    const messages = Array.from({ length: 30 }, (_, i) =>
      message(`m${i}`, i % 2 === 0 ? 'user' : 'agent', `message ${i} ${'x'.repeat(120)}`, i + 1)
    )
    const toolCalls: ToolCall[] = Array.from({ length: 30 }, (_, i) => ({
      toolCallId: `tc${i}`,
      title: `read ${i}`,
      kind: 'read',
      status: 'completed',
      seq: i + 1,
      content: [
        {
          type: 'diff' as const,
          path: `f${i}.ts`,
          oldText: `old-${i}`.repeat(10),
          newText: `new-${i}`.repeat(10)
        }
      ]
    }))
    const full = payloadFor('scroll', messages, toolCalls)
    hostPayloads.set('scroll', full)
    setCachedSessionPayload('scroll', full, { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { scroll: session('scroll') },
      sessionIndex: [metadata('scroll', messages.length)],
      messages: { scroll: messages },
      toolCalls: { scroll: toolCalls },
      activeSessionId: 'scroll'
    })
    const keptMessages = messages.slice(20)
    const keptCalls = toolCalls.slice(20)
    const budget = estimateTranscriptBytes({ messages: keptMessages, toolCalls: keptCalls })
    _setTranscriptByteBudgetForTesting(budget)
    enforceTranscriptByteBudgetNow()
    const trimmed = useAcpStore.getState()
    expect(trimmed.messages.scroll?.map((m) => m.id)).toEqual(keptMessages.map((m) => m.id))
    expect(trimmed.toolCalls.scroll?.map((c) => c.toolCallId)).toEqual(
      keptCalls.map((c) => c.toolCallId)
    )

    await useAcpStore.getState().loadOlderMessages('scroll', 10)
    const onePage = useAcpStore.getState()
    expect(onePage.messages.scroll?.map((m) => m.id)).toEqual(messages.slice(10).map((m) => m.id))
    expect(onePage.toolCalls.scroll?.map((c) => c.toolCallId)).toEqual(
      toolCalls.slice(10).map((c) => c.toolCallId)
    )

    await useAcpStore.getState().loadOlderMessages('scroll', 10)
    const restored = useAcpStore.getState()
    expect(restored.messages.scroll?.map((m) => m.id)).toEqual(messages.map((m) => m.id))
    expect(restored.toolCalls.scroll?.map((c) => c.toolCallId)).toEqual(
      toolCalls.map((c) => c.toolCallId)
    )
    const ids = restored.messages.scroll?.map((m) => m.id) ?? []
    expect(new Set(ids).size).toBe(ids.length)
    expect(restored.toolCalls.scroll?.[0].content).toEqual(toolCalls[0].content)
  })
})
