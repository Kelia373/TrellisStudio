import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  isWindows: true,
  persistenceRead: vi.fn(),
  persistenceWrite: vi.fn(async () => ({ success: true })),
  persistenceWriteDebounced: vi.fn(async () => ({ success: true })),
  persistenceDelete: vi.fn(async () => ({ success: true })),
  persistenceFlush: vi.fn(async () => ({ success: true })),
  readFile: vi.fn(async () => ({ success: true, data: { content: '', modifiedAt: 1 } })),
  writeFile: vi.fn(async () => ({ success: true })),
  grantFsScope: vi.fn(async () => ({ success: true })),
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
vi.mock('@/lib/tauri-window', () => ({ getCurrentWindow: () => h.window }))
vi.mock('@/lib/log-api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/log-api')>()
  return { ...actual, logFrontendError: (...args: unknown[]) => h.log(...args) }
})
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: h.persistenceRead,
      write: h.persistenceWrite,
      writeDebounced: h.persistenceWriteDebounced,
      delete: h.persistenceDelete,
      flushPendingWrites: h.persistenceFlush,
      readStamped: vi.fn(async () => ({ success: false, code: 'KEY_NOT_FOUND' })),
      watchShared: vi.fn(() => () => {})
    },
    filesystemApi: {
      ...actual.filesystemApi,
      readFile: h.readFile,
      writeFile: h.writeFile,
      grantFsScope: h.grantFsScope
    }
  }
})
vi.mock('@/hooks/useTerminalAutoSave', () => ({
  loadPersistedTerminals: vi.fn(async () => null)
}))

import { editorStateKey } from '@/hooks/editor-persistence/types'
import { useEditorPersistence } from '@/hooks/use-editor-persistence'
import type { BotGroup } from '@/lib/bot-groups-api'
import { _resetBotReturnProjectForTests } from '@/lib/bot-workspace-exit'
import type { BotView } from '@/lib/bots-api'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { useProjectSwitchStatus } from '@/lib/project-switch/status-store'
import { mockAcpSession } from '@/lib/test-utils/acp'
import { mockProject } from '@/lib/test-utils/store'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useAgentChatLifetimeStore } from '@/stores/agent-chat-lifetime-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useEditorStore } from '@/stores/editor-store'
import { useProjectStore } from '@/stores/project-store'
import {
  createProjectWorkspace,
  getAllLeafPanes,
  useWorkspaceStore
} from '@/stores/workspace-store'
import { useNotificationClickRouter } from './use-notification-click-router'

const P1 = mockProject({ id: 'p1', name: 'Project 1', path: '/p1', isActive: true })
const P2 = mockProject({ id: 'p2', name: 'Project 2', path: '/p2' })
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

let resolveP2Reads: Array<(value: unknown) => void> = []

function resetStores(): void {
  _resetBotReturnProjectForTests()
  useProjectSwitchStatus.setState({ pending: null, failed: null })
  useProjectStore.setState({ projects: [P1, P2], activeProjectId: 'p1', isLoaded: true })
  const workspace = createProjectWorkspace()
  useWorkspaceStore.setState({ ...workspace, activeProjectId: 'p1', parkedTrees: {} })
  useAcpStore.setState({
    ...FRESH,
    sessions: {
      s1: mockAcpSession({ id: 's1', projectId: 'p1' }),
      s2: mockAcpSession({ id: 's2', projectId: 'p2' }),
      sOther: mockAcpSession({ id: 'sOther', projectId: 'p2' })
    },
    openHistorySession: vi.fn(async () => {})
  })
  useAgentChatLifetimeStore.setState({
    retainedByProject: {},
    activeSessionByProject: {},
    focusSessionByProject: {}
  })
  useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
  useBotWorkspaceStore.setState({
    bots: [BOT],
    loaded: true,
    busySlug: null,
    busyKind: null
  })
  useBotGroupsStore.setState({
    groups: [GROUP],
    homesByGroup: { g1: { group: GROUP, items: [], messages: [] } },
    loadingHome: {},
    loaded: true,
    refreshing: false,
    refreshHome: vi.fn(async () => ({
      group: GROUP,
      items: [],
      messages: []
    }))
  })
  resolveP2Reads = []
  h.persistenceRead.mockReset()
  h.persistenceRead.mockImplementation((key: string) => {
    if (key === editorStateKey('p2')) {
      return new Promise((resolve) => {
        resolveP2Reads.push(resolve)
      })
    }
    return Promise.resolve({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
  })
}

function RealWiringHost(): null {
  const projectId = useProjectStore((state) => state.activeProjectId)
  useEditorPersistence(projectId)
  useNotificationClickRouter()
  return null
}

function dispatchTarget(target: unknown): void {
  for (const callback of [...h.callbacks]) callback({ payload: { target } })
}

async function mountHost(): Promise<void> {
  render(<RealWiringHost />)
  await waitFor(() => expect(h.listen).toHaveBeenCalled())
  await waitFor(() => expect(h.callbacks.length).toBeGreaterThan(0))
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  })
}

