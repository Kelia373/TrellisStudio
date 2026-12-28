import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  isWindows: true,
  listen: vi.fn(),
  unlisten: vi.fn(),
  log: vi.fn(),
  window: {
    unminimize: vi.fn(async () => {}),
    setFocus: vi.fn(async () => {})
  },
  callbacks: [] as Array<(event: unknown) => void>
}))

vi.mock('@/lib/platform', () => ({
  get isWindows() {
    return h.isWindows
  },
  isMac: false,
  isLinux: false,
  getPlatformModifier: () => 'ctrl',
  isPlatformModifier: () => false,
  isSecondaryModifier: () => false
}))
vi.mock('@/lib/tauri-event', () => ({
  listen: (name: string, callback: (event: unknown) => void) => h.listen(name, callback)
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: (...args: unknown[]) => h.log(...args) }))
vi.mock('@/lib/tauri-window', () => ({ getCurrentWindow: () => h.window }))

import type { BotGroup } from '@/lib/bot-groups-api'
import { _resetBotReturnProjectForTests } from '@/lib/bot-workspace-exit'
import type { BotView } from '@/lib/bots-api'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import type { SwitchOutcome, SwitchRequest } from '@/lib/project-switch/types'
import { mockAcpSession, type mockSessionIndexEntry } from '@/lib/test-utils/acp'
import { mockProject } from '@/lib/test-utils/store'
import { mockTerminal } from '@/lib/test-utils/terminal'
import { type AcpSession, useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useAgentChatLifetimeStore } from '@/stores/agent-chat-lifetime-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { useTerminalStore } from '@/stores/terminal-store'
import {
  createProjectWorkspace,
  getAllLeafPanes,
  useWorkspaceStore
} from '@/stores/workspace-store'
import { useNotificationClickRouter } from './use-notification-click-router'

const realRefreshBots = useBotWorkspaceStore.getState().refreshBots
const realRefreshHome = useBotGroupsStore.getState().refreshHome

const PA = mockProject({ id: 'pa', name: 'Project A', path: '/pa', isActive: true })
const PB = mockProject({ id: 'pb', name: 'Project B', path: '/pb' })
const BOT: BotView = {
  slug: 'arch',
  name: 'Arch Bot',
  avatar: null,
  engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'same-as-chat',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}
const GROUP: BotGroup = {
  id: 'g1',
  slug: 'group-one',
  name: 'Group One',
  description: '',
  projectIds: [],
  createdAt: 1,
  updatedAt: 1,
  members: [{ groupId: 'g1', botSlug: 'arch', joinedAt: 1 }]
}

let requestSpy: ReturnType<typeof vi.spyOn>
let cancelSpy: ReturnType<typeof vi.spyOn>

function resetStores(): void {
  _resetBotReturnProjectForTests()
  useProjectStore.setState({ projects: [PA, PB], activeProjectId: 'pa' })
  const workspace = createProjectWorkspace()
  useWorkspaceStore.setState({ ...workspace, activeProjectId: 'pa', parkedTrees: {} })
  useAcpStore.setState({ ...FRESH, openHistorySession: vi.fn(async () => {}) })
  useTerminalStore.setState({ terminals: [], activeTerminalId: '', ptyIdIndex: new Map() })
  useQuickChatStore.setState({ view: { mode: 'closed' } })
  useBotWorkspaceStore.setState({
    bots: [BOT],
    loaded: true,
    busySlug: null,
    busyKind: null,
    refreshBots: realRefreshBots
  })
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    loadingHome: {},
    selectedProjectByGroup: {},
    readAtByGroup: {},
    loaded: false,
    refreshing: false,
    refreshHome: realRefreshHome
  })
  useAgentChatLifetimeStore.setState({
    retainedByProject: {},
    activeSessionByProject: {},
    focusSessionByProject: {}
  })
}

function seedSessions(
  sessions: AcpSession[],
  index: ReturnType<typeof mockSessionIndexEntry>[] = []
): void {
  useAcpStore.setState({
    sessions: Object.fromEntries(sessions.map((session) => [session.id, session])),
    sessionIndex: index
  })
}

