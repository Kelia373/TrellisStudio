/**
 * Item #269 multi-component integration: tiered workspace tree and chat panel
 * mounting.
 *
 * Mounts the real workspace / project / terminal / editor / acp stores, the
 * real tiered tree hook + ProjectTreeHost + PaneRenderer + PaneContent, the
 * real ChatTimelineView/ChatMessageList and ChatInputBar. Only the heavy leaf
 * adapters (ConnectedTerminal, EditorPanel, AgentChatPanel shell) are replaced
 * with probes that still wire the real panel tier/visibility/memory contracts.
 *
 * Covers: 20 hot/warm switches with no remount/blank, cold tree + cold chat
 * unmount and lazy history restore, draft and scroll position recovery, and
 * protection of live terminal / unsaved editor / running task / approval /
 * question / subagent / launch handoff plus mountKey remap continuity.
 */
import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, cleanup, configure, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

configure({ asyncUtilTimeout: 5000 })

const { probes, persisted, payloads, tailLoads } = vi.hoisted(() => ({
  probes: {
    chatMounts: {} as Record<string, number>,
    chatUnmounts: {} as Record<string, number>,
    chatVisible: {} as Record<string, boolean>,
    chatMessageCounts: {} as Record<string, number>,
    terminalMounts: {} as Record<string, number>,
    terminalUnmounts: {} as Record<string, number>,
    terminalVisible: {} as Record<string, boolean>,
    editorMounts: {} as Record<string, number>
  },
  persisted: new Map<string, unknown>(),
  payloads: new Map<string, unknown>(),
  tailLoads: [] as string[]
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null)
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {})
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => false),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn(async (key: string) =>
        persisted.has(key) ? { success: true, data: persisted.get(key) } : { success: false }
      ),
      write: vi.fn(async (key: string, value: unknown) => {
        persisted.set(key, value)
        return { success: true }
      }),
      writeDebounced: vi.fn(async (key: string, value: unknown) => {
        persisted.set(key, value)
        return { success: true }
      }),
      delete: vi.fn(async (key: string) => {
        persisted.delete(key)
        return { success: true }
      }),
      flushPendingWrites: vi.fn(async () => true)
    }
  }
})
vi.mock('@/lib/acp-history-persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayloadTail: vi.fn(async (sessionId: string) => {
      tailLoads.push(sessionId)
      return payloads.get(sessionId) ?? null
    }),
    loadSessionPayload: vi.fn(async (sessionId: string) => payloads.get(sessionId) ?? null)
  }
})
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))
vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ isDragging: false, previewTarget: null, lastDrop: null, dragPayload: null })
}))
vi.mock('@/components/workspace/WorkspaceTabBar', () => ({
  WorkspaceTabBar: () => <div data-testid="tabbar-stub" />
}))
vi.mock('@/components/workspace/DropZoneOverlay', () => ({ DropZoneOverlay: () => null }))
vi.mock('@/components/agents/AgentLauncher', () => ({
  AgentLauncher: () => <div data-testid="launcher-stub" />
}))
vi.mock('@/components/agents/AgentIcon', () => ({ AgentIcon: () => null }))
vi.mock('@/components/editor/EditorPanel', async () => {
  const React = await import('react')
  return {
    EditorPanel: ({ filePath, isVisible }: { filePath: string; isVisible?: boolean }) => {
      React.useEffect(() => {
        probes.editorMounts[filePath] = (probes.editorMounts[filePath] ?? 0) + 1
      }, [filePath])
      return (
        <div data-testid={`editor-probe-${filePath}`} data-visible={String(isVisible ?? true)} />
      )
    }
  }
})
vi.mock('@/components/terminal/ConnectedTerminal', async () => {
  const React = await import('react')
  return {
    ConnectedTerminal: ({
      storeTerminalId,
      isVisible
    }: {
      storeTerminalId: string
      isVisible?: boolean
    }) => {
      React.useEffect(() => {
        probes.terminalMounts[storeTerminalId] = (probes.terminalMounts[storeTerminalId] ?? 0) + 1
        return () => {
          probes.terminalUnmounts[storeTerminalId] =
            (probes.terminalUnmounts[storeTerminalId] ?? 0) + 1
        }
      }, [storeTerminalId])
      probes.terminalVisible[storeTerminalId] = isVisible ?? true
      return (
        <div
          data-testid={`terminal-probe-${storeTerminalId}`}
          data-visible={String(isVisible ?? true)}
        />
      )
    }
  }
})
vi.mock('@/components/chat/AgentChatPanel', async () => {
  const React = await import('react')
  const { ChatInputBar } = await import('@/components/chat/ChatInputBar')
  const { ChatTimelineView } = await import('@/components/chat/chat-live-sections')
  const { useAcpStore } = await import('@/stores/acp-store')

  function AgentChatPanelProbe({
    sessionId,
    isVisible = true,
    memoryKey
  }: {
    sessionId: string
    isVisible?: boolean
    memoryKey?: string
  }): React.JSX.Element {
    const session = useAcpStore((state) => state.sessions[sessionId])
    const transcriptReleased = useAcpStore(
      (state) => state.sessions[sessionId]?.transcriptReleased === true
    )
    const messageCount = useAcpStore((state) => state.messages[sessionId]?.length ?? 0)
    React.useEffect(() => {
      probes.chatMounts[sessionId] = (probes.chatMounts[sessionId] ?? 0) + 1
      return () => {
        probes.chatUnmounts[sessionId] = (probes.chatUnmounts[sessionId] ?? 0) + 1
      }
    }, [])
    React.useEffect(() => {
      if (!isVisible || !transcriptReleased) return
      void useAcpStore.getState().hydrateColdSession?.(sessionId)
    }, [isVisible, transcriptReleased, sessionId])
    probes.chatVisible[sessionId] = isVisible
    probes.chatMessageCounts[sessionId] = messageCount
    return (
      <div data-testid={`chat-probe-${sessionId}`} data-visible={String(isVisible)}>
        <ChatTimelineView
          sessionId={sessionId}
          isVisible={isVisible}
          memoryKey={memoryKey}
          worktreeProgressId={null}
          showRunningIndicator={false}
        />
        {session ? (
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
        ) : null}
      </div>
    )
  }
  return { AgentChatPanel: AgentChatPanelProbe }
})

