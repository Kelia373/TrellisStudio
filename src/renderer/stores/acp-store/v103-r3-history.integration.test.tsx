/**
 * V1.0.3 R3 history confirmation, late-reply and tool-card interval coverage.
 *
 * Host/transport is the only mocked boundary: the real persistence module,
 * real ACP store, real workspace store and real ChatTimelineView/
 * ChatMessageList components run together so a late host reply and an
 * unpersisted reply are exercised end to end.
 */

import { act, cleanup, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => false),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))

import { ChatTimelineView } from '@/components/chat/chat-live-sections'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ChatMessage, ToolCall } from '@/lib/acp-api'
import {
  _clearPayloadCacheForTesting,
  getCachedSessionPayload,
  getHostConfirmedCoverage,
  getPinnedSessionPayloadIds,
  loadSessionPayload,
  type SessionPayload,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { _setAcpTransportForTests, type AcpTransport } from '@/lib/acp-transport'
import {
  _resetChatHistoryBudgetForTesting,
  _setTranscriptByteBudgetForTesting
} from '@/lib/chat-history-budget'
import { mockSessionIndexEntry } from '@/lib/test-utils/acp'
import {
  _flushCoalescedForTesting,
  _resetBackfillForTesting,
  _resetCoalesceForTesting,
  _resetTranscriptBudgetForTesting,
  enforceTranscriptByteBudgetNow,
  useAcpStore
} from '@/stores/acp-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { FRESH } from './testkit'

function ChatView({
  sessionId,
  isVisible
}: {
  sessionId: string
  isVisible: boolean
}): JSX.Element {
  return (
    <TooltipProvider>
      <ChatTimelineView
        sessionId={sessionId}
        isVisible={isVisible}
        worktreeProgressId={null}
        showRunningIndicator={false}
      />
    </TooltipProvider>
  )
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

function installHostTransport(overrides: Partial<AcpTransport> = {}) {
  const transport = {
    historyMode: () => 'server',
    hostHistoryMode: () => 'server',
    getSessionPayload: vi.fn(async () => null),
    getSessionPayloadTail: vi.fn(async () => null),
    dispose: () => {},
    ...overrides
  }
  _setAcpTransportForTests(transport as unknown as AcpTransport)
  return transport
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

function indexEntry(id: string, count: number) {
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

function payload(
  id: string,
  messages: ChatMessage[],
  lastSeq: number,
  toolCalls?: ToolCall[]
): SessionPayload {
  return {
    metadata: {
      ...indexEntry(id, messages.length),
      lastSeq,
      durableSeq: lastSeq,
      logEpoch: 'epoch-r3'
    },
    messages,
    ...(toolCalls ? { toolCalls } : {})
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetCoalesceForTesting()
  _resetBackfillForTesting()
  _resetTranscriptBudgetForTesting()
  _resetChatHistoryBudgetForTesting()
  _clearPayloadCacheForTesting()
  useChatActivityStore.setState({ viewing: [] })
  installHostTransport()
  useAcpStore.setState(FRESH)
})

afterEach(() => {
  cleanup()
  _flushCoalescedForTesting()
})

describe('V1.0.3 R3 host confirmation and history safety', () => {
  it('P0-1: an unpersisted live reply is never host-confirmed by broadcast event seq or local seq', () => {
    const user = message('u1', 'user', 'confirmed prompt', 1)
    setCachedSessionPayload('s1', payload('s1', [user], 1), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1'), s2: session('s2') },
      sessionIndex: [indexEntry('s1', 1), indexEntry('s2', 0)],
      messages: { s1: [user], s2: [] },
      activeSessionId: 's1'
    })

    // Live chunks arrive with a host envelope seq that was NOT proven durable
    // (e.g. the host writer rejected the record). No coverage/confirmation
    // may advance from the broadcast event number.
    useAcpStore.getState()._onMessageChunk(
      {
        agentId: 'agent-1',
        sessionId: 's1',
        role: 'agent',
        content: { type: 'text', text: 'unpersisted reply' },
        messageId: 'reply-1'
      },
      5
    )
    _flushCoalescedForTesting()
    expect(getHostConfirmedCoverage('s1')?.lastSeq).toBe(1)

    // A trailing local-seq-only bubble (no hostSeq, not in the host payload)
    // must not pass the release gate via the local renderer counter either.
    const live = useAcpStore.getState().messages.s1 ?? []
    const reply = live.find((m) => m.messageId === 'reply-1')
    expect(reply).toBeDefined()
    expect(reply?.hostSeq).toBe(5)
    const localOnly = message('local-only', 'agent', 'local seq reply', 3, {
      hostSeq: undefined
    })
    useAcpStore.setState({
      messages: {
        s1: [live[0], ...live.slice(1).map((m) => ({ ...m, streaming: false })), localOnly]
      }
    })

    // Cold suspend cannot release the unconfirmed content.
    expect(useAcpStore.getState().suspendColdSession('s1')).toBe(false)

    // Budget pressure (with the other chat viewed) still keeps the reply.
    useAcpStore.setState({ activeSessionId: 's2' })
    _setTranscriptByteBudgetForTesting(120)
    enforceTranscriptByteBudgetNow()
    const after = useAcpStore.getState()
    expect(after.messages.s1?.some((m) => m.messageId === 'reply-1')).toBe(true)
    expect(after.messages.s1?.some((m) => m.id === 'local-only')).toBe(true)
    expect(after.sessions.s1?.transcriptReleased).toBeUndefined()
  })

  it('P0-1: host confirmation only advances on a same-log-epoch payload read-back', () => {
    const first = message('m1', 'user', 'one', 1)
    setCachedSessionPayload(
      's1',
      {
        ...payload('s1', [first], 5),
        metadata: { ...payload('s1', [first], 5).metadata, logEpoch: 'epoch-a' }
      },
      { hostConfirmed: true }
    )
    expect(getHostConfirmedCoverage('s1')).toMatchObject({ lastSeq: 5, logEpoch: 'epoch-a' })
    expect(getHostConfirmedCoverage('s1')?.messageIds.has('m1')).toBe(true)

    // A different log incarnation replaces the watermark/ids instead of
    // letting an old epoch's coverage confirm the new session log.
    const second = message('m2', 'agent', 'two', 2)
    setCachedSessionPayload(
      's1',
      {
        ...payload('s1', [second], 2),
        metadata: { ...payload('s1', [second], 2).metadata, logEpoch: 'epoch-b' }
      },
      { hostConfirmed: true }
    )
    const coverage = getHostConfirmedCoverage('s1')
    expect(coverage).toMatchObject({ lastSeq: 2, logEpoch: 'epoch-b' })
    expect(coverage?.messageIds.has('m1')).toBe(false)
    expect(coverage?.messageIds.has('m2')).toBe(true)
  })

  it('P0-1: a local payload-cache update does not count as host confirmation', () => {
    const confirmed = message('u1', 'user', 'host confirmed', 1)
    setCachedSessionPayload('s1', payload('s1', [confirmed], 1), { hostConfirmed: true })
    const local = message('local-agent', 'agent', 'locally merged reply', 99, { hostSeq: 99 })
    setCachedSessionPayload('s1', payload('s1', [confirmed, local], 99), { hostConfirmed: false })
    const coverage = getHostConfirmedCoverage('s1')
    expect(coverage?.lastSeq).toBe(1)
    expect(coverage?.messageIds.has('local-agent')).toBe(false)
  })

  it('P0-1: unpersisted reply survives multi-component chat switches and budget pressure', () => {
    const user = message('u1', 'user', 'confirmed prompt', 1)
    setCachedSessionPayload('s1', payload('s1', [user], 1), { hostConfirmed: true })
    const s2Message = message('s2-u1', 'user', `other chat ${'o'.repeat(600)}`, 1)
    setCachedSessionPayload('s2', payload('s2', [s2Message], 1), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1'), s2: session('s2') },
      sessionIndex: [indexEntry('s1', 2), indexEntry('s2', 1)],
      messages: { s1: [user], s2: [s2Message] },
      activeSessionId: 's1'
    })
    useAcpStore.getState()._onMessageChunk(
      {
        agentId: 'agent-1',
        sessionId: 's1',
        role: 'agent',
        content: { type: 'text', text: 'unpersisted final answer' },
        messageId: 'reply-1'
      },
      5
    )
    _flushCoalescedForTesting()
    useAcpStore.setState((s) => ({
      messages: {
        ...s.messages,
        s1: (s.messages.s1 ?? []).map((m) => ({ ...m, streaming: false }))
      }
    }))

    const view = render(
      <>
        <div data-testid="probe-s1">
          <ChatView sessionId="s1" isVisible />
        </div>
        <div data-testid="probe-s2">
          <ChatView sessionId="s2" isVisible={false} />
        </div>
      </>
    )
    expect(screen.getByTestId('probe-s1')).toHaveTextContent('unpersisted final answer')

    // Switch away: s2 is viewed, budget pressure applies. The unpersisted
    // s1 reply must stay intact in memory and restore when switching back.
    act(() => {
      useAcpStore.setState({ activeSessionId: 's2' })
      _setTranscriptByteBudgetForTesting(250)
      enforceTranscriptByteBudgetNow()
    })
    expect(useAcpStore.getState().messages.s1?.some((m) => m.messageId === 'reply-1')).toBe(true)
    view.rerender(
      <>
        <div data-testid="probe-s1">
          <ChatView sessionId="s1" isVisible />
        </div>
        <div data-testid="probe-s2">
          <ChatView sessionId="s2" isVisible={false} />
        </div>
      </>
    )
    expect(screen.getByTestId('probe-s1')).toHaveTextContent('unpersisted final answer')
  })

  it('P1-1: a page-head-only chat keeps its completed Bot tool card under budget pressure', () => {
    const prompt = message('u1', 'user', `run the bot ${'p'.repeat(800)}`, 1)
    const botTool: ToolCall = {
      toolCallId: 'bot-send',
      title: 'mcp__troupe__bot_send',
      status: 'completed',
      seq: 2,
      rawInput: JSON.stringify({
        to_bot_slug: 'dev',
        msg_type: 'status',
        subject: 'Status',
        body: 'done'
      }),
      rawOutput: { mail_id: 'mail-1', thread_id: 'thread-1', status: 'delivered' },
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({ mail_id: 'mail-1', status: 'delivered' })
          }
        }
      ]
    }
    // The host payload holds only the page head: one prompt, no older page.
    setCachedSessionPayload('s1', payload('s1', [prompt], 2, [botTool]), { hostConfirmed: true })
    useAcpStore.setState({
      sessions: { s1: session('s1') },
      sessionIndex: [indexEntry('s1', 1)],
      messages: { s1: [prompt] },
      toolCalls: { s1: [botTool] },
      activeSessionId: 's1'
    })
    _setTranscriptByteBudgetForTesting(120)
    enforceTranscriptByteBudgetNow()
    const state = useAcpStore.getState()
    expect(state.toolCalls.s1?.map((c) => c.toolCallId)).toEqual(['bot-send'])
    expect(state.toolCalls.s1?.[0]?.restoredSummary).toBeUndefined()
    render(<ChatView sessionId="s1" isVisible />)
    expect(screen.getByText(/run the bot/)).toBeInTheDocument()
  })

  it('P1-6: a late host payload reply after close never recreates cache or confirmation', async () => {
    const late = deferred<SessionPayload | null>()
    const transport = installHostTransport({
      getSessionPayload: vi.fn(() => late.promise)
    })
    useAcpStore.setState({
      sessions: { s1: session('s1') },
      sessionIndex: [indexEntry('s1', 1)],
      messages: { s1: [] },
      activeSessionId: 's1'
    })

    const pending = loadSessionPayload('s1')
    await act(async () => {
      await useAcpStore.getState().closeSession('s1')
    })
    const host = payload('s1', [message('u1', 'user', 'late durable reply', 1)], 1)
    late.resolve(host)
    await expect(pending).resolves.toBeNull()

    expect(transport.getSessionPayload).toHaveBeenCalledWith('s1')
    expect(getCachedSessionPayload('s1')).toBeUndefined()
    expect(getHostConfirmedCoverage('s1')).toBeUndefined()
    expect(useAcpStore.getState().messages.s1).toBeUndefined()

    // A fresh read after close (e.g. a later reopen) still works under its new
    // generation: closing only drops in-flight replies, not the session id.
    const next = payload('s1', [message('u1', 'user', 'fresh reply', 1)], 1)
    vi.mocked(transport.getSessionPayload!).mockResolvedValueOnce(next)
    await expect(loadSessionPayload('s1')).resolves.toEqual(next)
    expect(getCachedSessionPayload('s1')).toEqual(next)
  })

  it('P1-6: a late budget-probe reply after close cannot pin or cache the closed session', async () => {
    const late = deferred<SessionPayload | null>()
    const transport = installHostTransport({
      getSessionPayload: vi.fn(() => late.promise)
    })
    const big = Array.from({ length: 6 }, (_, index) =>
      message(`m${index}`, index % 2 === 0 ? 'user' : 'agent', `old ${'x'.repeat(400)}`, index + 1)
    )
    useAcpStore.setState({
      sessions: { s1: session('s1') },
      sessionIndex: [indexEntry('s1', big.length)],
      messages: { s1: big },
      activeSessionId: 's1'
    })
    _setTranscriptByteBudgetForTesting(300)
    enforceTranscriptByteBudgetNow()
    expect(transport.getSessionPayload).toHaveBeenCalledWith('s1')

    await act(async () => {
      await useAcpStore.getState().closeSession('s1')
    })
    late.resolve(payload('s1', big, big.length))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(getCachedSessionPayload('s1')).toBeUndefined()
    expect(getHostConfirmedCoverage('s1')).toBeUndefined()
    expect(getPinnedSessionPayloadIds()).not.toContain('s1')
    expect(useAcpStore.getState().messages.s1).toBeUndefined()
  })

  it('P1-6: a late cold-hydration tail reply after close does not resurrect the transcript', async () => {
    const lateTail = deferred<SessionPayload | null>()
    const transport = installHostTransport({
      getSessionPayloadTail: vi.fn(() => lateTail.promise)
    })
    useAcpStore.setState({
      sessions: { s1: session('s1', { transcriptReleased: true }) },
      sessionIndex: [indexEntry('s1', 1)],
      activeSessionId: 's1'
    })
    const hydration = useAcpStore.getState().hydrateColdSession('s1')
    await act(async () => {
      await useAcpStore.getState().closeSession('s1')
    })
    lateTail.resolve(payload('s1', [message('u1', 'user', 'late hydrate reply', 1)], 1))
    await act(async () => {
      await hydration
    })
    expect(getCachedSessionPayload('s1')).toBeUndefined()
    expect(getHostConfirmedCoverage('s1')).toBeUndefined()
    expect(useAcpStore.getState().messages.s1).toBeUndefined()
    expect(useAcpStore.getState().sessions.s1?.transcriptReleased).toBe(true)
  })
})