function chatSessionIds(): string[] {
  return getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) =>
    leaf.tabs
      .filter((tab) => tab.type === 'agent-chat')
      .map((tab) => (tab.type === 'agent-chat' ? tab.sessionId : ''))
  )
}

function dispatch(target: unknown): void {
  for (const callback of [...h.callbacks]) callback({ payload: { target } })
}

function dispatchRawPayload(payload: unknown): void {
  for (const callback of [...h.callbacks]) callback({ payload })
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function mountRouter(): Promise<ReturnType<typeof renderHook>> {
  const rendered = renderHook(() => useNotificationClickRouter())
  await waitFor(() => expect(h.listen).toHaveBeenCalled())
  return rendered
}

function deferredSwitch(): {
  requests: Array<{
    request: SwitchRequest
    resolve: (outcome: SwitchOutcome) => void
  }>
} {
  const requests: Array<{
    request: SwitchRequest
    resolve: (outcome: SwitchOutcome) => void
  }> = []
  requestSpy.mockImplementation((request: SwitchRequest) => {
    if (request.projectId === useWorkspaceStore.getState().activeProjectId) {
      // Mirrors the real coordinator's synchronous noop path.
      request.afterCommit?.()
      return Promise.resolve<SwitchOutcome>('noop')
    }
    return new Promise<SwitchOutcome>((resolve) => {
      requests.push({ request, resolve })
    })
  })
  return { requests }
}

function commitProject(projectId: string): void {
  const workspace = createProjectWorkspace()
  useWorkspaceStore.setState({ ...workspace, activeProjectId: projectId })
}

describe('useNotificationClickRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
    h.isWindows = true
    h.callbacks = []
    h.listen.mockImplementation(async (name: string, callback: (event: unknown) => void) => {
      if (name === 'notification-clicked') h.callbacks.push(callback)
      return h.unlisten
    })
    h.unlisten.mockReset()
    h.window.unminimize.mockReset().mockResolvedValue(undefined)
    h.window.setFocus.mockReset().mockResolvedValue(undefined)
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    resetStores()
    requestSpy = vi
      .spyOn(projectSwitch, 'request')
      .mockImplementation(async () => 'cancelled' as SwitchOutcome)
    cancelSpy = vi.spyOn(projectSwitch, 'cancelPending').mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    _resetBotReturnProjectForTests()
  })

  it('subscribes once to notification-clicked on Windows desktop and unsubscribes on unmount', async () => {
    const { unmount } = await mountRouter()
    expect(h.listen).toHaveBeenCalledTimes(1)
    expect(h.listen).toHaveBeenCalledWith('notification-clicked', expect.any(Function))

    unmount()
    expect(h.unlisten).toHaveBeenCalledTimes(1)

    seedSessions([mockAcpSession({ id: 's-a', projectId: 'pa' })])
    dispatch({ kind: 'chat', sessionId: 's-a' })
    await flushMicrotasks()
    expect(chatSessionIds()).toEqual([])
  })

  it('cleans up a listener that resolves after unmount', async () => {
    let resolveListen: ((fn: () => void) => void) | undefined
    h.listen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve
        })
    )
    const { unmount } = renderHook(() => useNotificationClickRouter())
    await waitFor(() => expect(h.listen).toHaveBeenCalledTimes(1))
    unmount()
    resolveListen?.(h.unlisten)
    await flushMicrotasks()
    expect(h.unlisten).toHaveBeenCalledTimes(1)
  })

  it('does not subscribe outside Tauri or on non-Windows platforms', async () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    const first = renderHook(() => useNotificationClickRouter())
    await flushMicrotasks()
    expect(h.listen).not.toHaveBeenCalled()
    first.unmount()

    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    h.isWindows = false
    const second = renderHook(() => useNotificationClickRouter())
    await flushMicrotasks()
    expect(h.listen).not.toHaveBeenCalled()
    second.unmount()
    h.isWindows = true
  })

  it('opens a same-project chat idempotently and ignores malformed or invalid targets', async () => {
    seedSessions([mockAcpSession({ id: 's-a', projectId: 'pa' })])
    await mountRouter()

    await act(async () => {
      dispatch(null)
      dispatchRawPayload({ target: { kind: 'chat' } })
      dispatch({ kind: 'terminal', terminalId: '' })
      dispatch({ kind: 'needs-you', botSlug: 'arch', itemId: 'i1' })
      dispatch({ kind: 'chat', sessionId: 's-missing' })
      dispatch({ kind: 'chat', sessionId: 's-a' })
      dispatch({ kind: 'chat', sessionId: 's-a' })
    })
    await flushMicrotasks()

    expect(chatSessionIds()).toEqual(['s-a'])
    expect(requestSpy).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('pa')
  })

  it('switches to an owning project through the coordinator, opens once after commit, and keeps the old tree clean', async () => {
    seedSessions([mockAcpSession({ id: 's-b', projectId: 'pb' })])
    const pending = deferredSwitch()
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-b' })
      dispatch({ kind: 'chat', sessionId: 's-b' })
    })
    expect(pending.requests).toHaveLength(1)
    expect(pending.requests[0].request).toMatchObject({
      kind: 'open',
      projectId: 'pb',
      afterCommit: expect.any(Function)
    })
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(useProjectStore.getState().activeProjectId).toBe('pb')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('pa')
    expect(chatSessionIds()).toEqual([])

    commitProject('pb')
    await act(async () => {
      pending.requests[0].request.afterCommit?.()
      pending.requests[0].resolve('committed')
    })
    await flushMicrotasks()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('pb')
    expect(chatSessionIds()).toEqual(['s-b'])
    expect(useAgentChatLifetimeStore.getState().focusSessionByProject.pb).toBe('s-b')
  })

  it('supersedes a stale chat switch when a newer notification click lands and never opens the late chat', async () => {
    seedSessions([mockAcpSession({ id: 's-b', projectId: 'pb' })])
    useTerminalStore.setState({
      terminals: [
        mockTerminal({ id: 'term-a', projectId: 'pa', name: 'A', needsAttention: true }),
        mockTerminal({ id: 'term-other', projectId: 'pb', name: 'Other' })
      ],
      activeTerminalId: 'term-other',
      ptyIdIndex: new Map()
    })
    const pending = deferredSwitch()
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-b' })
    })
    expect(pending.requests).toHaveLength(1)

    await act(async () => {
      dispatch({ kind: 'terminal', terminalId: 'term-a' })
    })
    await flushMicrotasks()
    expect(cancelSpy).toHaveBeenCalledWith('pb')
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-a')
    expect(
      useTerminalStore.getState().terminals.find((terminal) => terminal.id === 'term-a')
        ?.needsAttention
    ).toBeFalsy()

    await act(async () => {
      // Even if an old coordinator callback fires late, the superseded click must not steal the screen.
      pending.requests[0].request.afterCommit?.()
      pending.requests[0].resolve('superseded')
    })
    await flushMicrotasks()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('pa')
    expect(chatSessionIds()).toEqual([])
  })

  it('routes bot chats to the bot workspace, group chats to the group workspace, and quick chats to the quick view', async () => {
    const refreshHome = vi.fn(async () => ({
      group: GROUP,
      items: [],
      messages: []
    }))
    useBotGroupsStore.setState({ groups: [GROUP], loaded: true, refreshHome })
    seedSessions([
      mockAcpSession({ id: 's-bot', projectId: '__unassigned__', botSlug: 'arch' }),
      mockAcpSession({
        id: 's-group',
        projectId: '__unassigned__',
        botSlug: 'arch',
        botSessionKind: 'group',
        refId: 'group:g1'
      }),
      mockAcpSession({ id: 's-quick', projectId: '__unassigned__', kind: 'quick' })
    ])
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-bot' })
    })
    await flushMicrotasks()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(chatSessionIds()).toEqual(['s-bot'])

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-group' })
    })
    await flushMicrotasks()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('group:g1')
    expect(refreshHome).toHaveBeenCalledWith('g1')

    commitProject('pa')
    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-quick' })
    })
    await flushMicrotasks()
    expect(useQuickChatStore.getState().view).toEqual({ mode: 'chat', sessionId: 's-quick' })
    expect(useWorkspaceStore.getState().activeProjectId).toBe('pa')
    expect(chatSessionIds()).toEqual([])
  })

  it('fails closed for stale sessions, unknown ownership, deleted bots/groups, and missing terminals/projects', async () => {
    seedSessions([
      mockAcpSession({ id: 's-unknown-owner', projectId: '' }),
      mockAcpSession({ id: 's-deleted-project', projectId: 'gone-project' }),
      mockAcpSession({ id: 's-deleted-bot', projectId: '__unassigned__', botSlug: 'deleted' }),
      mockAcpSession({
        id: 's-missing-group',
        projectId: '__unassigned__',
        botSlug: 'arch',
        botSessionKind: 'group',
        refId: 'group:missing'
      })
    ])
    useTerminalStore.setState({
      terminals: [
        mockTerminal({ id: 'term-other', projectId: 'pa', name: 'Other' }),
        mockTerminal({
          id: 'term-stale-project',
          projectId: 'gone-project',
          name: 'Stale',
          needsAttention: true
        })
      ],
      activeTerminalId: 'term-other',
      ptyIdIndex: new Map()
    })
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-missing' })
      dispatch({ kind: 'chat', sessionId: 's-unknown-owner' })
      dispatch({ kind: 'chat', sessionId: 's-deleted-project' })
      dispatch({ kind: 'chat', sessionId: 's-deleted-bot' })
      dispatch({ kind: 'chat', sessionId: 's-missing-group' })
      dispatch({ kind: 'terminal', terminalId: 'term-missing' })
      dispatch({ kind: 'terminal', terminalId: 'term-stale-project' })
    })
    await flushMicrotasks()

    expect(requestSpy).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('pa')
    expect(chatSessionIds()).toEqual([])
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-other')
    expect(
      useTerminalStore.getState().terminals.find((terminal) => terminal.id === 'term-stale-project')
        ?.needsAttention
    ).toBe(true)
    expect(h.window.setFocus).not.toHaveBeenCalled()
  })

  it('validates a late bot-list refresh against the current session and view before opening', async () => {
    let resolveRefresh: ((bots: BotView[]) => void) | undefined
    const refreshBots = vi.fn(
      () =>
        new Promise<BotView[]>((resolve) => {
          resolveRefresh = resolve
        })
    )
    useBotWorkspaceStore.setState({ bots: [], loaded: false, refreshBots })
    seedSessions([mockAcpSession({ id: 's-bot', projectId: '__unassigned__', botSlug: 'arch' })])
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-bot' })
    })
    await waitFor(() => expect(refreshBots).toHaveBeenCalledTimes(1))

    // The user moves to another project while the bot list is still loading.
    commitProject('pb')
    useProjectStore.setState({ activeProjectId: 'pb' })
    await act(async () => {
      resolveRefresh?.([BOT])
    })
    await flushMicrotasks()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('pb')
    expect(chatSessionIds()).toEqual([])
  })

  it('aborts an in-flight bot-list refresh on unmount and opens nothing late', async () => {
    let resolveRefresh: ((bots: BotView[]) => void) | undefined
    const refreshBots = vi.fn(
      () =>
        new Promise<BotView[]>((resolve) => {
          resolveRefresh = resolve
        })
    )
    useBotWorkspaceStore.setState({ bots: [], loaded: false, refreshBots })
    seedSessions([mockAcpSession({ id: 's-bot', projectId: '__unassigned__', botSlug: 'arch' })])
    const { unmount } = await mountRouter()
    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-bot' })
    })
    await waitFor(() => expect(refreshBots).toHaveBeenCalledTimes(1))

    unmount()
    await act(async () => {
      resolveRefresh?.([BOT])
    })
    await flushMicrotasks()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('pa')
    expect(chatSessionIds()).toEqual([])
  })

  it('opens a bot chat after a successful bot-list refresh', async () => {
    const refreshBots = vi.fn(async () => [BOT])
    useBotWorkspaceStore.setState({ bots: [], loaded: false, refreshBots })
    seedSessions([mockAcpSession({ id: 's-bot', projectId: '__unassigned__', botSlug: 'arch' })])
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'chat', sessionId: 's-bot' })
    })
    await flushMicrotasks()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(chatSessionIds()).toEqual(['s-bot'])
  })

  it('switches a terminal target across projects via the coordinator and clears attention only after commit', async () => {
    useTerminalStore.setState({
      terminals: [
        mockTerminal({ id: 'term-other', projectId: 'pa', name: 'Other' }),
        mockTerminal({
          id: 'term-b',
          projectId: 'pb',
          name: 'Build',
          needsAttention: true
        })
      ],
      activeTerminalId: 'term-other',
      ptyIdIndex: new Map()
    })
    const pending = deferredSwitch()
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'terminal', terminalId: 'term-b' })
    })
    expect(pending.requests).toHaveLength(1)
    expect(pending.requests[0].request).toMatchObject({
      kind: 'open',
      projectId: 'pb',
      afterCommit: expect.any(Function)
    })
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-other')
    expect(
      useTerminalStore.getState().terminals.find((terminal) => terminal.id === 'term-b')
        ?.needsAttention
    ).toBe(true)

    commitProject('pb')
    await act(async () => {
      pending.requests[0].request.afterCommit?.()
      pending.requests[0].resolve('committed')
    })
    await flushMicrotasks()

    expect(useTerminalStore.getState().activeTerminalId).toBe('term-b')
    expect(
      useTerminalStore.getState().terminals.find((terminal) => terminal.id === 'term-b')
        ?.needsAttention
    ).toBe(false)
    expect(h.window.unminimize).toHaveBeenCalled()
    expect(h.window.setFocus).toHaveBeenCalled()
  })

  it('keeps a pending terminal reminder when a newer click supersedes its project switch', async () => {
    useTerminalStore.setState({
      terminals: [
        mockTerminal({
          id: 'term-b',
          projectId: 'pb',
          name: 'Background',
          needsAttention: true
        }),
        mockTerminal({ id: 'term-a', projectId: 'pa', name: 'Active' })
      ],
      activeTerminalId: 'term-a',
      ptyIdIndex: new Map()
    })
    const pending = deferredSwitch()
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'terminal', terminalId: 'term-b' })
    })
    await act(async () => {
      dispatch({ kind: 'terminal', terminalId: 'term-a' })
    })
    await flushMicrotasks()
    expect(cancelSpy).toHaveBeenCalledWith('pb')
    expect(useTerminalStore.getState().activeTerminalId).toBe('term-a')
    expect(
      useTerminalStore.getState().terminals.find((terminal) => terminal.id === 'term-a')
        ?.needsAttention
    ).toBeFalsy()
    h.window.setFocus.mockClear()

    await act(async () => {
      pending.requests[0].request.afterCommit?.()
      pending.requests[0].resolve('superseded')
    })
    await flushMicrotasks()

    expect(useTerminalStore.getState().activeTerminalId).toBe('term-a')
    expect(
      useTerminalStore.getState().terminals.find((terminal) => terminal.id === 'term-b')
        ?.needsAttention
    ).toBe(true)
    expect(h.window.setFocus).not.toHaveBeenCalled()
  })

  it('does not clear a terminal reminder if the terminal disappears before its switch commits', async () => {
    useTerminalStore.setState({
      terminals: [
        mockTerminal({ id: 'term-other', projectId: 'pa', name: 'Other' }),
        mockTerminal({
          id: 'term-b',
          projectId: 'pb',
          name: 'Closed',
          needsAttention: true
        })
      ],
      activeTerminalId: 'term-other',
      ptyIdIndex: new Map()
    })
    const pending = deferredSwitch()
    await mountRouter()

    await act(async () => {
      dispatch({ kind: 'terminal', terminalId: 'term-b' })
    })
    useTerminalStore.setState((state) => ({
      terminals: state.terminals.filter((terminal) => terminal.id !== 'term-b')
    }))
    commitProject('pb')
    await act(async () => {
      pending.requests[0].request.afterCommit?.()
      pending.requests[0].resolve('committed')
    })
    await flushMicrotasks()

    expect(useTerminalStore.getState().activeTerminalId).toBe('term-other')
    expect(h.window.setFocus).not.toHaveBeenCalled()
  })
})