import {
  type SessionIndexEntry,
  type SessionPayload,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { _resetProtectedAcpSessionSignatureForTesting } from '@/lib/acp-session-protection'
import {
  _setAcpTransportForTests,
  type AcpTransport,
  createAcpTransport
} from '@/lib/acp-transport'
import { _resetChatScrollMemoryForTesting } from '@/lib/chat-scroll-memory'
import { docToDisplayText } from '@/lib/composer/doc-to-prompt'
import { draftFromTokens } from '@/lib/composer/draft-from-tokens'
import {
  _flushCoalescedForTesting,
  _resetCoalesceForTesting,
  _resetInFlightHistoryOpensForTesting,
  type AcpSession,
  type ChatMessage,
  FRESH,
  useAcpStore
} from '@/stores/acp-store'
import { useEditorStore } from '@/stores/editor-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import {
  agentChatTabId,
  createProjectWorkspace,
  type ProjectWorkspace,
  useWorkspaceStore
} from '@/stores/workspace-store'
import type { Terminal } from '@/types/project'
import type { LeafNode } from '@/types/workspace.types'
import { ProjectTreeHost, useMountedProjectIds } from '../ProjectTreeHost'

function clearBag(bag: Record<string, unknown>): void {
  for (const key of Object.keys(bag)) delete bag[key]
}

function resetProbes(): void {
  for (const bag of Object.values(probes)) clearBag(bag)
  persisted.clear()
  payloads.clear()
  tailLoads.length = 0
}

function chatTab(sessionId: string): {
  type: 'agent-chat'
  id: string
  sessionId: string
  mountKey: string
} {
  const id = agentChatTabId(sessionId)
  return { type: 'agent-chat', id, sessionId, mountKey: id }
}

function leafOf(id: string, tabs: LeafNode['tabs']): LeafNode {
  return { type: 'leaf', id, tabs, activeTabId: tabs[0]?.id ?? null }
}

function treeOf(root: LeafNode): ProjectWorkspace {
  return {
    root,
    activePaneId: root.id,
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  }
}