function activeChatSessionIds(): string[] {
  return getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) =>
    leaf.tabs
      .filter((tab) => tab.type === 'agent-chat')
      .map((tab) => (tab.type === 'agent-chat' ? tab.sessionId : ''))
  )
}

async function startSlowNotificationSwitchToP2(): Promise<void> {
  await mountHost()
  await act(async () => {
    dispatchTarget({ kind: 'chat', sessionId: 's2' })
  })
  await waitFor(() => expect(resolveP2Reads).toHaveLength(1))
  expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
  expect(useProjectStore.getState().activeProjectId).toBe('p2')
}

describe('useNotificationClickRouter with the real project-switch coordinator and wiring', () => {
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
    h.persistenceWrite.mockResolvedValue({ success: true })
    h.persistenceWriteDebounced.mockResolvedValue({ success: true })
    h.persistenceDelete.mockResolvedValue({ success: true })
    h.persistenceFlush.mockResolvedValue({ success: true })
    h.readFile.mockResolvedValue({ success: true, data: { content: '', modifiedAt: 1 } })
    h.writeFile.mockResolvedValue({ success: true })
    h.grantFsScope.mockResolvedValue({ success: true })
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    resetStores()
  })

  afterEach(() => {
    cleanup()
    projectSwitch.cancelPending('p2')
    vi.restoreAllMocks()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    _resetBotReturnProjectForTests()
  })

  function assertNoResidualP2Target(): void {
    const lifetime = useAgentChatLifetimeStore.getState()
    expect(lifetime.focusSessionByProject.p2).toBeUndefined()
    expect(lifetime.retainedByProject.p2 ?? []).not.toContain('s2')
  }

  it('does not late-commit or leave requestFocus when the user enters a group during the slow switch', async () => {
    await startSlowNotificationSwitchToP2()

    act(() => {
      useBotGroupsStore.getState().enterGroupWorkspace(GROUP)
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe('group:g1')
    await act(async () => {
      resolveP2Reads[0]({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })
    await settle()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('group:g1')
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
    expect(activeChatSessionIds()).toEqual([])
    assertNoResidualP2Target()
  })

  it('does not late-commit or leave requestFocus when the user enters a bot during the slow switch', async () => {
    await startSlowNotificationSwitchToP2()

    act(() => {
      useBotWorkspaceStore.getState().enterBotWorkspace(BOT)
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    await act(async () => {
      resolveP2Reads[0]({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })
    await settle()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
    expect(activeChatSessionIds()).toEqual([])
    assertNoResidualP2Target()
  })

  it('aborts the slow switch without stealing the screen when the target session becomes invalid', async () => {
    await startSlowNotificationSwitchToP2()

    act(() => {
      const state = useAcpStore.getState()
      const { s2: _removed, ...sessions } = state.sessions
      useAcpStore.setState({ sessions })
    })
    await act(async () => {
      resolveP2Reads[0]({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })
    await settle()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
    expect(useProjectSwitchStatus.getState().pending).toBeNull()
    expect(activeChatSessionIds()).toEqual([])
    assertNoResidualP2Target()
  })

  it('keeps a newer intent in the same target project and cleans the abandoned notification focus/retention', async () => {
    await startSlowNotificationSwitchToP2()
    await act(async () => {
      dispatchTarget({ kind: 'chat', sessionId: 'sOther' })
    })
    await waitFor(() => expect(resolveP2Reads).toHaveLength(2))
    // The first request was canceled; its late hydration must not clear the newer intent's focus.
    await act(async () => {
      resolveP2Reads[0]({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })
    await settle()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(useAgentChatLifetimeStore.getState().focusSessionByProject.p2).toBe('sOther')
    expect(useAgentChatLifetimeStore.getState().retainedByProject.p2 ?? []).not.toContain('s2')

    await act(async () => {
      resolveP2Reads[1]({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })
    await settle()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('p2')
    expect(activeChatSessionIds()).toEqual(['sOther'])
    expect(useAgentChatLifetimeStore.getState().focusSessionByProject.p2).toBeUndefined()
  })

  it('supersedes the slow switch on a new intent in the current project without late steal or residual focus', async () => {
    await startSlowNotificationSwitchToP2()
    await act(async () => {
      dispatchTarget({ kind: 'chat', sessionId: 's1' })
    })
    await settle()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(activeChatSessionIds()).toEqual(['s1'])

    await act(async () => {
      resolveP2Reads[0]({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })
    await settle()

    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
    expect(activeChatSessionIds()).toEqual(['s1'])
    assertNoResidualP2Target()
  })
})
