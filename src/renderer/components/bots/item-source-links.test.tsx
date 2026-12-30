import type { AutomationId, NodeId, RunId } from '@shared/types/automation.types'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import type { BotItem } from '@/lib/bot-items-api'
import type { BotMail, BotMailThread } from '@/lib/bot-mail-api'
import { resetItemActionLocks } from '@/lib/item-action-locks'
import { botWorkspaceId, groupWorkspaceId, parseWorkspaceTarget } from '@/lib/workspace-target'

const { itemApi, automationApi, mailApi, sessionApi } = vi.hoisted(() => ({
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
    getAutomation: vi.fn(async () => ({ success: false, error: 'automation not loaded' })),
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
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() }
}))

import { useAutomationFocus } from '@/components/automations/automation-focus'
import {
  _resetBotReturnProjectForTests,
  leaveBotWorkspace,
  rememberBotReturnProject
} from '@/lib/bot-workspace-exit'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { emptyStagedProject, type StagedProject } from '@/lib/project-switch/types'
import { setRouterNavigate } from '@/lib/router-navigate'
import { automationWith, detailWith, runWith } from '@/lib/test-utils/automation-fixtures'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import {
  automationsTabId,
  createProjectWorkspace,
  useWorkspaceStore
} from '@/stores/workspace-store'
import { BotHomePanel } from './BotHomePanel'
import { GroupHomePanel } from './GroupHomePanel'
import { HomeOriginReturnBanner } from './HomeOriginReturnBanner'
import { resetHomeNavigationForTests, useHomeNavigation } from './home-navigation'

const { openBotChat: originalOpenBotChat, refreshBots: originalRefreshBots } =
  useBotWorkspaceStore.getState()
const originalRefreshHome = useBotGroupsStore.getState().refreshHome

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeGroup(id: string, name: string): BotGroup {
  return {
    id,
    slug: `slug-${id}`,
    name,
    description: '',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: [{ groupId: id, botSlug: 'writer', joinedAt: 1 }]
  }
}

