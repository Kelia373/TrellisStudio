import type { AutomationId, NodeId, RunId } from '@shared/types/automation.types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editorStateKey } from '@/hooks/editor-persistence/types'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import type { BotItem } from '@/lib/bot-items-api'
import { leaveBotWorkspace } from '@/lib/bot-workspace-exit'
import { automationWith, detailWith, runWith } from '@/lib/test-utils/automation-fixtures'
import { botWorkspaceId, groupWorkspaceId } from '@/lib/workspace-target'

const { itemApi, automationApi, mailApi, sessionApi, persistence, filesystem } = vi.hoisted(() => ({
  itemApi: {
    answerBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    cancelBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    commentBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    doneBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    getBotItem: vi.fn(async () => ({ ok: true, data: { item: null, events: [] } })),
    listBotItems: vi.fn(async () => ({ ok: true, data: [] }))
  },
  automationApi: {
    createBotAutomation: vi.fn(async () => ({ success: true, data: {} })),
    decideAutomationApproval: vi.fn(async () => ({ success: true, data: true })),
    getAutomation: vi.fn(async () => ({ success: false, error: 'not loaded' })),
    getAutomationRunSteps: vi.fn(async () => ({ success: true, data: [] })),
    listBotAutomations: vi.fn(async () => ({ success: true, data: [] })),
    listAutomationRuns: vi.fn(async () => ({ success: true, data: [] })),
    onAutomationChanged: vi.fn(() => () => {}),
    runAutomationNow: vi.fn(async () => ({ success: true, data: { id: 'run-1' } })),
    setAutomationEnabled: vi.fn(async () => ({ success: true, data: undefined }))
  },
  mailApi: {
    listBotMail: vi.fn(async () => ({ ok: true, data: [] })),
    getBotMailThread: vi.fn(async () => ({
      ok: true,
      data: { threadId: 't1', messages: [] }
    }))
  },
  sessionApi: {
    loadSessionPayload: vi.fn(async () => ({ messages: [] }))
  },
  persistence: {
    read: vi.fn(),
    write: vi.fn(async () => ({ success: true })),
    writeDebounced: vi.fn(async () => ({ success: true })),
    delete: vi.fn(async () => ({ success: true })),
    flushPendingWrites: vi.fn(async () => ({ success: true }))
  },
  filesystem: {
    readFile: vi.fn(async () => ({ success: true, data: { content: '', modifiedAt: 1 } })),
    writeFile: vi.fn(async () => ({ success: true }))
  }
}))

vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...itemApi }
})
vi.mock('@/lib/automation-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/automation-api')>('@/lib/automation-api')
  return { ...actual, ...automationApi }
})
vi.mock('@/lib/bot-mail-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-mail-api')>('@/lib/bot-mail-api')
  return { ...actual, ...mailApi }
})
vi.mock('@/lib/acp-history-persistence', async () => {
  const actual = await vi.importActual<typeof import('@/lib/acp-history-persistence')>(
    '@/lib/acp-history-persistence'
  )
  return { ...actual, loadSessionPayload: sessionApi.loadSessionPayload }
})
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    persistenceApi: persistence,
    filesystemApi: { ...actual.filesystemApi, ...filesystem }
  }
})
vi.mock('@/hooks/useTerminalAutoSave', () => ({
  loadPersistedTerminals: vi.fn(async () => null)
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() }
}))

import { useAutomationFocus } from '@/components/automations/automation-focus'
import { useEditorPersistence } from '@/hooks/use-editor-persistence'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useEditorStore } from '@/stores/editor-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import {
  automationsTabId,
  createProjectWorkspace,
  useWorkspaceStore
} from '@/stores/workspace-store'
import { BotHomePanel } from './BotHomePanel'
import { HomeOriginReturnBanner } from './HomeOriginReturnBanner'
import { resetHomeNavigationForTests } from './home-navigation'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeItem(overrides: Partial<BotItem> & Pick<BotItem, 'id' | 'botSlug'>): BotItem {
  return {
    title: `Todo ${overrides.id}`,
    doneMeans: '',
    description: '',
    status: 'needs_you',
    pendingAsk: { question: `Approve ${overrides.id}?`, options: ['Allow'] },
    links: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  }
}

