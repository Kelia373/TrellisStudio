import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { toastError, toastWarning } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, warning: toastWarning }
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn()
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => false),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))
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
    // Keep the REAL full loader: in server-history mode it reads through the
    // fake transport's `getSessionPayload` (the "host-owned" durable record).
    loadSessionPayload: actual.loadSessionPayload,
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
  findPaneContainingTab: () => null,
  useWorkspaceStore: {
    getState: () => ({ addAgentChatTab: vi.fn(), root: null })
  }
}))

vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))

const { mockPersistenceApi } = vi.hoisted(() => ({
  mockPersistenceApi: {
    read: vi.fn(async () => ({ success: false })),
    write: vi.fn(),
    writeDebounced: vi.fn(async () => ({ success: true })),
    delete: vi.fn(async () => ({ success: true }))
  }
}))
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: mockPersistenceApi
  }
})

import {
  _flushCoalescedForTesting,
  _isCoalescePendingForTesting,
  _resetCoalesceForTesting,
  useAcpStore
} from '@/stores/acp-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import {
  BACKGROUND_FLUSH_MS,
  FLUSH_BACKSTOP_MS,
  WATCHED_FLUSH_MS
} from './slices/transcript-flush-clock'
import { FRESH, seedSession } from './testkit'

function chunk(sessionId: string, text: string): void {
  useAcpStore.getState()._onMessageChunk({
    agentId: 'agent-1',
    sessionId,
    role: 'agent',
    content: { type: 'text', text }
  })
}

const text = (sessionId: string): string =>
  (useAcpStore.getState().messages[sessionId] ?? [])
    .flatMap((m) => m.blocks.map((b) => b.text ?? ''))
    .join('')