function makeHome(group: BotGroup, items: BotItem[]): BotGroupHome {
  return { group, items, messages: [] }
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

function makeMail(overrides: Partial<BotMail> & Pick<BotMail, 'id' | 'threadId'>): BotMail {
  return {
    fromBotSlug: 'writer',
    toBotSlug: 'reviewer',
    msgType: 'handoff',
    subject: 'Escalated handoff',
    body: 'Need review of handoff',
    hopCount: 1,
    status: 'delivered',
    createdAt: 1,
    updatedAt: 2,
    diffOnly: false,
    ...overrides
  }
}

function sessionEntry(
  overrides: Partial<SessionIndexEntry> & Pick<SessionIndexEntry, 'id'>
): SessionIndexEntry {
  return {
    agentId: 'agent-1',
    title: 'Task session',
    cwd: '/tmp/work',
    projectId: 'p1',
    createdAt: 1,
    lastActivityAt: 1,
    messageCount: 1,
    status: 'closed',
    ...overrides
  }
}

function bindProjectSwitchWithHydrate(
  hydrate: (projectId: string) => Promise<StagedProject>
): () => void {
  return projectSwitch.bind({
    getCommittedProjectId: () => useWorkspaceStore.getState().activeProjectId,
    getActiveProjectId: () => useProjectStore.getState().activeProjectId,
    isVirtualTarget: (targetId) => parseWorkspaceTarget(targetId).kind !== 'project',
    leaveForVirtual: (fromProjectId) => rememberBotReturnProject(fromProjectId),
    commitVirtual: (targetId) => useWorkspaceStore.getState().activateProject(targetId),
    getFocusedPaneId: () => useWorkspaceStore.getState().activePaneId,
    hasTree: (projectId) => useWorkspaceStore.getState().hasProjectTree(projectId),
    leave: async () => undefined,
    flushLeavingEditors: async () => undefined,
    hydrate,
    hydrateEditor: hydrate,
    commit: (projectId) => useWorkspaceStore.getState().activateProject(projectId),
    landingProjectId: () =>
      useProjectStore.getState().projects.find((project) => !project.isArchived)?.id ?? '',
    revertTo: (projectId) => useProjectStore.getState().selectProject(projectId),
    setStatus: () => undefined
  })
}

function bindImmediateProjectSwitch(): () => void {
  return bindProjectSwitchWithHydrate(async () => emptyStagedProject())
}

function ApprovalHomeHost({ botSlug }: { botSlug: string }): React.JSX.Element {
  const active = useWorkspaceStore((state) => state.activeProjectId)
  return (
    <>
      <HomeOriginReturnBanner />
      {active === botWorkspaceId(botSlug) ? (
        <BotHomePanel botSlug={botSlug} />
      ) : (
        <div data-testid="other-workspace" data-workspace={active} />
      )}
    </>
  )
}

function GroupHomeOriginHost({ groupId }: { groupId: string }): React.JSX.Element {
  const active = useWorkspaceStore((state) => state.activeProjectId)
  return (
    <>
      <HomeOriginReturnBanner />
      {active === groupWorkspaceId(groupId) ? (
        <GroupHomePanel groupId={groupId} />
      ) : (
        <div data-testid="other-workspace" data-workspace={active} />
      )}
    </>
  )
}

const gateGraph = {
  nodes: [
    {
      id: 'gate' as NodeId,
      label: 'Approve ship?',
      spec: { kind: 'approval' as const, message: 'Ship release?', timeout_ms: 3_600_000 }
    }
  ],
  edges: []
}

const approvalAutomation = automationWith({
  id: 'auto-1' as AutomationId,
  project_id: 'p1',
  bot_slug: 'arch',
  name: 'Ship gate',
  graph: gateGraph,
  layout: {}
})

const approvalRun = runWith({
  id: 'run-gate' as RunId,
  automation_id: approvalAutomation.id,
  graph: gateGraph,
  status: 'running',
  finished_at: null,
  stop_reason: null,
  summary: null,
  conversation_id: null,
  worktree_id: null,
  parked: { node_id: 'gate' as NodeId, iteration: null, until: 9_999 }
})

function activeTabIs(
  workspaceId: string,
  type: 'automations'
): { id: string; projectId: string } | null {
  const state = useWorkspaceStore.getState()
  if (state.activeProjectId !== workspaceId || state.root.type !== 'leaf') return null
  const tab = state.root.tabs.find((candidate) => candidate.id === state.root.activeTabId)
  if (!tab || tab.type !== type) return null
  return { id: tab.id, projectId: tab.projectId }
}

let unbindProjectSwitch: (() => void) | null = null

beforeEach(() => {
  resetItemActionLocks()
  resetHomeNavigationForTests()
  _resetBotReturnProjectForTests()
  vi.clearAllMocks()
  itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  automationApi.getAutomation.mockResolvedValue({
    success: false,
    error: 'automation not loaded'
  })
  automationApi.getAutomationRunSteps.mockResolvedValue({ success: true, data: [] })
  automationApi.listBotAutomations.mockResolvedValue({ success: true, data: [] })
  automationApi.listAutomationRuns.mockResolvedValue({ success: true, data: [] })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] as BotMail[] })
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 't1', messages: [] }
  })
  sessionApi.loadSessionPayload.mockResolvedValue({ messages: [] })
  useAutomationFocus.setState({ requests: {}, runRequests: {} } as never)
  useBotItemsStore.setState({ itemsBySlug: {}, loaded: {}, refreshing: {} })
  useAcpStore.setState({ sessionIndex: [], pendingPermissions: {} })
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: vi.fn(async () => undefined)
  })
  useBotWorkspaceStore.setState({
    bots: [],
    loaded: false,
    openBotChat: originalOpenBotChat,
    refreshBots: originalRefreshBots
  })
  useProjectStore.setState({ projects: [], activeProjectId: '' })
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: '',
    parkedTrees: {}
  })
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'unavailable',
    sidePanelVisible: true,
    lastColumnTabByProject: {}
  })
})

