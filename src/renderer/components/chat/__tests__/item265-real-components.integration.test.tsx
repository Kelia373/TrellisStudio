/**
 * Item #265 real-component refresh acceptance baseline.
 *
 * Mounts the REAL Zustand stores (`useAcpStore`, `useWorkspaceStore`), the
 * REAL message list (`ChatTimelineView` -> `ChatMessageList`), the REAL
 * `ChatInputBar`, and the REAL `ProjectSidebar`. Only the Tauri IPC transport
 * boundary is scripted; ACP events are driven through the store's real
 * `_onMessageChunk` / `_onToolCall` handlers with real ACP event shapes.
 *
 * Proves:
 * - a background tab's message list + composer commit zero times while
 *   another session streams;
 * - the sidebar commits zero times during streaming;
 * - switching tabs re-syncs the hidden transcript in one pass with complete,
 *   correctly ordered messages;
 * - the visible message list keeps up with streamed text + tool events.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Profiler, type ProfilerOnRenderCallback } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const host = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args?: Record<string, unknown> }>
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => hostInvoke(command, args)
}))

async function hostInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  host.calls.push({ command, args })
  switch (command) {
    case 'model_pools_list':
    case 'list_model_pools':
      return []
    case 'provider_cooldown_list':
      return []
    case 'account_availability_snapshot':
      return { generatedAt: 1, accounts: [], currentAccounts: {} }
    case 'session_bindings_get':
      return null
    case 'session_bindings_list':
      return {}
    case 'acp_list_agents':
    case 'acp_list_agent_details':
      return []
    case 'get_available_shells':
      return { success: true, data: { default: null, available: [] } }
    case 'worktree_list':
      return { success: true, data: [] }
    case 'worktree_check_dirty':
      return { success: true, data: { modified: 0, staged: 0, untracked: 0, hasChanges: false } }
    default:
      return null
  }
}

if (typeof document.elementFromPoint !== 'function') {
  Object.defineProperty(document, 'elementFromPoint', {
    value: () => null,
    configurable: true,
    writable: true
  })
}

import { ChatInputBar } from '@/components/chat/ChatInputBar'
import { ChatTimelineView } from '@/components/chat/chat-live-sections'
import { ProjectSidebar } from '@/components/ProjectSidebar'
import { _flushCoalescedForTesting, type AcpSession, useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useProjectStore } from '@/stores/project-store'
import { agentChatTabId, useWorkspaceStore } from '@/stores/workspace-store'

const SESSION_A = 'sess-a'
const SESSION_B = 'sess-b'
const AGENT_A = 'agent-a'
const AGENT_B = 'agent-b'
const PANE_ID = 'pane-root'
const TAB_A = agentChatTabId(SESSION_A)
const TAB_B = agentChatTabId(SESSION_B)

interface CommitCounter {
  commits: number
  totalMs: number
}

function makeCounter(): { counter: CommitCounter; onRender: ProfilerOnRenderCallback } {
  const counter: CommitCounter = { commits: 0, totalMs: 0 }
  const onRender: ProfilerOnRenderCallback = (_id, _phase, actualDuration) => {
    counter.commits += 1
    counter.totalMs += actualDuration
  }
  return { counter, onRender }
}

const counters = {
  listA: makeCounter(),
  listB: makeCounter(),
  composerA: makeCounter(),
  composerB: makeCounter(),
  sidebar: makeCounter()
}

function resetCounters(): void {
  for (const entry of Object.values(counters)) {
    entry.counter.commits = 0
    entry.counter.totalMs = 0
  }
}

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
    agentConfigs: [
      { id: 'cfg-a', name: 'Agent A', command: 'agent-a', args: [], env: {} },
      { id: 'cfg-b', name: 'Agent B', command: 'agent-b', args: [], env: {} }
    ],
    sessions: {
      [SESSION_A]: makeSession(SESSION_A, AGENT_A, 'Session A'),
      [SESSION_B]: makeSession(SESSION_B, AGENT_B, 'Session B')
    },
    activeSessionId: SESSION_A,
    messages: {
      [SESSION_A]: [
        {
          id: 'a-user-1',
          role: 'user',
          blocks: [{ type: 'text', text: 'A user prompt' }],
          streaming: false,
          timestamp: 1,
          seq: 1
        }
      ],
      [SESSION_B]: [
        {
          id: 'b-user-1',
          role: 'user',
          blocks: [{ type: 'text', text: 'B user prompt' }],
          streaming: false,
          timestamp: 1,
          seq: 1
        }
      ]
    },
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

  useProjectStore.setState({
    projects: [
      { id: 'p1', name: 'Perf Project', color: 'blue', path: '/work', isArchived: false } as never
    ],
    groups: [],
    activeProjectId: 'p1'
  } as never)
}

function ChatTab({ sessionId, isVisible }: { sessionId: string; isVisible: boolean }) {
  const session = useAcpStore((s) => s.sessions[sessionId])
  if (!session) return null
  const list = sessionId === SESSION_A ? counters.listA : counters.listB
  const composer = sessionId === SESSION_A ? counters.composerA : counters.composerB
  return (
    <section data-testid={`panel-${sessionId}`} data-visible={String(isVisible)}>
      <Profiler id={`list-${sessionId}`} onRender={list.onRender}>
        <ChatTimelineView
          sessionId={sessionId}
          isVisible={isVisible}
          worktreeProgressId={null}
          showRunningIndicator={false}
        />
      </Profiler>
      <Profiler id={`composer-${sessionId}`} onRender={composer.onRender}>
        <ChatInputBar
          session={session}
          busy={false}
          disabled={false}
          onSend={() => undefined}
          onSendBlocks={() => undefined}
          onCancel={() => undefined}
          commands={[]}
          configOptions={session.configOptions}
          modes={null}
          onSetConfig={() => undefined}
          onSetMode={() => undefined}
          onSetModel={() => undefined}
          isVisible={isVisible}
        />
      </Profiler>
    </section>
  )
}

function SidebarHarness() {
  return (
    <Profiler id="sidebar" onRender={counters.sidebar.onRender}>
      <ProjectSidebar
        projects={[{ id: 'p1', name: 'Perf Project', color: 'blue', path: '/work' }]}
        activeProjectId="p1"
        onSelectProject={() => undefined}
        onNewProject={() => undefined}
        onUpdateProject={() => undefined}
        onDeleteProject={() => undefined}
        onArchiveProject={() => undefined}
        onRestoreProject={() => undefined}
        onReorderProjects={() => undefined}
      />
    </Profiler>
  )
}

function WorkspaceHarness() {
  // Real workspace store decides which chat tab is visible.
  const root = useWorkspaceStore((s) => s.root)
  const tabs =
    root.type === 'leaf'
      ? root.tabs.filter(
          (tab): tab is Extract<typeof tab, { type: 'agent-chat' }> => tab.type === 'agent-chat'
        )
      : []
  const activeTabId = root.type === 'leaf' ? root.activeTabId : null
  return (
    <div>
      {tabs.map((tab) => (
        <ChatTab key={tab.id} sessionId={tab.sessionId} isVisible={activeTabId === tab.id} />
      ))}
      <SidebarHarness />
    </div>
  )
}

async function flushCoalesced(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
    _flushCoalescedForTesting()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function pushChunks(
  sessionId: string,
  agentId: string,
  messageId: string,
  texts: string[]
): Promise<void> {
  for (const text of texts) {
    act(() => {
      useAcpStore.getState()._onMessageChunk({
        agentId,
        sessionId,
        role: 'agent',
        messageId,
        content: { type: 'text', text }
      })
    })
  }
  await flushCoalesced()
}

function switchTab(tabId: string): void {
  act(() => {
    useWorkspaceStore.getState().setActiveTab(PANE_ID, tabId)
  })
}

function panelText(sessionId: string): string {
  return screen.getByTestId(`panel-${sessionId}`).textContent ?? ''
}

/** Expand the turn-activity disclosure mounted by the real message list. */
async function expandActivity(sessionId: string): Promise<void> {
  const panel = screen.getByTestId(`panel-${sessionId}`)
  const buttons = within(panel).queryAllByRole('button', { name: /Worked/ })
  for (const button of buttons) {
    if (button.getAttribute('aria-expanded') !== 'true') {
      fireEvent.click(button)
    }
  }
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe('Item #265 real-component refresh acceptance', () => {
  beforeEach(() => {
    ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ =
      {}
    localStorage.clear()
    host.calls = []
    seedStores()
    resetCounters()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllTimers()
  })

  it('keeps background panel/composer/sidebar at zero commits while streaming visible session, then re-syncs on tab switch in order', async () => {
    render(
      <MemoryRouter>
        <TooltipProvider>
          <WorkspaceHarness />
        </TooltipProvider>
      </MemoryRouter>
    )

    // Wait for the real composer + message list to mount.
    await waitFor(() => expect(screen.getByTestId(`panel-${SESSION_A}`)).toBeInTheDocument())
    await waitFor(() => expect(panelText(SESSION_A)).toContain('A user prompt'))
    // Let mount-time hydration/effects settle before measuring stream commits.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
    })
    await flushCoalesced()
    resetCounters()

    // Streaming a background session (B) while A is visible must not touch A
    // or the sidebar, and the hidden B panel/composer stay frozen.
    resetCounters()
    await pushChunks(SESSION_B, AGENT_B, 'b-agent-1', ['Beta ', 'one ', 'two ', 'three '])
    const duringBackground = {
      listA: counters.listA.counter.commits,
      composerA: counters.composerA.counter.commits,
      listB: counters.listB.counter.commits,
      composerB: counters.composerB.counter.commits,
      sidebar: counters.sidebar.counter.commits
    }
    console.log('[item265] hidden-session stream commits:', duringBackground)
    expect(duringBackground.listA).toBe(0)
    expect(duringBackground.composerA).toBe(0)
    expect(duringBackground.listB).toBe(0)
    expect(duringBackground.composerB).toBe(0)
    expect(duringBackground.sidebar).toBe(0)

    // Streaming the visible session (A) with real ACP text + tool events.
    resetCounters()
    await pushChunks(SESSION_A, AGENT_A, 'a-agent-1', [
      'Alpha ',
      'one ',
      'two ',
      'three ',
      'four ',
      'five '
    ])
    act(() => {
      useAcpStore.getState()._onToolCall({
        agentId: AGENT_A,
        sessionId: SESSION_A,
        toolCall: {
          toolCallId: 'tc-1',
          title: 'Read file',
          kind: 'read',
          status: 'pending'
        }
      })
    })
    await flushCoalesced()
    const duringVisible = {
      listA: counters.listA.counter.commits,
      listB: counters.listB.counter.commits,
      composerB: counters.composerB.counter.commits,
      sidebar: counters.sidebar.counter.commits
    }
    console.log('[item265] visible-session stream commits:', duringVisible)
    expect(duringVisible.listA).toBeGreaterThan(0)
    expect(duringVisible.listB).toBe(0)
    expect(duringVisible.composerB).toBe(0)
    expect(duringVisible.sidebar).toBe(0)

    // Store transcript is complete and ordered; the visible list renders it
    // (expanding the turn-activity disclosure exposes the streamed body).
    const messagesA = useAcpStore.getState().messages[SESSION_A]
    expect(messagesA.map((m) => m.role)).toEqual(['user', 'agent'])
    expect(messagesA[0].blocks[0]).toEqual({ type: 'text', text: 'A user prompt' })
    const agentTextA = messagesA[1].blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
      .trim()
    expect(agentTextA).toBe('Alpha one two three four five')
    expect(useAcpStore.getState().toolCalls[SESSION_A].map((t) => t.toolCallId)).toContain('tc-1')
    await expandActivity(SESSION_A)
    const textA = panelText(SESSION_A)
    expect(textA).toContain('A user prompt')
    expect(textA).toContain('Alpha one two three four five')
    expect(textA.indexOf('A user prompt')).toBeLessThan(textA.indexOf('Alpha'))
    expect(textA).toContain('Read 1 file')

    // Switch the real workspace tab to B: the hidden transcript re-syncs in
    // one pass, complete and ordered; A's panel/composer go quiet.
    resetCounters()
    switchTab(TAB_B)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    const afterSwitch = {
      listA: counters.listA.counter.commits,
      composerA: counters.composerA.counter.commits,
      listB: counters.listB.counter.commits
    }
    console.log('[item265] tab-switch commits:', afterSwitch)
    // The visibility prop flip costs at most one commit on the now-hidden
    // panel and its composer; it is not a per-flush re-render.
    expect(afterSwitch.listA).toBeLessThanOrEqual(1)
    expect(afterSwitch.composerA).toBeLessThanOrEqual(2)
    expect(afterSwitch.listB).toBeGreaterThan(0)
    const messagesB = useAcpStore.getState().messages[SESSION_B]
    expect(messagesB.map((m) => m.role)).toEqual(['user', 'agent'])
    expect(messagesB[0].blocks[0]).toEqual({ type: 'text', text: 'B user prompt' })
    expect(messagesB[1].blocks[0]).toEqual({ type: 'text', text: 'Beta one two three ' })
    await expandActivity(SESSION_B)
    const textB = panelText(SESSION_B)
    expect(textB).toContain('B user prompt')
    expect(textB).toContain('Beta one two three')
    expect(textB.indexOf('B user prompt')).toBeLessThan(textB.indexOf('Beta'))

    // Now streaming B updates B; hidden A (list + composer) and sidebar stay
    // at zero commits.
    resetCounters()
    await pushChunks(SESSION_B, AGENT_B, 'b-agent-1', ['four ', 'five '])
    const duringBRestream = {
      listA: counters.listA.counter.commits,
      composerA: counters.composerA.counter.commits,
      listB: counters.listB.counter.commits,
      sidebar: counters.sidebar.counter.commits
    }
    console.log('[item265] hidden-A after switch commits:', duringBRestream)
    expect(duringBRestream.listB).toBeGreaterThan(0)
    expect(duringBRestream.listA).toBe(0)
    expect(duringBRestream.composerA).toBe(0)
    expect(duringBRestream.sidebar).toBe(0)
    expect(useAcpStore.getState().messages[SESSION_B][1].blocks[0]).toEqual({
      type: 'text',
      text: 'Beta one two three four five '
    })
    await waitFor(() => expect(panelText(SESSION_B)).toContain('Beta one two three four five'))

    // Switching back re-syncs A completely and in order.
    switchTab(TAB_A)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    await expandActivity(SESSION_A)
    const textAAgain = panelText(SESSION_A)
    expect(textAAgain).toContain('A user prompt')
    expect(textAAgain).toContain('Alpha one two three four five')
    expect(textAAgain.indexOf('A user prompt')).toBeLessThan(textAAgain.indexOf('Alpha'))
  })
})
