/**
 * V1.0.3 R4-2 closure regressions: read-side durableSeq decoupling, nested
 * switch-source releasability, and close/delete/reopen generation guards.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => false),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

import type { ChatMessage, ToolCall } from '@/lib/acp-api'
import {
  _clearPayloadCacheForTesting,
  getCachedSessionPayload,
  getHostConfirmedCoverage,
  type SessionPayload,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { _setAcpTransportForTests, type AcpTransport } from '@/lib/acp-transport'
import { mockSessionIndexEntry } from '@/lib/test-utils/acp'
import {
  _flushCoalescedForTesting,
  _installTransportRecoveryForTesting,
  _resetCoalesceForTesting,
  _resetTranscriptBudgetForTesting,
  useAcpStore
} from '@/stores/acp-store'
import { spliceSwitchTranscript } from './helpers'
import { FRESH } from './testkit'
import { isMessageHostConfirmed } from './transcript-releasability'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

function session(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    agentId: 'agent-1',
    cwd: '/work',
    projectId: 'p1',
    status: 'closed' as const,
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

function indexEntry(id: string, logEpoch?: string, lastSeq = 0) {
  return mockSessionIndexEntry({
    id,
    agentId: 'agent-1',
    title: id,
    cwd: '/work',
    projectId: 'p1',
    createdAt: 1,
    lastActivityAt: 2,
    messageCount: 1,
    lastSeq,
    ...(logEpoch ? { logEpoch } : {}),
    status: 'active'
  })
}

function payload(
  id: string,
  messages: ChatMessage[],
  durableSeq: number,
  options: { logEpoch?: string; lastSeq?: number; toolCalls?: ToolCall[] } = {}
): SessionPayload {
  return {
    metadata: {
      ...indexEntry(id, options.logEpoch, options.lastSeq ?? durableSeq),
      durableSeq
    },
    messages,
    ...(options.toolCalls ? { toolCalls: options.toolCalls } : {})
  }
}

function installTransport(overrides: Partial<AcpTransport> = {}) {
  const transport = {
    historyMode: () => 'server',
    hostHistoryMode: () => 'server',
    getSessionPayload: vi.fn(async () => null),
    getSessionPayloadTail: vi.fn(async () => null),
    closeSession: vi.fn(async () => {}),
    deleteAgentSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => true),
    loadSession: vi.fn(async () => ({})),
    spawnAgent: vi.fn(async () => ({ agentId: 'agent-1', capabilities: { loadSession: true } })),
    dispose: () => {},
    ...overrides
  }
  _setAcpTransportForTests(transport as unknown as AcpTransport)
  return transport
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetCoalesceForTesting()
  _resetTranscriptBudgetForTesting()
  _clearPayloadCacheForTesting()
  installTransport()
  useAcpStore.setState(FRESH)
})

describe('V1.0.3 R4-2 closure', () => {
  it('P1-2: snapshot durableSeq confirms durability while watermark stays the dedup frontier', async () => {
    useAcpStore.setState({
      sessions: { s1: session('s1', { status: 'active' }) },
      sessionIndex: [indexEntry('s1', 'epoch-a', 9)],
      messages: { s1: [] },
      activeSessionId: 's1'
    })
    await _installTransportRecoveryForTesting({
      sessionId: 's1',
      watermark: 9,
      headSeq: 9,
      durableSeq: 5,
      logEpoch: 'epoch-a',
      events: [
        {
          sid: 's1',
          seq: 1,
          type: 'user_prompt',
          payload: { sessionId: 's1', turnId: 't1', content: [{ type: 'text', text: 'hi' }] }
        },
        {
          sid: 's1',
          seq: 2,
          type: 'message_chunk',
          payload: {
            agentId: 'agent-1',
            sessionId: 's1',
            role: 'agent',
            content: { type: 'text', text: 'durable' }
          }
        },
        {
          sid: 's1',
          seq: 5,
          type: 'prompt_complete',
          payload: { sessionId: 's1', turnId: 't1' }
        },
        {
          sid: 's1',
          seq: 6,
          type: 'message_chunk',
          payload: {
            agentId: 'agent-1',
            sessionId: 's1',
            role: 'agent',
            content: { type: 'text', text: 'unconfirmed' }
          }
        }
      ]
    } as never)
    const state = useAcpStore.getState()
    const coverage = getHostConfirmedCoverage('s1')
    expect(coverage).toMatchObject({ lastSeq: 5, durableSeq: 5, logEpoch: 'epoch-a' })
    const unconfirmed = state.messages.s1?.find((m) =>
      m.blocks.some((b) => b.type === 'text' && b.text === 'unconfirmed')
    )
    expect(unconfirmed).toBeDefined()
    // seq 6 is in the snapshot but outside durableSeq 5: it is not confirmed.
    expect(isMessageHostConfirmed(state, 's1', unconfirmed!, coverage)).toBe(false)
    expect(useAcpStore.getState().suspendColdSession('s1')).toBe(false)
    // The dedup watermark is still 9: a duplicate live seq 6 is dropped, not doubled.
    const before = state.messages.s1?.length ?? 0
    useAcpStore.getState()._onMessageChunk(
      {
        agentId: 'agent-1',
        sessionId: 's1',
        role: 'agent',
        content: { type: 'text', text: 'replay-duplicate' }
      },
      6
    )
    _flushCoalescedForTesting()
    expect(useAcpStore.getState().messages.s1?.length).toBe(before)
  })

  it('P1-2: payload reads confirm only explicit durableSeq, never lastSeq/max fallbacks', () => {
    const msg6 = message('snapshot:agent:6', 'agent', 'seq six', 6)
    setCachedSessionPayload(
      's1',
      {
        metadata: { ...indexEntry('s1', 'epoch-a', 999), durableSeq: undefined },
        messages: [msg6]
      },
      { hostConfirmed: true }
    )
    // 999 without durableSeq is not proof.
    expect(getHostConfirmedCoverage('s1')).toBeUndefined()
    // durableSeq 5 cannot confirm a seq-6 record either.
    setCachedSessionPayload('s1', payload('s1', [msg6], 5, { lastSeq: 999, logEpoch: 'epoch-a' }), {
      hostConfirmed: true
    })
    const coverage = getHostConfirmedCoverage('s1')
    expect(coverage).toMatchObject({ lastSeq: 5, durableSeq: 5 })
    expect(coverage?.messageIds.has('snapshot:agent:6')).toBe(false)
  })

  it('P0-1(b): nested switch source releasability checks innermost source epoch + durableSeq, not target 99', async () => {
    const sourceMessage = message('a-1', 'user', 'source', 2)
    const sourceTool: ToolCall = {
      toolCallId: 'tool-1',
      title: 'mcp__troupe__bot_send',
      status: 'completed',
      seq: 2
    }
    setCachedSessionPayload(
      'source-a',
      payload('source-a', [sourceMessage], 2, {
        logEpoch: 'epoch-a',
        toolCalls: [sourceTool]
      }),
      { hostConfirmed: true }
    )
    setCachedSessionPayload('source-b', payload('source-b', [], 1, { logEpoch: 'epoch-b' }), {
      hostConfirmed: true
    })
    const own = message('c-own', 'user', 'target', 1)
    setCachedSessionPayload('target-c', payload('target-c', [own], 99, { logEpoch: 'epoch-c' }), {
      hostConfirmed: true
    })
    // A -> B -> C nested splice: the ids carry both hops, the innermost is A.
    const toB = spliceSwitchTranscript(
      'source-a',
      { messages: [sourceMessage], toolCalls: [sourceTool], switches: [] },
      [],
      [],
      []
    )
    const toC = spliceSwitchTranscript(
      'source-b',
      { messages: toB.messages, toolCalls: toB.toolCalls, switches: [] },
      [own],
      [],
      []
    )
    expect(toC.messages.map((m) => m.id)).toContain(
      'switch-splice:source-b:switch-splice:source-a:a-1'
    )
    expect(toC.messages.find((m) => m.id.includes('a-1'))?.hostSeq).toBeUndefined()
    useAcpStore.setState({
      sessions: {
        'source-a': session('source-a', { status: 'closed' }),
        'source-b': session('source-b', { status: 'closed' }),
        'target-c': session('target-c', { status: 'active' })
      },
      sessionIndex: [
        indexEntry('source-a', 'epoch-a', 2),
        indexEntry('source-b', 'epoch-b', 1),
        indexEntry('target-c', 'epoch-c', 99)
      ],
      messages: { 'target-c': toC.messages },
      toolCalls: { 'target-c': toC.toolCalls },
      activeSessionId: 'target-c'
    })
    expect(useAcpStore.getState().suspendColdSession('target-c')).toBe(true)

    // Restore target transcript/released state, then close the SOURCE: release
    // must be refused even though the target still claims seq 99.
    useAcpStore.setState({
      sessions: {
        'source-a': session('source-a', { status: 'closed' }),
        'source-b': session('source-b', { status: 'closed' }),
        'target-c': session('target-c', { status: 'active' })
      },
      messages: { 'target-c': toC.messages },
      toolCalls: { 'target-c': toC.toolCalls }
    })
    await useAcpStore.getState().closeSession('source-a')
    expect(getHostConfirmedCoverage('source-a')).toBeUndefined()
    expect(useAcpStore.getState().suspendColdSession('target-c')).toBe(false)

    // Re-read the source under its old epoch, then bump the source epoch: the
    // stale coverage must not confirm the nested splice any more.
    setCachedSessionPayload(
      'source-a',
      payload('source-a', [sourceMessage], 2, {
        logEpoch: 'epoch-a',
        toolCalls: [sourceTool]
      }),
      { hostConfirmed: true }
    )
    useAcpStore.setState({
      sessions: {
        'source-a': session('source-a', { status: 'closed' }),
        'source-b': session('source-b', { status: 'closed' }),
        'target-c': session('target-c', { status: 'active' })
      },
      sessionIndex: [
        indexEntry('source-a', 'epoch-a2', 2),
        indexEntry('source-b', 'epoch-b', 1),
        indexEntry('target-c', 'epoch-c', 99)
      ],
      messages: { 'target-c': toC.messages },
      toolCalls: { 'target-c': toC.toolCalls }
    })
    expect(useAcpStore.getState().suspendColdSession('target-c')).toBe(false)
  })

  it('P1-6: late tail + non-empty full after close/reopen never resurrects old records', async () => {
    const oldTail = deferred<SessionPayload | null>()
    const oldFull = deferred<SessionPayload | null>()
    const fresh = payload('s1', [message('fresh-1', 'user', 'fresh record', 1)], 1, {
      logEpoch: 'epoch-new'
    })
    const transport = installTransport({
      getSessionPayloadTail: vi.fn().mockReturnValueOnce(oldTail.promise).mockResolvedValue(fresh),
      getSessionPayload: vi.fn(() => oldFull.promise)
    })
    useAcpStore.setState({
      agents: { 'agent-1': { id: 'agent-1', capabilities: { loadSession: true } } },
      agentStatus: { 'agent-1': 'connected' },
      sessions: { s1: session('s1', { status: 'closed', transcriptReleased: true }) },
      sessionIndex: [indexEntry('s1', 'epoch-old', 1)],
      activeSessionId: 's1'
    })
    const hydration = useAcpStore.getState().hydrateColdSession('s1')
    await useAcpStore.getState().closeSession('s1')
    // Reopen the same id as a fresh incarnation with a fresh payload.
    await useAcpStore.getState().openHistorySession('s1')
    expect(useAcpStore.getState().messages.s1?.map((m) => m.id)).toEqual(['fresh-1'])
    // The old hydration's tail arrives late, and a non-empty full answer is
    // available too: neither may overwrite or append old records.
    oldTail.resolve(
      payload('s1', [message('stale-1', 'user', 'old record', 1)], 1, { logEpoch: 'epoch-old' })
    )
    oldFull.resolve(
      payload('s1', [message('stale-2', 'user', 'old full', 1)], 1, { logEpoch: 'epoch-old' })
    )
    await hydration
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(transport.getSessionPayloadTail).toHaveBeenCalled()
    expect(useAcpStore.getState().messages.s1?.map((m) => m.id)).toEqual(['fresh-1'])
    expect(useAcpStore.getState().messages.s1?.some((m) => m.id.startsWith('stale'))).toBe(false)
  })

  it('P1-6: delete invalidates generations before awaiting session/delete', async () => {
    const oldTail = deferred<SessionPayload | null>()
    const oldFull = deferred<SessionPayload | null>()
    const deleteGate = deferred<void>()
    const transport = installTransport({
      getSessionPayloadTail: vi.fn(() => oldTail.promise),
      getSessionPayload: vi.fn(() => oldFull.promise),
      deleteAgentSession: vi.fn(() => deleteGate.promise)
    })
    useAcpStore.setState({
      agents: {
        'agent-1': {
          id: 'agent-1',
          capabilities: { sessionCapabilities: { delete: true } }
        }
      },
      agentStatus: { 'agent-1': 'connected' },
      sessions: { s1: session('s1', { status: 'active', transcriptReleased: true }) },
      sessionIndex: [indexEntry('s1', 'epoch-old', 1)],
      activeSessionId: 's1'
    })
    const hydration = useAcpStore.getState().hydrateColdSession('s1')
    const deleting = useAcpStore.getState().deleteHistorySession('s1')
    // The delete is parked at session/delete; the old hydration's tail now
    // answers null and its full fallback would be non-empty. The generation
    // was invalidated BEFORE the await, so neither may run/install.
    oldTail.resolve(null)
    oldFull.resolve(payload('s1', [message('stale-del', 'user', 'stale', 1)], 1))
    await hydration
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(transport.deleteAgentSession).toHaveBeenCalled()
    expect(useAcpStore.getState().messages.s1).toBeUndefined()
    expect(getCachedSessionPayload('s1')).toBeUndefined()
    deleteGate.resolve()
    await deleting
  })

  it('P1-6: a late tail read after reopen does not overwrite the new transcript', async () => {
    const late = deferred<SessionPayload | null>()
    const transport = installTransport({
      getSessionPayloadTail: vi.fn(() => late.promise)
    })
    useAcpStore.setState({
      sessions: { s1: session('s1', { status: 'closed', transcriptReleased: true }) },
      sessionIndex: [indexEntry('s1', 'epoch-old', 1)],
      activeSessionId: 's1'
    })
    const hydration = useAcpStore.getState().hydrateColdSession('s1')
    await useAcpStore.getState().closeSession('s1')
    const fresh = payload('s1', [message('new-1', 'user', 'new', 1)], 1)
    useAcpStore.setState({
      sessions: { s1: session('s1', { status: 'active' }) },
      messages: { s1: [message('new-1', 'user', 'new', 1)] }
    })
    late.resolve(payload('s1', [message('old-1', 'user', 'old', 1)], 1))
    await hydration
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(transport.getSessionPayloadTail).toHaveBeenCalled()
    expect(useAcpStore.getState().messages.s1?.map((m) => m.id)).toEqual(['new-1'])
  })
})