/** Two live sessions streaming; `watched` is the active (on-screen) one. */
function seedTwo(): void {
  seedSession('watched', 'agent-1', true)
  const watched = useAcpStore.getState().sessions.watched
  seedSession('background', 'agent-1', true)
  useAcpStore.setState((s) => ({
    activeSessionId: 'watched',
    sessions: { ...s.sessions, watched },
    messages: { ...s.messages, watched: [] }
  }))
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: hidden ? 'hidden' : 'visible'
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('transcript render clocks (store integration)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    _resetCoalesceForTesting()
    useAcpStore.setState(FRESH)
    seedTwo()
  })
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    _resetCoalesceForTesting()
    vi.useRealTimers()
  })

  it('the watched session paints within ~30 ms while a background session waits for its 500–1000 ms clock', () => {
    chunk('watched', 'hello')
    chunk('background', 'quiet')
    vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    expect(text('watched')).toBe('hello')
    expect(text('background')).toBe('')
    vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - (WATCHED_FLUSH_MS + 20))
    expect(text('background')).toBe('quiet')
  })

  it('a permission request flushes buffered text first and never waits on a clock', () => {
    chunk('watched', 'before approval')
    chunk('background', 'also buffered')
    useAcpStore.getState()._onPermissionRequest({
      agentId: 'agent-1',
      sessionId: 'watched',
      requestId: 'r1',
      toolCall: { toolCallId: 'tc1' },
      options: []
    } as never)
    expect(useAcpStore.getState().pendingPermissions.r1).toBeDefined()
    expect(text('watched')).toBe('before approval')
    expect(text('background')).toBe('also buffered')
    expect(_isCoalescePendingForTesting()).toBe(false)
  })

  it('a question flushes immediately too', () => {
    chunk('watched', 'asking')
    useAcpStore.getState()._onQuestionRequest({
      agentId: 'agent-1',
      sessionId: 'watched',
      questionId: 'q1',
      question: 'Which?',
      options: []
    } as never)
    expect(useAcpStore.getState().pendingQuestions.q1).toBeDefined()
    expect(text('watched')).toBe('asking')
  })

  it('a tool call flushes only its own session, never unrelated background buffers', () => {
    chunk('watched', 'before tool')
    chunk('background', 'background stays buffered')
    useAcpStore.getState()._onToolCall({
      agentId: 'agent-1',
      sessionId: 'watched',
      toolCall: { toolCallId: 'tc-1', title: 'Read', status: 'pending' }
    })
    expect(text('watched')).toBe('before tool')
    expect(text('background')).toBe('')
    expect(_isCoalescePendingForTesting()).toBe(true)

    const messageSeq = useAcpStore.getState().messages.watched?.[0]?.seq ?? -1
    vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    const tool = useAcpStore
      .getState()
      .toolCalls.watched?.find((call) => call.toolCallId === 'tc-1')
    expect(tool).toBeDefined()
    expect(tool?.seq).toBeGreaterThan(messageSeq)
    expect(text('background')).toBe('')
    expect(_isCoalescePendingForTesting()).toBe(true)

    vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - (WATCHED_FLUSH_MS + 20))
    expect(text('background')).toBe('background stays buffered')
  })

  it('a tool update flushes only its own session and preserves tool order', () => {
    chunk('background', 'bg buffered')
    useAcpStore.getState()._onToolCall({
      agentId: 'agent-1',
      sessionId: 'watched',
      toolCall: { toolCallId: 'tc-2', title: 'Read', status: 'in_progress' }
    })
    useAcpStore.getState()._onToolCallUpdate({
      agentId: 'agent-1',
      sessionId: 'watched',
      update: { toolCallId: 'tc-2', title: 'Read', status: 'completed' }
    })
    // The boundary before the update landed the buffered tool_call itself,
    // while the background session's text was not touched by either event.
    const callsNow = useAcpStore.getState().toolCalls.watched ?? []
    expect(callsNow.find((call) => call.toolCallId === 'tc-2')?.status).toBe('in_progress')
    expect(text('background')).toBe('')

    vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    const callsAfter = useAcpStore.getState().toolCalls.watched ?? []
    expect(callsAfter.find((call) => call.toolCallId === 'tc-2')?.status).toBe('completed')
    expect(text('background')).toBe('')

    vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - (WATCHED_FLUSH_MS + 20))
    expect(text('background')).toBe('bg buffered')
    expect(useAcpStore.getState().toolCalls.watched?.map((call) => call.toolCallId)).toEqual([
      'tc-2'
    ])
  })

  it('window hide pauses frames, drains via the 250 ms backstop, and restore lands buffered updates once in order', () => {
    setDocumentHidden(true)
    try {
      chunk('watched', 'hidden-watched')
      chunk('background', 'hidden-background')
      vi.advanceTimersByTime(FLUSH_BACKSTOP_MS - 1)
      expect(text('watched')).toBe('')
      expect(text('background')).toBe('')
      vi.advanceTimersByTime(1)
      expect(text('watched')).toBe('hidden-watched')
      expect(text('background')).toBe('hidden-background')

      // Bounded receive while still hidden: next buffer drains on the next
      // backstop interval instead of growing unboundedly.
      chunk('watched', ' hidden-tail')
      vi.advanceTimersByTime(100)
      expect(text('watched')).toBe('hidden-watched')
      vi.advanceTimersByTime(FLUSH_BACKSTOP_MS - 100)
      expect(text('watched')).toBe('hidden-watched hidden-tail')

      // Buffer one more chunk while hidden, then restore: it lands immediately
      // (no clock wait) and never duplicates.
      chunk('watched', '-restored')
      vi.advanceTimersByTime(50)
      expect(text('watched')).toBe('hidden-watched hidden-tail')
      setDocumentHidden(false)
      expect(text('watched')).toBe('hidden-watched hidden-tail-restored')
      expect(_isCoalescePendingForTesting()).toBe(false)
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS * 2)
      expect(text('watched')).toBe('hidden-watched hidden-tail-restored')
      expect(text('background')).toBe('hidden-background')
    } finally {
      setDocumentHidden(false)
    }
  })

  it('visibilitychange restores and flushes every session at once', () => {
    chunk('watched', 'w')
    chunk('background', 'b')
    setDocumentHidden(true)
    expect(text('watched')).toBe('')
    expect(text('background')).toBe('')
    setDocumentHidden(false)
    expect(text('watched')).toBe('w')
    expect(text('background')).toBe('b')
    expect(_isCoalescePendingForTesting()).toBe(false)
  })

  it('switching the watched session re-tiers buffered updates', () => {
    chunk('background', 'now watched')
    useAcpStore.setState({ activeSessionId: 'background' })
    chunk('background', '!')
    vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    expect(text('background')).toBe('now watched!')
    _flushCoalescedForTesting()
  })

  it('the chat a pane shows is watched even when activeSessionId points elsewhere', () => {
    // activeSessionId is set once at create time and never follows a tab
    // switch; the shell's viewing set is what the reader actually sees.
    useChatActivityStore.getState().setViewing(['background'])
    try {
      chunk('watched', 'off screen')
      chunk('background', 'on screen')
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
      expect(text('background')).toBe('on screen')
      expect(text('watched')).toBe('')
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - (WATCHED_FLUSH_MS + 20))
      expect(text('watched')).toBe('off screen')
    } finally {
      useChatActivityStore.getState().setViewing([])
    }
  })

  it('switching tabs to a chat with background-armed updates paints it on the next frame', () => {
    useChatActivityStore.getState().setViewing(['watched'])
    try {
      chunk('background', 'waiting on the slow clock')
      vi.advanceTimersByTime(WATCHED_FLUSH_MS)
      expect(text('background')).toBe('')
      useChatActivityStore.getState().setViewing(['background'])
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
      expect(text('background')).toBe('waiting on the slow clock')
    } finally {
      useChatActivityStore.getState().setViewing([])
    }
  })

  it('switching away from a watched session does not flush it on the old frame clock', () => {
    useChatActivityStore.getState().setViewing(['watched'])
    try {
      chunk('watched', 'leave me buffered')
      useChatActivityStore.getState().setViewing(['background'])
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
      expect(text('watched')).toBe('')
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - (WATCHED_FLUSH_MS + 20))
      expect(text('watched')).toBe('leave me buffered')
    } finally {
      useChatActivityStore.getState().setViewing([])
    }
  })
})
