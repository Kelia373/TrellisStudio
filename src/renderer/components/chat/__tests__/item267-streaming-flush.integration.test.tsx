/**
 * Item #267 multi-component streaming-flush integration.
 *
 * Mounts the real stores (`useAcpStore`, `useWorkspaceStore`,
 * `useChatActivityStore`), the real shell viewing publisher
 * (`useShellUnreadTracker`), the real shared window lifecycle
 * (`use-visibility-state`) and visibility-gated panels (`useAcpStoreVisible`).
 *
 * Covers: concurrent multi-bot output + tab switch, approval insertion,
 * disconnect, minimized/hidden bounded ingestion and restore — asserting
 * ordering, no duplicates and no panel renders while hidden.
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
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
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn(async () => ({ success: false })),
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true }))
    }
  }
})
vi.mock('@/lib/chat-activity-sync', () => ({ startChatActivitySync: () => () => {} }))
vi.mock('@/lib/chat-read-sync', () => ({ markChatRead: vi.fn() }))
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))

import { useAcpStoreVisible } from '@/hooks/use-acp-visible-store'
import { useShellUnreadTracker } from '@/hooks/use-shell-unread-tracker'
import { useWindowLifecycleState, windowStateAllowsRender } from '@/hooks/use-visibility-state'
import type { ToolCall } from '@/lib/acp-api'
import {
  _isCoalescePendingForTesting,
  _pendingEventQueueSizesForTesting,
  _resetCoalesceForTesting,
  type AcpSession,
  type ChatMessage,
  useAcpStore
} from '@/stores/acp-store'
import {
  MAX_COALESCED_UPDATES,
  MAX_PENDING_CHUNK_BATCHES
} from '@/stores/acp-store/slices/transcript'
import {
  BACKGROUND_FLUSH_MS,
  FLUSH_BACKSTOP_MS,
  WATCHED_FLUSH_MS
} from '@/stores/acp-store/slices/transcript-flush-clock'
import { FRESH } from '@/stores/acp-store/testkit'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { agentChatTabId, useWorkspaceStore } from '@/stores/workspace-store'

const SESSION_A = 'sess-a'
const SESSION_B = 'sess-b'
const AGENT_A = 'agent-a'
const AGENT_B = 'agent-b'
const PANE_ID = 'pane-root'
const TAB_A = agentChatTabId(SESSION_A)
const TAB_B = agentChatTabId(SESSION_B)

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_TOOL_CALLS: ToolCall[] = []
const panelRenders: Record<string, number> = {}

function makeSession(id: string, agentId: string, title: string): AcpSession {
  return {
    id,
    agentId,
    cwd: '/work',
    projectId: 'p1',
    status: 'active',
    title,
    activeTurn: true,
    openTurnId: 'turn-1',
    modes: null,
    models: null,
    configOptions: [],
    lastError: null,
    createdAt: 1
  } as AcpSession
}

function seedStores(): void {
  useAcpStore.setState({
    ...FRESH,
    sessions: {
      [SESSION_A]: makeSession(SESSION_A, AGENT_A, 'Session A'),
      [SESSION_B]: makeSession(SESSION_B, AGENT_B, 'Session B')
    },
    activeSessionId: SESSION_A,
    messages: { [SESSION_A]: [], [SESSION_B]: [] },
    toolCalls: { [SESSION_A]: [], [SESSION_B]: [] }
  } as never)
  useWorkspaceStore.setState({
    root: {
      type: 'leaf',
      id: PANE_ID,
      tabs: [
        { type: 'agent-chat', id: TAB_A, sessionId: SESSION_A, mountKey: TAB_A },
        { type: 'agent-chat', id: TAB_B, sessionId: SESSION_B, mountKey: TAB_B }
      ],
      activeTabId: TAB_A
    },
    activePaneId: PANE_ID,
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  } as never)
  useChatActivityStore.getState().setViewing([])
}

function emitChunk(sessionId: string, agentId: string, text: string, messageId?: string): void {
  useAcpStore.getState()._onMessageChunk({
    agentId,
    sessionId,
    role: 'agent',
    ...(messageId ? { messageId } : {}),
    content: { type: 'text', text }
  })
}

function sessionText(sessionId: string): string {
  return (useAcpStore.getState().messages[sessionId] ?? [])
    .flatMap((message) => message.blocks.map((block) => block.text ?? ''))
    .join('')
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: hidden ? 'hidden' : 'visible'
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

function PanelProbe({ sessionId }: { sessionId: string }): React.JSX.Element {
  const activeTabId = useWorkspaceStore((state) => {
    const root = state.root
    return root.type === 'leaf' ? root.activeTabId : null
  })
  const windowState = useWindowLifecycleState()
  const visible = windowStateAllowsRender(windowState) && activeTabId === agentChatTabId(sessionId)
  panelRenders[sessionId] = (panelRenders[sessionId] ?? 0) + 1
  const messages = useAcpStoreVisible(
    (state) => state.messages[sessionId] ?? EMPTY_MESSAGES,
    visible
  )
  const toolCalls = useAcpStoreVisible(
    (state) => state.toolCalls[sessionId] ?? EMPTY_TOOL_CALLS,
    visible
  )
  const body = messages
    .flatMap((message) => message.blocks.map((block) => block.text ?? ''))
    .join('')
  return (
    <div
      data-testid={`panel-${sessionId}`}
      data-visible={String(visible)}
      data-renders={String(panelRenders[sessionId])}
    >
      {body}
      {toolCalls.map((call) => `[${call.toolCallId}:${call.status}]`).join('')}
    </div>
  )
}

function ApprovalProbe(): React.JSX.Element {
  const pending = useAcpStore((state) => Object.keys(state.pendingPermissions).sort().join(','))
  return <div data-testid="approvals">{pending}</div>
}

function ShellHarness(): React.JSX.Element {
  useShellUnreadTracker()
  return (
    <div>
      <PanelProbe sessionId={SESSION_A} />
      <PanelProbe sessionId={SESSION_B} />
      <ApprovalProbe />
    </div>
  )
}

const panelText = (sessionId: string): string =>
  screen.getByTestId(`panel-${sessionId}`).textContent ?? ''
const panelVisible = (sessionId: string): string | null =>
  screen.getByTestId(`panel-${sessionId}`).getAttribute('data-visible')

describe('Item #267 streaming flush multi-component integration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    _resetCoalesceForTesting()
    seedStores()
    panelRenders[SESSION_A] = 0
    panelRenders[SESSION_B] = 0
  })

  afterEach(() => {
    cleanup()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    _resetCoalesceForTesting()
    vi.useRealTimers()
  })

  it('multi-bot concurrent output stays ordered, background panels stay quiet, and tab switch lands the full transcript once', () => {
    render(<ShellHarness />)
    expect(panelVisible(SESSION_A)).toBe('true')
    expect(panelVisible(SESSION_B)).toBe('false')
    expect(useChatActivityStore.getState().viewing).toEqual([SESSION_A])
    const backgroundRendersBefore = panelRenders[SESSION_B]

    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'A1|')
      emitChunk(SESSION_B, AGENT_B, 'B1|')
    })
    act(() => {
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    })
    expect(sessionText(SESSION_A)).toBe('A1|')
    expect(sessionText(SESSION_B)).toBe('')
    expect(panelText(SESSION_A)).toBe('A1|')
    expect(panelText(SESSION_B)).toBe('')
    expect(panelRenders[SESSION_B]).toBe(backgroundRendersBefore)

    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'A2|')
      emitChunk(SESSION_B, AGENT_B, 'B2|')
    })
    act(() => {
      vi.advanceTimersByTime(30)
    })
    expect(sessionText(SESSION_A)).toBe('A1|A2|')
    expect(sessionText(SESSION_B)).toBe('')
    // Background timer is anchored at its first buffered chunk (t0).
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - 80)
    })
    expect(sessionText(SESSION_B)).toBe('B1|B2|')
    expect(panelRenders[SESSION_B]).toBe(backgroundRendersBefore)
    expect(panelText(SESSION_B)).toBe('')

    // Tab switch: B becomes the watched session and re-syncs the already
    // background-flushed transcript in one pass, without duplicating text.
    act(() => {
      useWorkspaceStore.getState().setActiveTab(PANE_ID, TAB_B)
    })
    expect(useChatActivityStore.getState().viewing).toEqual([SESSION_B])
    expect(panelVisible(SESSION_A)).toBe('false')
    expect(panelVisible(SESSION_B)).toBe('true')
    expect(panelText(SESSION_B)).toBe('B1|B2|')
    expect(sessionText(SESSION_B)).toBe('B1|B2|')

    const hiddenARendersAfterSwitch = panelRenders[SESSION_A]
    act(() => {
      emitChunk(SESSION_B, AGENT_B, 'B3|')
      emitChunk(SESSION_A, AGENT_A, 'A3|')
    })
    act(() => {
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    })
    expect(sessionText(SESSION_B)).toBe('B1|B2|B3|')
    expect(panelText(SESSION_B)).toBe('B1|B2|B3|')
    expect(sessionText(SESSION_A)).toBe('A1|A2|')
    expect(panelRenders[SESSION_A]).toBe(hiddenARendersAfterSwitch)

    act(() => {
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS - (WATCHED_FLUSH_MS + 20))
    })
    expect(sessionText(SESSION_A)).toBe('A1|A2|A3|')
    expect(panelRenders[SESSION_A]).toBe(hiddenARendersAfterSwitch)
    expect(sessionText(SESSION_B)).toBe('B1|B2|B3|')
  })

  it('an approval inserts immediately after buffered text and the stream continues in order', () => {
    render(<ShellHarness />)
    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'pre-')
      emitChunk(SESSION_B, AGENT_B, 'bg-')
    })
    act(() => {
      useAcpStore.getState()._onPermissionRequest({
        agentId: AGENT_A,
        sessionId: SESSION_A,
        requestId: 'r1',
        toolCall: { toolCallId: 'tc1', title: 'Write', status: 'pending' },
        options: []
      } as never)
    })
    expect(useAcpStore.getState().pendingPermissions.r1).toBeDefined()
    expect(screen.getByTestId('approvals').textContent).toBe('r1')
    expect(sessionText(SESSION_A)).toBe('pre-')
    expect(sessionText(SESSION_B)).toBe('bg-')
    expect(panelText(SESSION_A)).toBe('pre-')
    expect(_isCoalescePendingForTesting()).toBe(false)

    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'post-')
    })
    act(() => {
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    })
    expect(sessionText(SESSION_A)).toBe('pre-post-')
    expect(panelText(SESSION_A)).toBe('pre-post-')
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS)
    })
    expect(sessionText(SESSION_A)).toBe('pre-post-')
    expect(panelText(SESSION_A)).toBe('pre-post-')
  })

  it('disconnect flushes the buffered final text before closing the session and never duplicates', () => {
    render(<ShellHarness />)
    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'final ')
      emitChunk(SESSION_A, AGENT_A, 'answer')
      emitChunk(SESSION_B, AGENT_B, 'bg-final')
    })
    expect(sessionText(SESSION_A)).toBe('')
    expect(sessionText(SESSION_B)).toBe('')

    act(() => {
      useAcpStore.getState()._onAgentDisconnected({ agentId: AGENT_A, reason: 'crashed' })
    })
    expect(sessionText(SESSION_A)).toBe('final answer')
    expect(sessionText(SESSION_B)).toBe('bg-final')
    expect(useAcpStore.getState().sessions[SESSION_A]?.status).toBe('closed')
    expect(useAcpStore.getState().messages[SESSION_A]?.at(-1)?.streaming).toBe(false)
    expect(_isCoalescePendingForTesting()).toBe(false)

    act(() => {
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS * 2)
    })
    expect(sessionText(SESSION_A)).toBe('final answer')
    expect(sessionText(SESSION_B)).toBe('bg-final')
  })

  it('minimize/hide pauses panel renders, keeps hidden ingestion bounded by the 250 ms backstop, and restores in order', () => {
    render(<ShellHarness />)
    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'm0|')
    })
    act(() => {
      vi.advanceTimersByTime(WATCHED_FLUSH_MS + 20)
    })
    expect(panelText(SESSION_A)).toBe('m0|')

    act(() => {
      setDocumentHidden(true)
    })
    expect(panelVisible(SESSION_A)).toBe('false')
    expect(panelVisible(SESSION_B)).toBe('false')
    expect(useChatActivityStore.getState().viewing).toEqual([])
    const rendersAWhileHidden = panelRenders[SESSION_A]
    const rendersBWhileHidden = panelRenders[SESSION_B]

    // A hidden flood with alternating message ids defeats chunk merging so
    // the pending batch cap is exercised (bounded ingestion).
    let expected = 'm0|'
    let maxBatches = 0
    let maxUpdates = 0
    act(() => {
      for (let index = 0; index < 80; index++) {
        const piece = `h${index}|`
        expected += piece
        emitChunk(SESSION_A, AGENT_A, piece, `m-${index % 2}`)
        const sizes = _pendingEventQueueSizesForTesting()
        maxBatches = Math.max(maxBatches, sizes.chunkBatches)
        maxUpdates = Math.max(maxUpdates, sizes.coalescedUpdates)
      }
      vi.advanceTimersByTime(FLUSH_BACKSTOP_MS)
    })
    expect(maxBatches).toBeLessThanOrEqual(MAX_PENDING_CHUNK_BATCHES)
    expect(maxUpdates).toBeLessThanOrEqual(MAX_COALESCED_UPDATES)
    expect(sessionText(SESSION_A)).toBe(expected)
    expect(panelRenders[SESSION_A]).toBe(rendersAWhileHidden)
    expect(panelRenders[SESSION_B]).toBe(rendersBWhileHidden)
    expect(panelText(SESSION_A)).toBe('m0|')

    // One last hidden chunk remains buffered; showing the window lands it
    // immediately, in order, once, and wakes the active panel.
    act(() => {
      emitChunk(SESSION_A, AGENT_A, 'restore|')
    })
    expect(sessionText(SESSION_A)).toBe(expected)
    act(() => {
      setDocumentHidden(false)
    })
    expected += 'restore|'
    expect(sessionText(SESSION_A)).toBe(expected)
    expect(panelVisible(SESSION_A)).toBe('true')
    expect(panelText(SESSION_A)).toBe(expected)
    expect(useChatActivityStore.getState().viewing).toEqual([SESSION_A])
    expect(_isCoalescePendingForTesting()).toBe(false)

    act(() => {
      vi.advanceTimersByTime(BACKGROUND_FLUSH_MS * 2)
    })
    expect(sessionText(SESSION_A)).toBe(expected)
    expect(panelText(SESSION_A)).toBe(expected)
  })
})
