/**
 * V1.0.3 P0-1: host-confirmed persistence coverage gates transcript eviction
 * and prefix trimming. No renderer-local index row or stale payload cache may
 * drop the only copy of unconfirmed content.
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
  getCachedSessionPayload,
  patchCachedSessionPayload,
  type SessionPayload,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { getAcpTransport } from '@/lib/acp-transport'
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

function metadata(id: string, messageCount: number, lastSeq?: number) {
  return {
    ...mockSessionIndexEntry({
      id,
      agentId: 'agent-1',
      title: id,
      cwd: '/work',
      projectId: 'p1',
      createdAt: 1,
      lastActivityAt: 2,
      messageCount,
      status: 'active'
    }),
    ...(lastSeq !== undefined ? { lastSeq } : {})
  }
}

function session(id: string, overrides: Partial<AcpState['sessions'][string]> = {}) {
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

function payloadFor(
  id: string,
  messages: ChatMessage[],
  toolCalls?: ToolCall[],
  lastSeq?: number
): SessionPayload {
  return {
    metadata: metadata(id, messages.length, lastSeq),
    messages,
    ...(toolCalls ? { toolCalls } : {})
  }
}

function setTransport(mode: 'server' | 'live_only' | 'tauri_store', hostMode = mode) {
  const transport = getAcpTransport() as unknown as Record<string, unknown>
  transport.historyMode = () => mode
  transport.hostHistoryMode = () => hostMode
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
  useAcpStore.setState(FRESH)
})

describe('V1.0.3 P0-1 host-confirmed persistence coverage', () => {
  it('never evicts or trims the only copy at the 64 MiB default budget in live_only mode', () => {
    setTransport('live_only')
    const sid = 'only-copy'
    const padding = 'x'.repeat(33 * 1024 * 1024)
    const messages = [message('m0', 'user', padding, 1), message('m1', 'agent', padding, 2)]
    useAcpStore.setState({
      sessions: { [sid]: session(sid) },
      sessionIndex: [metadata(sid, messages.length, 2)],
      messages: { [sid]: messages },
      activeSessionId: null
    })
    expect(estimateTranscriptBytes({ messages })).toBeGreaterThan(64 * 1024 * 1024)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.messages[sid]).toHaveLength(2)
    expect(state.sessions[sid]?.transcriptReleased).toBeUndefined()
    expect(state.sessionIndex.some((entry) => entry.id === sid)).toBe(true)
  })

  it('treats desktop tauri_store aliasing with an unavailable/live_only host handshake as non-durable', () => {
    setTransport('tauri_store', 'live_only')
    const sid = 'desktop-degraded'
    const messages = [message('m0', 'user', 'x'.repeat(4000), 1)]
    setCachedSessionPayload(sid, payloadFor(sid, messages, undefined, 1))
    useAcpStore.setState({
      sessions: { [sid]: session(sid, { status: 'closed', deferredWake: true }) },
      sessionIndex: [metadata(sid, 1, 1)],
      messages: { [sid]: messages },
      activeSessionId: null
    })
    _setTranscriptByteBudgetForTesting(10)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.messages[sid]).toHaveLength(1)
    expect(state.sessions[sid]?.transcriptReleased).toBeUndefined()
  })

  it('stale cached payload never trims a newer unconfirmed round or its terminal tool result', () => {
    setTransport('server')
    const sid = 'stale-cache'
    const oldMessages = Array.from({ length: 5 }, (_, i) =>
      message(`old-${i}`, i % 2 === 0 ? 'user' : 'agent', `old ${i} ${'a'.repeat(400)}`, i + 1)
    )
    const oldTool: ToolCall = {
      toolCallId: 'old-tool',
      title: 'old read',
      status: 'completed',
      seq: 2,
      rawInput: { blob: 'o'.repeat(400) }
    }
    setCachedSessionPayload(
      sid,
      payloadFor(sid, oldMessages, [oldTool], 5 /* host watermark = old turn only */)
    )
    const newPrompt = message('turn:new', 'user', `new prompt ${'n'.repeat(400)}`, 100)
    const newReply = message('msg-new', 'agent', `new reply ${'r'.repeat(400)}`, 101)
    const newTool: ToolCall = {
      toolCallId: 'new-tool',
      title: 'new edit',
      status: 'completed',
      seq: 102,
      hostSeq: 102,
      rawInput: { blob: 't'.repeat(400) }
    }
    useAcpStore.setState({
      sessions: { [sid]: session(sid) },
      sessionIndex: [metadata(sid, oldMessages.length, 5)],
      messages: { [sid]: [...oldMessages, newPrompt, newReply] },
      toolCalls: { [sid]: [oldTool, newTool] },
      activeSessionId: null
    })
    _setTranscriptByteBudgetForTesting(1200)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    // The confirmed stale prefix may be trimmed, but never the new round.
    expect(state.messages[sid]?.some((m) => m.id === 'old-0')).toBe(false)
    expect(state.messages[sid]?.some((m) => m.id === 'turn:new')).toBe(true)
    expect(state.messages[sid]?.some((m) => m.id === 'msg-new')).toBe(true)
    expect(state.toolCalls[sid]?.some((c) => c.toolCallId === 'new-tool')).toBe(true)
  })

  it('renderer-local payload cache patches never confirm a new unpersisted reply', () => {
    setTransport('server')
    const sid = 'local-patch'
    const old = [message('old', 'user', 'o'.repeat(500), 1)]
    setCachedSessionPayload(sid, payloadFor(sid, old, undefined, 1))
    const cached = getCachedSessionPayload(sid)
    expect(cached).toBeDefined()
    const reply = message('new-reply', 'agent', 'r'.repeat(500), 2, { hostSeq: 2 })
    patchCachedSessionPayload(sid, {
      ...cached!,
      messages: [...cached!.messages, reply]
    })
    useAcpStore.setState({
      sessions: { [sid]: session(sid) },
      sessionIndex: [metadata(sid, 2, 1)],
      messages: { [sid]: [...old, reply] },
      activeSessionId: null
    })
    _setTranscriptByteBudgetForTesting(10)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.messages[sid]?.some((m) => m.id === 'new-reply')).toBe(true)
  })

  it('keeps a whole session with a pending cross-turn approval/question intact', () => {
    setTransport('server')
    const sid = 'approval-wait'
    const messages = [
      message('old', 'user', 'x'.repeat(3000), 1),
      message('new', 'user', 'y'.repeat(3000), 2)
    ]
    const calls: ToolCall[] = [
      { toolCallId: 'tc-wait', title: 'Write', status: 'completed', seq: 1 }
    ]
    setCachedSessionPayload(sid, payloadFor(sid, messages, calls, 2))
    useAcpStore.setState({
      sessions: { [sid]: session(sid) },
      sessionIndex: [metadata(sid, messages.length, 2)],
      messages: { [sid]: messages },
      toolCalls: { [sid]: calls },
      pendingQuestions: {
        q1: {
          sessionId: sid,
          questionId: 'q1',
          questions: []
        } as unknown as AcpState['pendingQuestions'][string]
      },
      activeSessionId: null
    })
    _setTranscriptByteBudgetForTesting(100)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.messages[sid]).toEqual(messages)
    expect(state.toolCalls[sid]).toEqual(calls)
    expect(state.sessions[sid]?.transcriptReleased).toBeUndefined()
    expect(state.pendingQuestions.q1).toBeDefined()
  })

  it('suspendColdSession refuses live_only and unconfirmed transcripts', () => {
    const sid = 'cold-suspend'
    const confirmed = [message('c0', 'user', 'confirmed', 1)]
    const payload = payloadFor(sid, confirmed, undefined, 1)
    setCachedSessionPayload(sid, payload)

    setTransport('tauri_store', 'live_only')
    useAcpStore.setState({
      sessions: { [sid]: session(sid) },
      sessionIndex: [metadata(sid, 1, 1)],
      messages: { [sid]: confirmed },
      activeSessionId: null
    })
    expect(useAcpStore.getState().suspendColdSession(sid)).toBe(false)
    expect(useAcpStore.getState().messages[sid]).toHaveLength(1)

    setTransport('tauri_store', 'server')
    const unconfirmed = message('turn:live', 'user', 'not persisted', 99)
    useAcpStore.setState({
      messages: { [sid]: [...confirmed, unconfirmed] }
    })
    expect(useAcpStore.getState().suspendColdSession(sid)).toBe(false)
    expect(useAcpStore.getState().messages[sid]).toHaveLength(2)

    useAcpStore.setState({ messages: { [sid]: confirmed } })
    expect(useAcpStore.getState().suspendColdSession(sid)).toBe(true)
    expect(useAcpStore.getState().sessions[sid]?.transcriptReleased).toBe(true)
  })

  it('hydrateColdSession keeps the restore marker when the host returns no history', async () => {
    const sid = 'cold-missing'
    useAcpStore.setState({
      sessions: { [sid]: session(sid, { status: 'closed', transcriptReleased: true }) },
      sessionIndex: [metadata(sid, 1, 1)],
      activeSessionId: null
    })
    await useAcpStore.getState().hydrateColdSession(sid)
    const state = useAcpStore.getState()
    expect(state.sessions[sid]?.transcriptReleased).toBe(true)
    expect(state.restoringChatIds?.[sid]).toBeUndefined()
  })
})