afterEach(() => {
  useBotWorkspaceStore.setState({
    openBotChat: originalOpenBotChat,
    refreshBots: originalRefreshBots
  })
  unbindProjectSwitch?.()
  unbindProjectSwitch = null
  setRouterNavigate(null)
  window.location.hash = ''
  cleanup()
  vi.clearAllMocks()
  resetHomeNavigationForTests()
  _resetBotReturnProjectForTests()
  useAutomationFocus.setState({ requests: {}, runRequests: {} } as never)
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, refreshHome: originalRefreshHome })
  useBotWorkspaceStore.setState({ bots: [], loaded: false })
  useProjectStore.setState({ projects: [], activeProjectId: '' })
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: '',
    parkedTrees: {}
  })
  resetShellLayoutStoreForTests()
})

describe('Home item mail and approval source links', () => {
  it('recovers a mail thread by owning Bot and thread id and closes replay back to the todo', async () => {
    const group = makeGroup('g1', 'Review crew')
    const item = makeItem({
      id: 'mail-item',
      botSlug: 'writer',
      title: 'Escalated handoff',
      groupId: 'g1',
      links: [
        {
          kind: 'bot_mail_thread',
          thread_id: 't-escalated',
          subject: 'Escalated handoff'
        }
      ]
    })
    const mail = makeMail({
      id: 'mail-1',
      threadId: 't-escalated',
      itemId: undefined,
      subject: 'Escalated handoff'
    })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: makeHome(group, [item]) }
    })
    mailApi.getBotMailThread.mockResolvedValue({
      ok: true,
      data: { threadId: 't-escalated', messages: [mail] }
    })

    render(<GroupHomePanel groupId="g1" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-source-mail-item-0'))

    await waitFor(() =>
      expect(mailApi.getBotMailThread).toHaveBeenCalledWith('writer', 't-escalated')
    )
    const replay = await screen.findByTestId('bot-home-replay')
    expect(replay).toHaveTextContent('Need review of handoff')
    expect(within(replay).getByText('Escalated handoff')).toBeInTheDocument()

    fireEvent.click(within(replay).getByRole('button', { name: '关闭回放' }))
    await waitFor(() => expect(screen.queryByTestId('bot-home-replay')).not.toBeInTheDocument())
    expect(screen.getByTestId('bot-home-item-mail-item')).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('rejects missing mail ownership, missing thread ids, failed threads and wrong-participant threads', async () => {
    const unowned = makeItem({
      id: 'unowned-mail',
      botSlug: '',
      links: [{ kind: 'bot_mail_thread', thread_id: 't1', subject: 'No owner' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [unowned] } as never)
    render(<BotHomePanel botSlug="writer" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-source-unowned-mail-0'))
    expect(toast.error).toHaveBeenCalledWith(
      'This mail link is missing its owning Bot or thread ID'
    )
    expect(mailApi.getBotMailThread).not.toHaveBeenCalled()

    cleanup()
    vi.mocked(toast.error).mockClear()
    const missingThread = makeItem({
      id: 'missing-thread',
      botSlug: 'writer',
      links: [{ kind: 'bot_mail_thread', thread_id: '', subject: 'No thread' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [missingThread] } as never)
    render(<BotHomePanel botSlug="writer" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-source-missing-thread-0'))
    expect(toast.error).toHaveBeenCalledWith(
      'This mail link is missing its owning Bot or thread ID'
    )
    expect(mailApi.getBotMailThread).not.toHaveBeenCalled()

    cleanup()
    vi.mocked(toast.error).mockClear()
    const failed = makeItem({
      id: 'failed-mail',
      botSlug: 'writer',
      links: [{ kind: 'bot_mail_thread', thread_id: 't-failed', subject: 'Failed thread' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [failed] } as never)
    mailApi.getBotMailThread.mockResolvedValueOnce({
      ok: false,
      message: 'thread t-failed has no mail for bot writer'
    })
    render(<BotHomePanel botSlug="writer" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-source-failed-mail-0'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Could not open the mail thread',
        expect.objectContaining({
          description: expect.stringContaining('no mail for bot writer')
        })
      )
    )
    expect(screen.queryByTestId('bot-home-replay')).not.toBeInTheDocument()

    cleanup()
    vi.mocked(toast.error).mockClear()
    const wrongParticipant = makeItem({
      id: 'wrong-mail',
      botSlug: 'writer',
      links: [{ kind: 'bot_mail_thread', thread_id: 't-wrong', subject: 'Wrong thread' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [wrongParticipant] } as never)
    mailApi.getBotMailThread.mockResolvedValueOnce({
      ok: true,
      data: {
        threadId: 't-wrong',
        messages: [
          makeMail({
            id: 'm-other',
            threadId: 't-wrong',
            fromBotSlug: 'arch',
            toBotSlug: 'reviewer'
          })
        ]
      }
    })
    render(<BotHomePanel botSlug="writer" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-source-wrong-mail-0'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Could not open the mail thread',
        expect.objectContaining({
          description: expect.stringContaining('does not belong')
        })
      )
    )
    expect(screen.queryByTestId('bot-home-replay')).not.toBeInTheDocument()
  })

  it('drops a late mail thread response after the user opens a task chat', async () => {
    const item = makeItem({
      id: 'mail-late',
      botSlug: 'arch',
      title: 'Late mail',
      links: [{ kind: 'bot_mail_thread', thread_id: 't-late', subject: 'Late mail thread' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'sess-late',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:mail-late'
        })
      ]
    })
    const pendingMail = deferred<{ ok: boolean; data?: BotMailThread; message?: string }>()
    mailApi.getBotMailThread.mockReturnValueOnce(pendingMail.promise as never)
    const bot = makeBot('arch', 'Arch')
    const openBotChat = vi.fn()
    useBotWorkspaceStore.setState({ bots: [bot], loaded: true, openBotChat })

    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-source-mail-late-0'))
    await waitFor(() => expect(mailApi.getBotMailThread).toHaveBeenCalledWith('arch', 't-late'))
    fireEvent.click(screen.getByTestId('bot-home-task-session-mail-late'))
    expect(openBotChat).toHaveBeenCalledWith(bot, 'sess-late')

    await act(async () => {
      pendingMail.resolve({
        ok: true,
        data: {
          threadId: 't-late',
          messages: [
            makeMail({
              id: 'late-mail',
              threadId: 't-late',
              fromBotSlug: 'arch',
              toBotSlug: 'writer',
              body: 'stale late mail'
            })
          ]
        }
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByTestId('bot-home-replay')).not.toBeInTheDocument()
    expect(screen.queryByText('stale late mail')).not.toBeInTheDocument()
    expect(openBotChat).toHaveBeenCalledTimes(1)
  })

  it('opens the exact approval run by ownership and run id without executing approval and returns to origin Home', async () => {
    unbindProjectSwitch = bindImmediateProjectSwitch()
    const project = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    const item = makeItem({
      id: 'approval-item',
      botSlug: 'arch',
      title: 'Approval needed: Ship release?',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(approvalAutomation)
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [approvalRun]
    })
    useBotWorkspaceStore.setState({ bots: [makeBot('arch', 'Arch')], loaded: true })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: true,
      lastColumnTabByProject: { [botWorkspaceId('arch')]: 'home' }
    })

    render(
      <>
        <BotHomePanel botSlug="arch" />
        <HomeOriginReturnBanner />
      </>
    )
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-approval-item-0'))

    await waitFor(() => expect(automationApi.getAutomation).toHaveBeenCalledWith('auto-1'))
    await waitFor(() =>
      expect(automationApi.listAutomationRuns).toHaveBeenCalledWith('auto-1', 200)
    )
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('p1'))
    expect(useWorkspaceStore.getState().parkedTrees[botWorkspaceId('arch')]).toBeDefined()
    expect(activeTabIs('p1', 'automations')).toEqual({
      id: automationsTabId('p1'),
      projectId: 'p1'
    })
    expect(useAutomationFocus.getState().runRequests.p1).toMatchObject({
      automationId: 'auto-1',
      run: { id: 'run-gate', automation_id: 'auto-1' }
    })
    expect(automationApi.decideAutomationApproval).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    const returnButton = await screen.findByTestId('home-origin-return-button')
    expect(returnButton).toHaveTextContent('Approval needed: Ship release?')
    fireEvent.click(returnButton)
    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    )
    expect(useWorkspaceStore.getState().parkedTrees.p1).toBeDefined()
    expect(useShellLayoutStore.getState().lastColumnTabByProject[botWorkspaceId('arch')]).toBe(
      'home'
    )
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject[botWorkspaceId('arch')]).toBe(
      true
    )
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-item-approval-item')).toHaveAttribute(
        'data-focused',
        'true'
      )
    )
  })

  it('opens a group-owned approval run in its owning Bot workspace and returns to the group Home item', async () => {
    const group = makeGroup('g1', 'Review crew')
    const writerBot = makeBot('writer', 'Writer')
    useBotWorkspaceStore.setState({ bots: [writerBot], loaded: true })
    const item = makeItem({
      id: 'group-approval',
      botSlug: 'writer',
      groupId: 'g1',
      title: 'Group approval run',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-writer',
          run_id: 'run-writer',
          node_id: 'gate'
        }
      ]
    })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: makeHome(group, [item]) }
    })
    const writerAutomation = automationWith({
      id: 'auto-writer' as AutomationId,
      project_id: 'bot:writer',
      bot_slug: 'writer',
      name: 'Writer gate',
      graph: gateGraph,
      layout: {}
    })
    const writerRun = runWith({
      ...approvalRun,
      id: 'run-writer' as RunId,
      automation_id: writerAutomation.id
    })
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(writerAutomation)
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [writerRun]
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: groupWorkspaceId('g1'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: true,
      lastColumnTabByProject: { [groupWorkspaceId('g1')]: 'home' }
    })

    render(
      <>
        <GroupHomePanel groupId="g1" />
        <HomeOriginReturnBanner />
      </>
    )
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-group-approval-0'))

    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('writer'))
    )
    expect(useWorkspaceStore.getState().parkedTrees[groupWorkspaceId('g1')]).toBeDefined()
    expect(activeTabIs(botWorkspaceId('writer'), 'automations')).toEqual({
      id: automationsTabId(botWorkspaceId('writer')),
      projectId: botWorkspaceId('writer')
    })
    expect(useAutomationFocus.getState().runRequests[botWorkspaceId('writer')]).toMatchObject({
      automationId: 'auto-writer',
      run: { id: 'run-writer', automation_id: 'auto-writer' }
    })
    expect(automationApi.decideAutomationApproval).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByTestId('home-origin-return-button'))
    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g1'))
    )
    expect(useShellLayoutStore.getState().lastColumnTabByProject[groupWorkspaceId('g1')]).toBe(
      'home'
    )
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-item-group-approval')).toHaveAttribute(
        'data-focused',
        'true'
      )
    )
  })

  it('rejects ambiguous approval ownership and does not guess an automation or run', async () => {
    const item = makeItem({
      id: 'ambiguous-approval',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-other',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    // Automation detail says this automation belongs to another Bot.
    const foreignAutomation = automationWith({
      ...approvalAutomation,
      id: 'auto-other' as AutomationId,
      bot_slug: 'reviewer'
    })
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(foreignAutomation)
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })

    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-ambiguous-approval-0'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Approval run ownership could not be verified',
        expect.objectContaining({
          description: expect.stringContaining('does not belong')
        })
      )
    )
    expect(automationApi.listAutomationRuns).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    expect(automationApi.decideAutomationApproval).not.toHaveBeenCalled()

    cleanup()
    vi.mocked(toast.error).mockClear()
    const missingFields = makeItem({
      id: 'missing-approval',
      botSlug: '',
      links: [{ kind: 'automation_approval', run_id: 'run-gate' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [missingFields] } as never)
    automationApi.getAutomation.mockClear()
    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-missing-approval-0'))
    expect(toast.error).toHaveBeenCalledWith(
      'This approval link is missing its owning Bot, automation, or run ID'
    )
    expect(automationApi.getAutomation).not.toHaveBeenCalled()
  })

  it('reports missing runs, mismatched approval steps, and unloaded destination projects', async () => {
    const project = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    const item = makeItem({
      id: 'invalid-run',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-missing',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(approvalAutomation)
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [approvalRun]
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })

    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-invalid-run-0'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Approval run not found',
        expect.objectContaining({ description: expect.stringContaining('not available') })
      )
    )
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    expect(useAutomationFocus.getState().runRequests.p1).toBeUndefined()

    cleanup()
    vi.mocked(toast.error).mockClear()
    const wrongStep = makeItem({
      id: 'wrong-step',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'not-in-run'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [wrongStep] } as never)
    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-wrong-step-0'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Approval run target is invalid',
        expect.objectContaining({ description: expect.stringContaining('approval step') })
      )
    )
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))

    cleanup()
    vi.mocked(toast.error).mockClear()
    useProjectStore.setState({ projects: [], activeProjectId: 'p1' })
    const validItem = makeItem({
      id: 'unloaded-project',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [validItem] } as never)
    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-unloaded-project-0'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Project for this approval run is not loaded',
        expect.objectContaining({ description: expect.stringContaining('unavailable') })
      )
    )
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    expect(useAutomationFocus.getState().runRequests.p1).toBeUndefined()
  })

  it('cancels a late approval lookup after switching workspaces', async () => {
    const project = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    const item = makeItem({
      id: 'late-approval',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(approvalAutomation)
    })
    const pendingRuns = deferred<{ success: boolean; data?: (typeof approvalRun)[] }>()
    automationApi.listAutomationRuns.mockReturnValueOnce(pendingRuns.promise as never)
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })

    render(
      <>
        <BotHomePanel botSlug="arch" />
        <HomeOriginReturnBanner />
      </>
    )
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-late-approval-0'))
    await waitFor(() =>
      expect(automationApi.listAutomationRuns).toHaveBeenCalledWith('auto-1', 200)
    )
    act(() => useWorkspaceStore.getState().activateProject(groupWorkspaceId('g2')))
    await act(async () => {
      pendingRuns.resolve({ success: true, data: [approvalRun] })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))
    expect(useAutomationFocus.getState().runRequests.p1).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('recovers the mounted-ref guard after the StrictMode setup/cleanup/setup cycle', async () => {
    const item = makeItem({
      id: 'strict-approval',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })

    render(
      <StrictMode>
        <BotHomePanel botSlug="arch" />
      </StrictMode>
    )
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-strict-approval-0'))
    await waitFor(() => expect(automationApi.getAutomation).toHaveBeenCalledWith('auto-1'))
  })

  it('lets the expected Home unmount survive a delayed project commit and opens the target run', async () => {
    const p1 = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    const p2 = {
      id: 'p2',
      name: 'Beta',
      color: 'blue' as const,
      path: '/repo/beta',
      isGitRepo: true
    }
    useProjectStore.setState({ projects: [p1, p2], activeProjectId: 'p1' })
    const delayedHydrate = deferred<StagedProject>()
    const hydrate = vi.fn(() => delayedHydrate.promise)
    unbindProjectSwitch = bindProjectSwitchWithHydrate(hydrate)
    const item = makeItem({
      id: 'delayed-approval',
      botSlug: 'arch',
      title: 'Delayed target approval',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    const targetAutomation = automationWith({ ...approvalAutomation, project_id: 'p2' })
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(targetAutomation)
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [approvalRun]
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: true,
      lastColumnTabByProject: { [botWorkspaceId('arch')]: 'home' }
    })

    render(<ApprovalHomeHost botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-delayed-approval-0'))
    await waitFor(() => expect(hydrate).toHaveBeenCalledWith('p2', expect.any(Function)))

    // Direct bot -> target project switch: the old project is never restored
    // in between; Home stays visible while p2 hydrates.
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    expect(await screen.findByTestId('bot-home-item-delayed-approval')).toBeTruthy()

    await act(async () => {
      delayedHydrate.resolve(emptyStagedProject())
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('p2'))
    expect(screen.queryByTestId('bot-home-item-delayed-approval')).toBeNull()
    expect(activeTabIs('p2', 'automations')).toEqual({
      id: automationsTabId('p2'),
      projectId: 'p2'
    })
    expect(useAutomationFocus.getState().runRequests.p2).toMatchObject({
      automationId: 'auto-1',
      run: { id: 'run-gate', automation_id: 'auto-1' }
    })
    expect(await screen.findByTestId('home-origin-return-button')).toHaveTextContent(
      'Delayed target approval'
    )
    expect(automationApi.decideAutomationApproval).not.toHaveBeenCalled()
  })

  it('cancels the delayed project commit when the user switches to another workspace', async () => {
    const p1 = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    const p2 = {
      id: 'p2',
      name: 'Beta',
      color: 'blue' as const,
      path: '/repo/beta',
      isGitRepo: true
    }
    useProjectStore.setState({ projects: [p1, p2], activeProjectId: 'p1' })
    const delayedHydrate = deferred<StagedProject>()
    const hydrate = vi.fn(() => delayedHydrate.promise)
    unbindProjectSwitch = bindProjectSwitchWithHydrate(hydrate)
    const item = makeItem({
      id: 'switched-approval',
      botSlug: 'arch',
      links: [
        {
          kind: 'automation_approval',
          automation_id: 'auto-1',
          run_id: 'run-gate',
          node_id: 'gate'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    automationApi.getAutomation.mockResolvedValue({
      success: true,
      data: detailWith(automationWith({ ...approvalAutomation, project_id: 'p2' }))
    })
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [approvalRun]
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('arch'),
      parkedTrees: {}
    })

    render(<ApprovalHomeHost botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-approval-source-switched-approval-0'))
    await waitFor(() => expect(hydrate).toHaveBeenCalledWith('p2', expect.any(Function)))
    // Direct bot -> target project switch: the Bot stays visible while p2 hydrates.
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    expect(await screen.findByTestId('bot-home-item-switched-approval')).toBeTruthy()

    act(() => {
      void projectSwitch.enterVirtual(groupWorkspaceId('g2'))
    })
    await act(async () => {
      delayedHydrate.resolve(emptyStagedProject())
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))
    expect(useAutomationFocus.getState().runRequests.p2).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('returns through the owning group entry path, preserving route and the remembered return project', async () => {
    const p1 = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    const p2 = {
      id: 'p2',
      name: 'Beta',
      color: 'blue' as const,
      path: '/repo/beta',
      isGitRepo: true
    }
    const group = makeGroup('g1', 'Review crew')
    const item = makeItem({
      id: 'origin-return-item',
      botSlug: 'writer',
      groupId: 'g1',
      title: 'Origin group todo'
    })
    const home = makeHome(group, [item])
    const refreshHome = vi.fn(async () => home)
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: home },
      refreshHome
    })
    useProjectStore.setState({ projects: [p1, p2], activeProjectId: 'p2' })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: 'p2',
      parkedTrees: {}
    })
    rememberBotReturnProject('p1')
    const navigate = vi.fn()
    setRouterNavigate(navigate)
    window.location.hash = '#/c/session-1'
    useHomeNavigation.getState().setOrigin({
      workspaceId: groupWorkspaceId('g1'),
      itemId: 'origin-return-item',
      title: 'Origin group todo',
      groupId: 'g1',
      botSlug: 'writer'
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: false,
      lastColumnTabByProject: {}
    })

    render(<GroupHomeOriginHost groupId="g1" />)
    fireEvent.click(await screen.findByTestId('home-origin-return-button'))

    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g1'))
    )
    expect(navigate).toHaveBeenCalledWith('/')
    expect(useShellLayoutStore.getState().lastColumnTabByProject[groupWorkspaceId('g1')]).toBe(
      'home'
    )
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject[groupWorkspaceId('g1')]).toBe(
      true
    )
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-item-origin-return-item')).toHaveAttribute(
        'data-focused',
        'true'
      )
    )

    act(() => {
      expect(leaveBotWorkspace()).toBe(true)
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p2')
  })

  it('does not create a ghost workspace when the origin group or Bot was deleted', async () => {
    const project = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: 'p1',
      parkedTrees: {}
    })
    useHomeNavigation.getState().setOrigin({
      workspaceId: groupWorkspaceId('deleted-group'),
      itemId: 'item-1',
      title: 'Deleted group todo',
      groupId: 'deleted-group',
      botSlug: 'writer'
    })
    render(<HomeOriginReturnBanner />)
    fireEvent.click(screen.getByTestId('home-origin-return-button'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Original group is no longer available',
        expect.objectContaining({ description: expect.stringContaining('deleted') })
      )
    )
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(
      useWorkspaceStore.getState().parkedTrees[groupWorkspaceId('deleted-group')]
    ).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()

    cleanup()
    vi.mocked(toast.error).mockClear()
    useHomeNavigation.getState().setOrigin({
      workspaceId: botWorkspaceId('deleted-bot'),
      itemId: 'item-2',
      title: 'Deleted bot todo',
      botSlug: 'deleted-bot'
    })
    render(<HomeOriginReturnBanner />)
    fireEvent.click(screen.getByTestId('home-origin-return-button'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Original Bot is no longer available',
        expect.objectContaining({ description: expect.stringContaining('deleted') })
      )
    )
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p1')
    expect(useWorkspaceStore.getState().parkedTrees[botWorkspaceId('deleted-bot')]).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()
  })

  it('reports a missing original Home item when returning to the origin workspace', async () => {
    const project = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    const group = makeGroup('g1', 'Review crew')
    const home = makeHome(group, [])
    const refreshHome = vi.fn(async () => home)
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: home },
      refreshHome
    })
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: 'p1',
      parkedTrees: {}
    })
    useHomeNavigation.getState().setOrigin({
      workspaceId: groupWorkspaceId('g1'),
      itemId: 'deleted-origin-item',
      title: 'Deleted origin todo',
      groupId: 'g1',
      botSlug: 'writer'
    })

    render(<GroupHomeOriginHost groupId="g1" />)
    fireEvent.click(await screen.findByTestId('home-origin-return-button'))
    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g1'))
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Original Home item is no longer available',
        expect.objectContaining({ description: expect.stringContaining('no longer') })
      )
    )
    expect(useHomeNavigation.getState().homeItemRequests[groupWorkspaceId('g1')]).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()
  })

  it('reports a missing original Bot Home item even when the local items cache was stale', async () => {
    const project = {
      id: 'p1',
      name: 'Alpha',
      color: 'blue' as const,
      path: '/repo/alpha',
      isGitRepo: true
    }
    const staleItem = makeItem({
      id: 'stale-origin-item',
      botSlug: 'arch',
      title: 'Stale origin todo'
    })
    useBotWorkspaceStore.setState({ bots: [makeBot('arch', 'Arch')], loaded: true })
    useBotItemsStore.setState({
      itemsBySlug: { arch: [staleItem] },
      loaded: { arch: true },
      refreshing: {}
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] } as never)
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: 'p1',
      parkedTrees: {}
    })
    useHomeNavigation.getState().setOrigin({
      workspaceId: botWorkspaceId('arch'),
      itemId: 'stale-origin-item',
      title: 'Stale origin todo',
      botSlug: 'arch'
    })

    render(<ApprovalHomeHost botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('home-origin-return-button'))
    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('arch'))
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        '原事项已不存在',
        expect.objectContaining({ description: expect.stringContaining('事项列表') })
      )
    )
    expect(useHomeNavigation.getState().homeItemRequests[botWorkspaceId('arch')]).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()
  })

  it('shows a clear error when the task chat owner cannot be loaded', async () => {
    const item = makeItem({ id: 'task-fail', botSlug: 'arch', title: 'Task replay item' })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'task-session-missing',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:task-fail'
        })
      ]
    })
    useBotWorkspaceStore.setState({
      refreshBots: vi.fn().mockRejectedValueOnce(new Error('offline'))
    })

    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-task-session-task-fail'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('无法打开该任务会话，未找到所属 Bot')
    )
    expect(screen.queryByTestId('bot-home-replay')).not.toBeInTheDocument()
  })
})