function makeBot(slug: string, name: string): never {
  return {
    slug,
    name,
    engineBinding: { kind: 'acp' },
    memoryMode: 'trellis',
    includeUserMd: true,
    mcpMode: 'inherit',
    mcpServerIds: [],
    skillMode: 'inherit',
    skillNames: [],
    permissionBias: 'same-as-chat',
    enabled: true,
    extraArgs: [],
    soulBytes: 0,
    folderPath: `/tmp/${slug}`,
    memoryLines: 0,
    skills: []
  } as never
}

function makeGroup(id: string, name: string): BotGroup {
  return {
    id,
    slug: `slug-${id}`,
    name,
    description: '',
    projectIds: ['p1', 'p2'],
    createdAt: 1,
    updatedAt: 2,
    members: [{ groupId: id, botSlug: 'arch', joinedAt: 1 }]
  }
}

const gateGraph = {
  nodes: [
    {
      id: 'gate' as NodeId,
      label: 'Approve?',
      spec: { kind: 'approval' as const, message: 'Ship?', timeout_ms: 3_600_000 }
    }
  ],
  edges: []
}

const p2Automation = automationWith({
  id: 'auto-p2' as AutomationId,
  project_id: 'p2',
  bot_slug: 'arch',
  name: 'P2 gate',
  graph: gateGraph,
  layout: {}
})

const p2Run = runWith({
  id: 'run-p2' as RunId,
  automation_id: p2Automation.id,
  graph: gateGraph,
  status: 'running',
  finished_at: null,
  stop_reason: null,
  summary: null,
  conversation_id: null,
  worktree_id: null,
  parked: { node_id: 'gate' as NodeId, iteration: null, until: 9_999 }
})

function RealWiringHost(): React.JSX.Element {
  const projectId = useProjectStore((state) => state.activeProjectId)
  useEditorPersistence(projectId)
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeProjectId)
  return (
    <>
      <HomeOriginReturnBanner />
      {activeWorkspaceId === botWorkspaceId('arch') ? (
        <BotHomePanel botSlug="arch" />
      ) : (
        <div data-testid="real-wiring-other" data-workspace={activeWorkspaceId} />
      )}
    </>
  )
}

const p1 = { id: 'p1', name: 'Alpha', color: 'blue' as const, path: '/repo/alpha', isGitRepo: true }
const p2 = { id: 'p2', name: 'Beta', color: 'blue' as const, path: '/repo/beta', isGitRepo: true }
const p1File = {
  filePath: '/repo/alpha/a.ts',
  content: 'p1 content',
  kind: 'text',
  originalContent: 'p1 content',
  isDirty: false,
  language: 'typescript',
  lastModified: 1,
  viewMode: 'code',
  cursorPosition: { line: 1, col: 1 },
  scrollTop: 0,
  operationStatus: 'idle'
}

beforeEach(() => {
  resetHomeNavigationForTests()
  vi.clearAllMocks()
  itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  automationApi.getAutomation.mockResolvedValue({ success: false, error: 'not loaded' })
  automationApi.listAutomationRuns.mockResolvedValue({ success: true, data: [] })
  automationApi.listBotAutomations.mockResolvedValue({ success: true, data: [] })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] })
  persistence.read.mockReset()
  persistence.read.mockResolvedValue({ success: false })
  persistence.writeDebounced.mockResolvedValue({ success: true })
  persistence.flushPendingWrites.mockResolvedValue({ success: true })
  useAutomationFocus.setState({ requests: {}, runRequests: {} } as never)
  useBotItemsStore.setState({ itemsBySlug: {}, loaded: {}, refreshing: {} })
  useAcpStore.setState({ sessionIndex: [], pendingPermissions: {} })
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: vi.fn(async () => undefined)
  })
  useBotWorkspaceStore.setState({ bots: [makeBot('arch', 'Arch')], loaded: true })
  useProjectStore.setState({ projects: [p1, p2], activeProjectId: 'p1' })
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: 'p1',
    parkedTrees: {}
  })
  useEditorStore.setState({
    openFiles: new Map([['/repo/alpha/a.ts', p1File as never]]),
    activeFilePath: '/repo/alpha/a.ts'
  })
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'unavailable',
    sidePanelVisible: true,
    lastColumnTabByProject: {}
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  resetHomeNavigationForTests()
  useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
})