function chatTree(projectId: string, sessionIds: string[]): ProjectWorkspace {
  return treeOf(
    leafOf(
      `pane-${projectId}`,
      sessionIds.map((sessionId) => chatTab(sessionId))
    )
  )
}

function sessionRecord(
  id: string,
  projectId: string,
  overrides: Partial<AcpSession> = {}
): AcpSession {
  return {
    id,
    agentId: `agent-${id}`,
    cwd: `/work/${projectId}`,
    projectId,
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

function indexOf(session: AcpSession): SessionIndexEntry {
  return {
    id: session.id,
    agentId: session.agentId,
    title: session.title ?? session.id,
    cwd: session.cwd,
    projectId: session.projectId,
    createdAt: session.createdAt,
    lastActivityAt: 1,
    messageCount: 1,
    status: session.status
  }
}

function message(id: string, text: string, role: ChatMessage['role'] = 'user'): ChatMessage {
  return {
    id,
    role,
    blocks: [{ type: 'text', text }],
    streaming: false,
    timestamp: 1,
    seq: 1,
    // Live bubbles carry their host envelope seq in production; the release
    // gate only trusts host seq/read-back ids, never the renderer-local seq.
    hostSeq: 1
  }
}

function payloadFor(session: AcpSession, entries: string[]): SessionPayload {
  return {
    metadata: { ...indexOf(session), lastSeq: 1, durableSeq: 1, logEpoch: 'epoch-1' },
    messages: entries.map((text, index) =>
      message(`${session.id}-history-${index}`, text, index % 2 === 0 ? 'user' : 'agent')
    ),
    toolCalls: []
  }
}

function seedAcp(
  sessions: AcpSession[],
  messages: Record<string, ChatMessage[]>,
  overrides: Partial<ReturnType<typeof useAcpStore.getState>> = {}
): void {
  const sessionMap: Record<string, AcpSession> = {}
  for (const session of sessions) sessionMap[session.id] = session
  useAcpStore.setState({
    ...FRESH,
    sessions: sessionMap,
    messages,
    toolCalls: Object.fromEntries(Object.keys(messages).map((id) => [id, []])),
    agentSwitches: {},
    sessionIndex: sessions.map(indexOf),
    ...overrides
  } as never)
}

function activateProject(projectId: string, tree?: ProjectWorkspace): void {
  act(() => {
    useWorkspaceStore.getState().activateProject(projectId, tree)
    useProjectStore.setState({ activeProjectId: projectId } as never)
  })
}

function switchTab(paneId: string, sessionId: string): void {
  act(() => {
    useWorkspaceStore.getState().setActiveTab(paneId, agentChatTabId(sessionId))
  })
}

function Trees(): React.JSX.Element {
  const ids = useMountedProjectIds()
  const active = useWorkspaceStore((state) => state.activeProjectId)
  return (
    <div>
      {ids.map((projectId) => (
        <ProjectTreeHost
          key={projectId}
          projectId={projectId}
          isActiveProject={projectId === active}
        />
      ))}
    </div>
  )
}

function renderTrees() {
  return render(
    <MemoryRouter>
      <TooltipProvider>
        <Trees />
      </TooltipProvider>
    </MemoryRouter>
  )
}

function hostOf(projectId: string): HTMLElement | null {
  return document.querySelector(`[data-project-tree="${projectId}"]`)
}

type ComposerEditorElement = HTMLElement & {
  __composerEditor?: {
    commands: { setContent: (doc: unknown, options?: { emitUpdate?: boolean }) => void }
    state: { doc: unknown }
  }
}

function composerEditorIn(panel: HTMLElement): ComposerEditorElement | null {
  const el = panel.querySelector<ComposerEditorElement>('[data-composer-editor="true"]')
  return el?.__composerEditor ? el : null
}

beforeEach(() => {
  resetProbes()
  _resetChatScrollMemoryForTesting()
  _resetProtectedAcpSessionSignatureForTesting()
  _resetCoalesceForTesting()
  _resetInFlightHistoryOpensForTesting()
  const transport = createAcpTransport({ force: 'tauri' })
  Object.assign(transport, {
    historyMode: () => 'tauri_store',
    hostHistoryMode: () => 'server'
  })
  _setAcpTransportForTests(transport as unknown as AcpTransport)
  useAcpStore.setState({ ...FRESH } as never)
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: '',
    parkedTrees: {},
    recentProjectIds: []
  } as never)
  useProjectStore.setState({ activeProjectId: '', projects: [] } as never)
  useTerminalStore.setState({ terminals: [], activeTerminalId: '' } as never)
  useEditorStore.setState({ openFiles: new Map(), activeFilePath: null } as never)
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
})

