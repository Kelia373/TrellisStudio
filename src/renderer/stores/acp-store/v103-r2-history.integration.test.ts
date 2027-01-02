/**
 * V1.0.3 R2 history safety integration coverage:
 *  - P0-1: single releasability gate (live_only + host-confirmed watermark +
 *    active content protection); failed cold hydration keeps its retry marker.
 *  - P0-2: no host full-payload read without a reclaimable prefix; staggered
 *    over-budget active turns converge instead of alternating host reads.
 *  - P1-1: an active turn's completed ordinary read card is never trimmed, and
 *    tool trimming only releases cards the cached host payload can restore.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }))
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
    loadSessionPayloadTail: vi.fn(async () => null),
    loadSessionPayload: vi.fn(async () => null),
    reloadSessionPayloadFromHost: vi.fn(async () => null)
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
  useWorkspaceStore: { getState: () => ({ addAgentChatTab: vi.fn(), root: null }) }
}))
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))

import type { ChatMessage, ToolCall } from '@/lib/acp-api'
import {
  _clearPayloadCacheForTesting,
  loadSessionPayload,
  loadSessionPayloadTail,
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
  _setPayloadCacheByteBudgetForTesting,
  _setTranscriptByteBudgetForTesting
} from '@/lib/chat-history-budget'
import { mockSessionIndexEntry } from '@/lib/test-utils/acp'
import {
  _resetBackfillForTesting,
  _resetCoalesceForTesting,
  _resetTranscriptBudgetForTesting,
  enforceTranscriptByteBudgetNow,
  useAcpStore
} from '@/stores/acp-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { FRESH, flushTurnEnd } from './testkit'

function setHostMode(mode: 'server' | 'live_only') {
  const transport = createAcpTransport({ force: 'tauri' })
  Object.assign(transport, {
    historyMode: () => (mode === 'server' ? 'tauri_store' : 'live_only'),
    hostHistoryMode: () => mode
  })
  _setAcpTransportForTests(transport as unknown as AcpTransport)
}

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

function session(
  id: string,
  overrides: Partial<ReturnType<typeof useAcpStore.getState>['sessions'][string]> = {}
) {
  return {
    id,
    agentId: 'agent-1',
    cwd: '/work',
    projectId: 'p1',
    status: 'active' as const,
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

function indexEntry(id: string, count = 1) {
  return mockSessionIndexEntry({
    id,
    agentId: 'agent-1',
    title: id,
    cwd: '/work',
    projectId: 'p1',
    createdAt: 1,
    lastActivityAt: 2,
    messageCount: count,
    status: 'active'
  })
}

function payload(id: string, messages: ChatMessage[], toolCalls?: ToolCall[]): SessionPayload {
  const maxSeq = Math.max(
    0,
    ...messages.map((m) => m.hostSeq ?? m.seq ?? 0),
    ...(toolCalls ?? []).map((c) => c.seq ?? 0)
  )
  return {
    metadata: {
      ...indexEntry(id, messages.length),
      lastSeq: maxSeq,
      durableSeq: maxSeq,
      logEpoch: 'epoch-1'
    },
    messages,
    ...(toolCalls ? { toolCalls } : {})
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetCoalesceForTesting()
  _resetBackfillForTesting()
  _resetTranscriptBudgetForTesting()
  _resetChatHistoryBudgetForTesting()
  _clearPayloadCacheForTesting()
  useChatActivityStore.setState({ viewing: [] })
  setHostMode('server')
  useAcpStore.setState(FRESH)
})

describe('V1.0.3 R2 history safety', () => {
  it('P0-1: live_only keeps all four chats through cold suspend and 64 MiB budget pressure', () => {
    setHostMode('live_only')
    const ids = ['s1', 's2', 's3', 's4'] as const
    const sessions: Record<string, ReturnType<typeof session>> = {}
    const messages: Record<string, ChatMessage[]> = {}
    const toolCalls: Record<string, ToolCall[]> = {}
    for (const id of ids) {
      sessions[id] = session(id)
      messages[id] = [
        message(`${id}-u1`, 'user', `prompt ${id} ${'x'.repeat(400)}`, 1),
        message(`${id}-a1`, 'agent', `reply ${id} ${'y'.repeat(400)}`, 2)
      ]
      toolCalls[id] = [{ toolCallId: `${id}-tc`, title: 'read', status: 'completed', seq: 3 }]
    }
    useAcpStore.setState({
      sessions,
      sessionIndex: ids.map((id) => indexEntry(id, 2)),
      messages,
      toolCalls,
      activeSessionId: 's1'
    })

    // Simulate the PaneContent cold tier suspending chats 2-4 and switching
    // back through chat 1.
    for (const id of ids) {
      expect(useAcpStore.getState().suspendColdSession(id)).toBe(false)
    }
    _setTranscriptByteBudgetForTesting(500)
    enforceTranscriptByteBudgetNow()

    const state = useAcpStore.getState()
    for (const id of ids) {
      expect(state.messages[id]?.map((m) => m.id)).toEqual([`${id}-u1`, `${id}-a1`])
      expect(state.messages[id]?.map((m) => m.blocks[0])).toEqual(
        messages[id].map((m) => m.blocks[0])
      )
      expect(state.toolCalls[id]?.map((c) => c.toolCallId)).toEqual([`${id}-tc`])
      expect(state.sessions[id]?.transcriptReleased).toBeUndefined()
    }
    expect(loadSessionPayload).not.toHaveBeenCalled()
  })

  it('P0-1: unconfirmed live content blocks cold suspend and whole-session eviction', () => {
    const live = [
      message('u1', 'user', 'confirmed prompt', 1),
      message('a1', 'agent', `unconfirmed reply ${'z'.repeat(400)}`, 2, {
        hostSeq: undefined
      })
    ]
    setCachedSessionPayload('s1', payload('s1', [live[0]]), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1') },
      sessionIndex: [indexEntry('s1', 1)],
      messages: { s1: live },
      activeSessionId: null
    })

    expect(useAcpStore.getState().suspendColdSession('s1')).toBe(false)
    _setTranscriptByteBudgetForTesting(200)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.sessions.s1?.transcriptReleased).toBeUndefined()
    // The unconfirmed tail is never dropped; the host-confirmed prefix may
    // only be trimmed once the host payload is verified cached.
    expect(state.messages.s1?.map((m) => m.id)).toEqual(['a1'])
  })

  it('P0-1: failed cold hydration keeps transcriptReleased so a later retry restores the chat', async () => {
    const original = [
      message('u1', 'user', 'first prompt', 1),
      message('a1', 'agent', 'first reply', 2)
    ]
    const host = payload('s1', original)
    setCachedSessionPayload('s1', host, { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1') },
      sessionIndex: [indexEntry('s1', 2)],
      messages: { s1: original },
      activeSessionId: null
    })
    expect(useAcpStore.getState().suspendColdSession('s1')).toBe(true)
    expect(useAcpStore.getState().sessions.s1?.transcriptReleased).toBe(true)
    expect(useAcpStore.getState().messages.s1).toBeUndefined()

    vi.mocked(loadSessionPayloadTail).mockResolvedValue(null)
    vi.mocked(loadSessionPayload).mockResolvedValueOnce(null)
    await useAcpStore.getState().hydrateColdSession('s1')
    await flushTurnEnd()
    const failed = useAcpStore.getState()
    expect(failed.sessions.s1?.transcriptReleased).toBe(true)
    expect(failed.messages.s1).toBeUndefined()
    expect(failed.restoringChatIds.s1).toBeUndefined()

    vi.mocked(loadSessionPayload).mockResolvedValueOnce(host)
    await useAcpStore.getState().hydrateColdSession('s1')
    await flushTurnEnd()
    const restored = useAcpStore.getState()
    expect(restored.sessions.s1?.transcriptReleased).toBeUndefined()
    expect(restored.messages.s1?.map((m) => m.id)).toEqual(['u1', 'a1'])
  })

  it('P0-2: two staggered over-budget active turns read the host at most once each', async () => {
    const makeTurn = (id: string) => {
      const messages = [
        message(`${id}-old1`, 'user', `old ${'o'.repeat(1200)}`, 1),
        message(`${id}-old2`, 'agent', `old reply ${'p'.repeat(1200)}`, 2),
        message(`${id}-prompt`, 'user', `active prompt ${id}`, 100),
        message(`${id}-stream`, 'agent', `streaming ${'s'.repeat(4000)}`, 101, {
          streaming: true
        })
      ]
      const activePayload = payload(id, messages)
      activePayload.metadata.lastSeq = 101
      return { messages, activePayload }
    }
    const a = makeTurn('a')
    const b = makeTurn('b')
    useAcpStore.setState({
      sessions: {
        a: session('a', { activeTurn: true, openTurnId: 'turn-a' }),
        b: session('b', { activeTurn: true, openTurnId: 'turn-b' })
      },
      sessionIndex: [indexEntry('a', 4), indexEntry('b', 4)],
      messages: { a: a.messages, b: b.messages },
      activeSessionId: null
    })

    const readA = deferred<SessionPayload | null>()
    const readB = deferred<SessionPayload | null>()
    vi.mocked(loadSessionPayload).mockImplementation((id: string) =>
      id === 'a' ? readA.promise : readB.promise
    )
    _setPayloadCacheByteBudgetForTesting(1)
    _setTranscriptByteBudgetForTesting(5000)

    enforceTranscriptByteBudgetNow()
    expect(loadSessionPayload).toHaveBeenCalledTimes(2)
    expect(
      vi
        .mocked(loadSessionPayload)
        .mock.calls.map(([id]) => id)
        .sort()
    ).toEqual(['a', 'b'])

    // Staggered replies: A resolves first and runs enforcement; B resolves
    // later and evicts A's oversized payload from cache.
    readA.resolve(a.activePayload)
    await flushTurnEnd()
    readB.resolve(b.activePayload)
    await flushTurnEnd()
    // Repeated passes must not oscillate back to full host reads.
    enforceTranscriptByteBudgetNow()
    enforceTranscriptByteBudgetNow()
    await flushTurnEnd()

    expect(loadSessionPayload).toHaveBeenCalledTimes(2)
    const state = useAcpStore.getState()
    expect(state.messages.a?.some((m) => m.id === 'a-prompt')).toBe(true)
    expect(state.messages.b?.some((m) => m.id === 'b-prompt')).toBe(true)
  })

  it('P0-2: a no-progress probe on the same content version is not re-issued', async () => {
    const messages = [
      message('old1', 'user', `old ${'o'.repeat(2000)}`, 200),
      message('prompt', 'user', 'active prompt', 201),
      message('reply', 'agent', `active reply ${'r'.repeat(2000)}`, 202, { streaming: true })
    ]
    useAcpStore.setState({
      sessions: { s1: session('s1', { activeTurn: true, openTurnId: 'turn-1' }) },
      sessionIndex: [indexEntry('s1', 3)],
      messages: { s1: messages },
      activeSessionId: null
    })
    // Host payload confirms nothing (watermark 0): the prefix cannot trim, so
    // no progress is made and the same content version must not re-probe.
    vi.mocked(loadSessionPayload).mockResolvedValue(payload('s1', []))
    _setTranscriptByteBudgetForTesting(1000)
    enforceTranscriptByteBudgetNow()
    await flushTurnEnd()
    expect(loadSessionPayload).toHaveBeenCalledTimes(1)
    enforceTranscriptByteBudgetNow()
    enforceTranscriptByteBudgetNow()
    await flushTurnEnd()
    expect(loadSessionPayload).toHaveBeenCalledTimes(1)
    expect(useAcpStore.getState().messages.s1?.map((m) => m.id)).toEqual([
      'old1',
      'prompt',
      'reply'
    ])
  })

  it('P1-1: active turn keeps its completed ordinary read card while old recoverable cards trim', () => {
    const activeRead: ToolCall = {
      toolCallId: 'active-read',
      title: 'Read active',
      kind: 'read',
      status: 'completed',
      seq: 102,
      rawInput: { blob: 'r'.repeat(300) }
    }
    const oldRead: ToolCall = {
      toolCallId: 'old-read',
      title: 'Read old',
      kind: 'read',
      status: 'completed',
      seq: 2,
      rawInput: { blob: 'o'.repeat(300) }
    }
    const oldMessages = [
      message('old1', 'user', `old ${'x'.repeat(1500)}`, 1),
      message('old2', 'agent', `old reply ${'y'.repeat(1500)}`, 2)
    ]
    const activePrompt = message('prompt', 'user', 'active prompt', 100)
    const activeReply = message('reply', 'agent', `active ${'z'.repeat(500)}`, 101)
    const all = [...oldMessages, activePrompt, activeReply]
    const host = payload('s1', all, [oldRead])
    host.metadata.lastSeq = 101
    setCachedSessionPayload('s1', host, { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1', { activeTurn: true, openTurnId: 'turn-1' }) },
      sessionIndex: [indexEntry('s1', 4)],
      messages: { s1: all },
      toolCalls: { s1: [oldRead, activeRead] },
      activeSessionId: 's1'
    })

    _setTranscriptByteBudgetForTesting(2500)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.messages.s1?.some((m) => m.id === 'old1')).toBe(false)
    expect(state.messages.s1?.some((m) => m.id === 'prompt')).toBe(true)
    expect(state.messages.s1?.some((m) => m.id === 'reply')).toBe(true)
    expect(state.toolCalls.s1?.some((c) => c.toolCallId === 'active-read')).toBe(true)
    expect(state.toolCalls.s1?.some((c) => c.toolCallId === 'old-read')).toBe(false)
  })

  it('P1-1: with untrimmable messages, a completed active read card is never dropped', () => {
    const activeRead: ToolCall = {
      toolCallId: 'active-read',
      title: 'Read active',
      kind: 'read',
      status: 'completed',
      seq: 102
    }
    const messages = [
      message('prompt', 'user', `active prompt ${'x'.repeat(1000)}`, 100),
      message('reply', 'agent', `active reply ${'y'.repeat(1000)}`, 101, { streaming: true })
    ]
    setCachedSessionPayload('s1', payload('s1', messages, [activeRead]), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1', { activeTurn: true, openTurnId: 'turn-1' }) },
      sessionIndex: [indexEntry('s1', 2)],
      messages: { s1: messages },
      toolCalls: { s1: [activeRead] },
      activeSessionId: 's1'
    })
    _setTranscriptByteBudgetForTesting(500)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.messages.s1).toHaveLength(2)
    expect(state.toolCalls.s1?.map((c) => c.toolCallId)).toEqual(['active-read'])
  })
})