describe('Home origin navigation under real coordinator/wiring', () => {
  it('keeps project-store selection, visible tree and editors consistent when a slow project switch is cancelled by group switching and exiting the group', async () => {
    const p2Read = deferred<{ success: boolean }>()
    persistence.read.mockImplementation((key: string) =>
      key === editorStateKey('p2') ? p2Read.promise : Promise.resolve({ success: false })
    )
    const item = makeItem({
      id: 'slow-approval',
      botSlug: 'arch',
      title: 'Slow p2 approval',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-p2',
          run_id: 'run-p2',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(p2Automation)
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [p2Run]
    })
    const group = makeGroup('g2', 'Crew Two')
    const groupHome: BotGroupHome = { group, items: [], messages: [] }
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g2: groupHome },
      refreshHome: vi.fn(async () => groupHome)
    })
    const p1Root = useWorkspaceStore.getState().root

    render(<RealWiringHost />)
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('p1'))
    act(() => {
      useBotWorkspaceStore.getState().enterBotWorkspace(makeBot('arch', 'Arch'))
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-slow-approval-0'))

    await waitFor(() => expect(useProjectStore.getState().activeProjectId).toBe('p2'))
    await waitFor(() => expect(persistence.read).toHaveBeenCalledWith(editorStateKey('p2')))
    // Direct bot -> project B switch: the old project A tree is never flashed
    // in between; the Bot tree stays visible until B's hydration commits.
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))

    // User switches to the group instead of waiting for the slow p2 hydration.
    act(() => {
      useBotGroupsStore.getState().enterGroupWorkspace(group)
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))
    await waitFor(() => expect(useProjectStore.getState().activeProjectId).toBe('p1'))
    // Restoring the project-store selection must not kick the user out of the
    // group they just chose.
    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))

    // User exits the group while the stale p2 hydration is still pending.
    act(() => {
      expect(leaveBotWorkspace()).toBe(true)
    })
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('p1'))
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
    expect(useEditorStore.getState().openFiles.has('/repo/alpha/a.ts')).toBe(true)

    // Late p2 hydration resolves; it must not commit or steal the visible tree.
    await act(async () => {
      p2Read.resolve({ success: false })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(useWorkspaceStore.getState().root).toBe(p1Root)
    expect(useProjectStore.getState().activeProjectId).toBe('p1')
    expect(useEditorStore.getState().openFiles.has('/repo/alpha/a.ts')).toBe(true)
    expect(useWorkspaceStore.getState().parkedTrees.p2).toBeUndefined()
    expect(useWorkspaceStore.getState().parkedTrees[groupWorkspaceId('g2')]).toBeDefined()
    expect(useAutomationFocus.getState().runRequests.p2).toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('enters a valid approval target project even when there is no previously selected project', async () => {
    useProjectStore.setState({ projects: [p2], activeProjectId: '' })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })
    const item = makeItem({
      id: 'no-previous-approval',
      botSlug: 'arch',
      title: 'No previous project target',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-p2',
          run_id: 'run-p2',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(p2Automation)
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [p2Run]
    })

    render(<RealWiringHost />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-no-previous-approval-0'))

    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('p2'))
    expect(useProjectStore.getState().activeProjectId).toBe('p2')
    expect(useWorkspaceStore.getState().root.type).toBe('leaf')
    if (useWorkspaceStore.getState().root.type === 'leaf') {
      expect(useWorkspaceStore.getState().root.activeTabId).toBe(automationsTabId('p2'))
    }
    expect(useAutomationFocus.getState().runRequests.p2).toMatchObject({
      automationId: 'auto-p2',
      run: { id: 'run-p2', automation_id: 'auto-p2' }
    })
    expect(toast.error).not.toHaveBeenCalled()
  })
})