afterEach(() => {
  cleanup()
  _flushCoalescedForTesting()
  _resetChatScrollMemoryForTesting()
  _resetProtectedAcpSessionSignatureForTesting()
})

describe('Item #269 tiered workspace and chat panel mounting', () => {
  it('keeps hot/warm panels mounted across 20 workspace switches with no blank frame or duplicate mounts', async () => {
    const sA = sessionRecord('sA', 'p1')
    const sB = sessionRecord('sB', 'p2')
    seedAcp([sA, sB], {
      sA: [message('a1', 'Alpha transcript')],
      sB: [message('b1', 'Beta transcript')]
    })
    activateProject('p1', chatTree('p1', ['sA']))
    activateProject('p2', chatTree('p2', ['sB']))
    renderTrees()
    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-sB')).toHaveAttribute('data-visible', 'true')
    )

    for (let index = 0; index < 20; index++) {
      const target = index % 2 === 0 ? 'p1' : 'p2'
      const other = target === 'p1' ? 'p2' : 'p1'
      const activeSession = target === 'p1' ? 'sA' : 'sB'
      const hiddenSession = target === 'p1' ? 'sB' : 'sA'
      activateProject(target)
      expect(hostOf(target)).toHaveAttribute('data-project-tree-state', 'active')
      expect(hostOf(other)).toHaveAttribute('data-project-tree-state', 'hidden')
      expect(document.querySelectorAll(`[data-project-tree="${target}"]`)).toHaveLength(1)
      expect(screen.getByTestId(`chat-probe-${activeSession}`)).toHaveAttribute(
        'data-visible',
        'true'
      )
      expect(screen.getByTestId(`chat-probe-${hiddenSession}`)).toHaveAttribute(
        'data-visible',
        'false'
      )
      expect(probes.chatVisible[activeSession]).toBe(true)
    }
    expect(probes.chatMounts).toEqual({ sA: 1, sB: 1 })
    expect(probes.chatUnmounts).toEqual({})
    expect(probes.chatMessageCounts).toEqual({ sA: 1, sB: 1 })
  })

  it('unmounts a cold project tree, retains minimal recovery info, and lazy-loads history on return hot', async () => {
    const sessions = [1, 2, 3, 4].map((n) => sessionRecord(`s${n}`, `p${n}`))
    const s1 = sessions[0]
    seedAcp(sessions, {
      s1: [message('s1-live', 'S1 live message')],
      s2: [message('s2-live', 'S2 live message')],
      s3: [message('s3-live', 'S3 live message')],
      s4: [message('s4-live', 'S4 live message')]
    })
    const s1Payload = payloadFor(s1, ['S1 durable history', 'S1 durable reply'])
    payloads.set(s1.id, s1Payload)
    setCachedSessionPayload(s1.id, s1Payload, { hostConfirmed: true })

    activateProject('p1', chatTree('p1', ['s1']))
    renderTrees()
    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-s1')).toHaveAttribute('data-visible', 'true')
    )

    for (const projectId of ['p2', 'p3', 'p4']) {
      activateProject(projectId, chatTree(projectId, [`s${projectId.slice(1)}`]))
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    // p1 fell out of the warm window -> its host and chat panel are unmounted,
    // the heavy transcript maps are released, and only a minimal snapshot stays.
    await waitFor(() => expect(hostOf('p1')).toBeNull())
    expect(hostOf('p2')).not.toBeNull()
    expect(hostOf('p3')).not.toBeNull()
    expect(hostOf('p4')).toHaveAttribute('data-project-tree-state', 'active')
    expect(probes.chatUnmounts.s1).toBe(1)
    await waitFor(() => {
      const state = useAcpStore.getState()
      expect(state.sessions.s1.transcriptReleased).toBe(true)
      expect(state.messages.s1).toBeUndefined()
      expect(state.toolCalls.s1).toBeUndefined()
      expect(state.coldSessionSnapshots.s1).toBeDefined()
    })

    activateProject('p1')
    await waitFor(() => expect(hostOf('p1')).toHaveAttribute('data-project-tree-state', 'active'))
    await waitFor(() => {
      expect(screen.getByTestId('chat-probe-s1')).toHaveAttribute('data-visible', 'true')
      const state = useAcpStore.getState()
      expect(state.sessions.s1.transcriptReleased).toBeUndefined()
      expect(state.messages.s1?.map((entry) => entry.blocks[0]?.text)).toEqual([
        'S1 durable history',
        'S1 durable reply'
      ])
    })
    expect(probes.chatMounts.s1).toBe(2)
    expect(tailLoads).toContain('s1')
  })

  it('cold-unmounts an eligible chat tab within a hot tree, then restores its draft, scroll position and lazy history', async () => {
    const sessions = [1, 2, 3, 4].map((n) => sessionRecord(`s${n}`, 'p1'))
    const s1 = sessions[0]
    seedAcp(sessions, {
      s1: [message('s1-live', 'S1 live message')],
      s2: [message('s2-live', 'S2 live message')],
      s3: [message('s3-live', 'S3 live message')],
      s4: [message('s4-live', 'S4 live message')]
    })
    const s1Payload = payloadFor(s1, ['S1 durable history', 'S1 durable reply'])
    payloads.set(s1.id, s1Payload)
    setCachedSessionPayload(s1.id, s1Payload, { hostConfirmed: true })
    activateProject('p1', chatTree('p1', ['s1', 's2', 's3', 's4']))
    renderTrees()

    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-s1')).toHaveAttribute('data-visible', 'true')
    )
    const initialPanel = screen.getByTestId('chat-probe-s1')
    await waitFor(() => expect(composerEditorIn(initialPanel)).not.toBeNull())
    const editorEl = composerEditorIn(initialPanel)!
    act(() => {
      editorEl.__composerEditor!.commands.setContent(draftFromTokens('unsent cold draft'), {
        emitUpdate: false
      })
    })
    await waitFor(() =>
      expect(docToDisplayText(editorEl.__composerEditor!.state.doc)).toBe('unsent cold draft')
    )

    const viewport = initialPanel.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]'
    )
    await waitFor(() => expect(viewport).not.toBeNull())
    act(() => {
      viewport!.scrollTop = 120
      viewport!.dispatchEvent(new Event('scroll'))
    })

    // Three tab switches push s1 out of the 1-2 warm chat window -> cold.
    switchTab('pane-p1', 's2')
    switchTab('pane-p1', 's3')
    switchTab('pane-p1', 's4')
    await waitFor(() => expect(screen.queryByTestId('chat-probe-s1')).toBeNull())
    await waitFor(() => {
      const state = useAcpStore.getState()
      expect(state.sessions.s1.transcriptReleased).toBe(true)
      expect(state.messages.s1).toBeUndefined()
      const memory = state.coldSessionSnapshots.s1
      expect(memory).toMatchObject({ scrollTop: 120, atBottom: false })
    })
    await waitFor(() =>
      expect(persisted.get(PersistenceKeys.chatDraft('p1', 's1'))).toBe('unsent cold draft')
    )

    switchTab('pane-p1', 's1')
    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-s1')).toHaveAttribute('data-visible', 'true')
    )
    await waitFor(() => {
      const state = useAcpStore.getState()
      expect(state.sessions.s1.transcriptReleased).toBeUndefined()
      expect(
        state.messages.s1?.some((entry) => entry.blocks[0]?.text === 'S1 durable history')
      ).toBe(true)
    })
    expect(tailLoads).toContain('s1')
    const restoredPanel = screen.getByTestId('chat-probe-s1')
    await waitFor(() => {
      const restoredEditor = composerEditorIn(restoredPanel)
      expect(restoredEditor).not.toBeNull()
      expect(docToDisplayText(restoredEditor!.__composerEditor!.state.doc)).toBe(
        'unsent cold draft'
      )
    })
    await waitFor(() => {
      const restoredViewport = restoredPanel.querySelector<HTMLElement>(
        '[data-slot="message-scroller-viewport"]'
      )
      expect(restoredViewport).not.toBeNull()
      expect(restoredViewport!.scrollTop).toBe(120)
    })
  })

  it('pins cold-by-recency trees with live terminal, unsaved editor, running task, approvals, questions, subagents and prewarm handoff', async () => {
    const terminal: Terminal = {
      id: 'term-1',
      projectId: 'p1',
      name: 'shell',
      shell: 'bash',
      ptyId: 'pty-1',
      healthStatus: 'running',
      cwd: '/work/p1'
    }
    const protectedSessions = [
      sessionRecord('s-run', 'p3', { activeTurn: true, openTurnId: 'turn-1' }),
      sessionRecord('s-approve', 'p3'),
      sessionRecord('s-question', 'p3'),
      sessionRecord('s-subagent', 'p3'),
      sessionRecord('launch-1', 'p3', { status: 'initializing' }),
      sessionRecord('idle4', 'p4'),
      sessionRecord('idle5', 'p5'),
      sessionRecord('idle6', 'p6')
    ]
    const sReal = sessionRecord('s-real', 'p3')
    seedAcp(
      [...protectedSessions, sReal],
      {
        's-run': [message('run-m', 'running task transcript')],
        's-approve': [message('approve-m', 'pending approval transcript')],
        's-question': [message('question-m', 'pending question transcript')],
        's-subagent': [message('subagent-m', 'active subagent transcript')],
        'launch-1': [message('launch-m', 'launch handoff transcript')],
        idle4: [message('i4-m', 'idle 4')],
        idle5: [message('i5-m', 'idle 5')],
        idle6: [message('i6-m', 'idle 6')],
        's-real': []
      },
      {
        pendingPermissions: {
          'perm-1': {
            requestId: 'perm-1',
            agentId: 'agent-s-approve',
            sessionId: 's-approve',
            options: [],
            toolCall: null
          }
        },
        pendingQuestions: {
          'q-1': {
            questionId: 'q-1',
            agentId: 'agent-s-question',
            sessionId: 's-question',
            question: 'Pick one',
            options: []
          }
        },
        toolCalls: {
          's-subagent': [
            {
              toolCallId: 'tc-sub',
              title: 'Subagent',
              status: 'in_progress',
              subagent: {
                id: 'sub-1',
                source: 'native',
                activity: 'running',
                caps: { liveProgress: true, transcript: 'none' },
                end: null
              }
            }
          ] as never
        },
        launchingSessionIds: { 'launch-1': true, 's-real': true }
      } as never
    )

    useTerminalStore.setState({ terminals: [terminal], activeTerminalId: 'term-1' } as never)
    useEditorStore.setState({
      openFiles: new Map([
        [
          '/p2/file.ts',
          {
            filePath: '/p2/file.ts',
            kind: 'text',
            content: 'unsaved changed content',
            originalContent: 'original',
            isDirty: true,
            cursorPosition: { line: 1, col: 1 },
            scrollTop: 0,
            viewMode: 'code',
            lastModified: 1,
            revision: 1
          }
        ]
      ]),
      activeFilePath: '/p2/file.ts'
    } as never)

    activateProject(
      'p1',
      treeOf(leafOf('pane-p1', [{ type: 'terminal', id: 'tab-term-1', terminalId: 'term-1' }]))
    )
    renderTrees()
    await waitFor(() => expect(screen.getByTestId('terminal-probe-term-1')).toBeInTheDocument())

    activateProject(
      'p2',
      treeOf(leafOf('pane-p2', [{ type: 'editor', id: 'tab-editor-p2', filePath: '/p2/file.ts' }]))
    )
    await waitFor(() => expect(probes.editorMounts['/p2/file.ts']).toBe(1))
    activateProject(
      'p3',
      chatTree('p3', ['s-run', 's-approve', 's-question', 's-subagent', 'launch-1'])
    )
    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-s-run')).toHaveAttribute('data-visible', 'true')
    )
    activateProject('p4', chatTree('p4', ['idle4']))
    activateProject('p5', chatTree('p5', ['idle5']))
    activateProject('p6', chatTree('p6', ['idle6']))
    await waitFor(() => expect(hostOf('p6')).toHaveAttribute('data-project-tree-state', 'active'))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // p1/p2/p3 are now outside the 2-project warm window, yet every protected
    // tree stays mounted warm and nothing live was cold-released.
    expect(hostOf('p1')).toHaveAttribute('data-project-tree-state', 'hidden')
    expect(hostOf('p2')).toHaveAttribute('data-project-tree-state', 'hidden')
    expect(hostOf('p3')).toHaveAttribute('data-project-tree-state', 'hidden')
    expect(probes.terminalMounts['term-1']).toBe(1)
    expect(probes.terminalUnmounts['term-1'] ?? 0).toBe(0)
    expect(probes.terminalVisible['term-1']).toBe(false)
    expect(useEditorStore.getState().openFiles.get('/p2/file.ts')?.isDirty).toBe(true)
    expect(useEditorStore.getState().openFiles.get('/p2/file.ts')?.content).toBe(
      'unsaved changed content'
    )

    for (const sessionId of ['s-run', 's-approve', 's-question', 's-subagent', 'launch-1']) {
      expect(probes.chatMounts[sessionId]).toBe(1)
      expect(probes.chatUnmounts[sessionId] ?? 0).toBe(0)
      expect(screen.getByTestId(`chat-probe-${sessionId}`)).toHaveAttribute('data-visible', 'false')
      const state = useAcpStore.getState()
      expect(state.sessions[sessionId].transcriptReleased).toBeUndefined()
      expect(state.messages[sessionId]?.length).toBe(1)
    }
    expect(useAcpStore.getState().pendingPermissions['perm-1']).toBeDefined()
    expect(useAcpStore.getState().pendingQuestions['q-1']).toBeDefined()
    expect(useAcpStore.getState().launchingSessionIds['launch-1']).toBe(true)

    // Placeholder -> real session remap keeps the same mounted panel instance
    // (mountKey contract, Item #263) while the launching flag still protects it.
    const before = screen.getByTestId('chat-probe-launch-1')
    act(() => {
      useWorkspaceStore.getState().remapAgentChatSession('launch-1', 's-real')
    })
    const after = screen.getByTestId('chat-probe-s-real')
    expect(after).toBe(before)
    expect(probes.chatMounts['launch-1']).toBe(1)
    expect(probes.chatUnmounts['launch-1'] ?? 0).toBe(0)
  })

  it('live_only keeps all four chats across cold tier switches and switch-back', async () => {
    const transport = createAcpTransport({ force: 'tauri' })
    Object.assign(transport, {
      historyMode: () => 'live_only',
      hostHistoryMode: () => 'live_only'
    })
    _setAcpTransportForTests(transport as unknown as AcpTransport)
    const sessions = [1, 2, 3, 4].map((n) => sessionRecord(`s${n}`, 'p1'))
    seedAcp(sessions, {
      s1: [message('s1-live', 'S1 live message')],
      s2: [message('s2-live', 'S2 live message')],
      s3: [message('s3-live', 'S3 live message')],
      s4: [message('s4-live', 'S4 live message')]
    })
    useAcpStore.setState((s) => ({
      toolCalls: { ...s.toolCalls, s1: [{ toolCallId: 's1-tool', status: 'completed', seq: 2 }] }
    }))
    activateProject('p1', chatTree('p1', ['s1', 's2', 's3', 's4']))
    renderTrees()
    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-s1')).toHaveAttribute('data-visible', 'true')
    )
    for (const id of ['s2', 's3', 's4']) switchTab('pane-p1', id)
    await waitFor(() => expect(screen.queryByTestId('chat-probe-s1')).toBeNull())
    const cold = useAcpStore.getState()
    expect(cold.sessions.s1.transcriptReleased).toBeUndefined()
    expect(cold.messages.s1?.map((entry) => entry.id)).toEqual(['s1-live'])
    expect(cold.toolCalls.s1?.map((call) => call.toolCallId)).toEqual(['s1-tool'])
    switchTab('pane-p1', 's1')
    await waitFor(() =>
      expect(screen.getByTestId('chat-probe-s1')).toHaveAttribute('data-visible', 'true')
    )
    const back = useAcpStore.getState()
    expect(back.messages.s1?.map((entry) => entry.id)).toEqual(['s1-live'])
    expect(back.toolCalls.s1?.map((call) => call.toolCallId)).toEqual(['s1-tool'])
    expect(tailLoads).not.toContain('s1')
  })
})
