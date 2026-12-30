/**
 * Multi-store integration tests for the workspace-navigation unification
 * (Item 235): real WorkspaceStore, ProjectStore, AcpStore, BotWorkspaceStore,
 * BotGroupsStore, the real coordinator wiring, the real sidebar rows and the
 * real double-pane workspace. Only IPC/network boundaries are scripted.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { type JSX, useState } from 'react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  log: vi.fn(async () => undefined),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
  persistenceRead: vi.fn(),
  clearBotHome: vi.fn(),
  listBots: vi.fn(),
  listBotGroups: vi.fn(),
  botFiles: vi.fn()
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/tauri-runtime', async (actual) => ({
  ...(await actual<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => true
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: h.log }))
vi.mock('sonner', () => ({ toast: h.toast }))
vi.mock('@/lib/acp-agents-persistence', async (actual) => ({
  ...(await actual<typeof import('@/lib/acp-agents-persistence')>()),
  loadAgentConfigs: vi.fn(async () => []),
  saveAgentConfigs: vi.fn(async () => {})
}))
vi.mock('@/lib/acp-history-persistence', async (actual) => ({
  ...(await actual<typeof import('@/lib/acp-history-persistence')>()),
  loadSessionIndex: vi.fn(async () => []),
  saveSessionIndex: vi.fn(async () => {}),
  saveSessionPayload: vi.fn(async () => {}),
  queueSessionPayloadSave: vi.fn(async () => {}),
  queueSessionPayloadDelete: vi.fn(async () => {}),
  loadSessionPayload: vi.fn(async () => null),
  loadSessionPayloadTail: vi.fn(async () => null)
}))
vi.mock('@/lib/acp-mcp-persistence', async (actual) => ({
  ...(await actual<typeof import('@/lib/acp-mcp-persistence')>()),
  loadMcpServers: vi.fn(async () => []),
  saveMcpServers: vi.fn(async () => {})
}))
vi.mock('@/lib/api', async (actual) => {
  const real = await actual<typeof import('@/lib/api')>()
  return {
    ...real,
    persistenceApi: {
      read: h.persistenceRead,
      write: vi.fn(async () => ({ success: true, data: undefined })),
      writeDebounced: vi.fn(async () => ({ success: true, data: undefined })),
      flushPendingWrites: vi.fn(async () => ({ success: true, data: undefined })),
      delete: vi.fn(async () => ({ success: true, data: undefined }))
    },
    filesystemApi: {
      ...real.filesystemApi,
      grantFsScope: vi.fn(async () => ({ success: true, data: { granted: [], failed: [] } })),
      readFile: vi.fn(async () => ({ success: false, error: 'missing' }))
    },
    clipboardApi: { writeText: vi.fn(async () => undefined) }
  }
})
vi.mock('@/lib/bots-api', async (actual) => ({
  ...(await actual<typeof import('@/lib/bots-api')>()),
  listBots: (...args: unknown[]) => h.listBots(...args),
  clearBotHome: (...args: unknown[]) => h.clearBotHome(...args),
  readBotFile: (...args: unknown[]) => h.botFiles(...args),
  writeBotFile: vi.fn(async () => ({ ok: true, data: null })),
  listBotMemoryTopics: vi.fn(async () => ({ ok: true, data: [] })),
  listBotSkills: vi.fn(async () => ({ ok: true, data: [] })),
  readBotSkill: vi.fn(async () => ({ ok: true, data: { name: '', content: '' } })),
  writeBotSkill: vi.fn(async () => ({ ok: true, data: { name: '', content: '' } })),
  previewBot: vi.fn(async () => ({
    ok: true,
    data: { instructions: '', skills: [], sources: [], bytes: 0 }
  })),
  saveBot: vi.fn(async (input: { slug?: string }) => ({ ok: true, data: { ...input } })),
  deleteBot: vi.fn(async () => ({ ok: true, data: true })),
  openBotFolder: vi.fn(async () => ({ ok: true, data: '' })),
  duplicateBot: vi.fn(async () => ({ ok: true, data: null })),
  listConnectorStatuses: vi.fn(async () => ({ ok: true, data: [] }))
}))
vi.mock('@/lib/bot-items-api', async (actual) => ({
  ...(await actual<typeof import('@/lib/bot-items-api')>()),
  listBotItems: vi.fn(async () => ({ ok: true, data: [] }))
}))
vi.mock('@/lib/bot-groups-api', async (actual) => ({
  ...(await actual<typeof import('@/lib/bot-groups-api')>()),
  listBotGroups: (...args: unknown[]) => h.listBotGroups(...args),
  getBotGroup: vi.fn(async () => ({ ok: false, message: 'not found' })),
  listBotGroupItems: vi.fn(async () => ({ ok: true, data: [] }))
}))
vi.mock('@/hooks/use-agent-skills', () => ({
  useAgentSkills: () => ({ skills: [], loading: false, reload: vi.fn() })
}))
vi.mock('@/components/chat/AgentChatPanel', () => ({
  AgentChatPanel: ({ sessionId, isVisible }: { sessionId: string; isVisible: boolean }) => (
    <div data-testid={`chat-panel-${sessionId}`} data-chat-visible={isVisible ? 'true' : 'false'}>
      {sessionId}
    </div>
  )
}))
vi.mock('@/components/agents/AgentLauncher', () => ({
  AgentLauncher: () => <div data-testid="agent-launcher-stub">New chat</div>
}))

import { launchChat } from '@/components/agents/launcher/launch-chat'
import { RestartMainChatDialog } from '@/components/bots/RestartMainChatDialog'
import { ChatRoute } from '@/components/ChatRoute'
import { RailProjectChats } from '@/components/shell/rail/RailProjectChats'
import { BotsSection } from '@/components/sidebar/BotsSection'
import { ProjectItem } from '@/components/sidebar/project-item'
import { RailProjectItem } from '@/components/sidebar/rail-project-item'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ProjectTreeHost, useMountedProjectIds } from '@/components/workspace/ProjectTreeHost'
import { useEditorPersistence } from '@/hooks/use-editor-persistence'
import { useProjectSwitch } from '@/hooks/use-project-switch'
import { useShellUnreadTracker } from '@/hooks/use-shell-unread-tracker'
import { chatsOfBot } from '@/lib/bot-chats'
import type { BotGroup } from '@/lib/bot-groups-api'
import { effectiveBotChatEntries, useBotHomeTxnStore } from '@/lib/bot-home-txn'
import type { BotView } from '@/lib/bots-api'
import { openAgentChatInOwnProject } from '@/lib/open-agent-chat'
import { mockSessionIndexEntry } from '@/lib/test-utils/acp'
import { botToVirtualProject, parseWorkspaceTarget } from '@/lib/workspace-target'
import {
  _resetEphemeralSessionIdsForTesting,
  _resetInFlightHistoryOpensForTesting,
  _resetInFlightPromotionsForTesting,
  agentReuseKey,
  useAcpStore
} from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { useProjectStore } from '@/stores/project-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { findPaneById, getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'

const BOT_A: BotView = {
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

const PROJECT_A: Project = {
  id: 'proj-a',
  name: 'Project A',
  color: 'blue',
  path: 'C:/work/a',
  isActive: true
}
const PROJECT_B: Project = {
  id: 'proj-b',
  name: 'Project B',
  color: 'green',
  path: 'C:/work/b'
}

const GROUP: BotGroup = {
  id: 'grp-1',
  name: 'Team Group',
  members: [{ botSlug: 'arch', role: 'member' }]
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function visibleView(): { title: string; dir: string } {
  const workspace = useWorkspaceStore.getState()
  const target = parseWorkspaceTarget(workspace.activeProjectId)
  const projects = useProjectStore.getState().projects
  if (target.kind === 'project') {
    const project = projects.find((p) => p.id === target.projectId)
    return { title: project?.name ?? target.projectId, dir: project?.path ?? '' }
  }
  if (target.kind === 'bot') {
    const bot = useBotWorkspaceStore.getState().bots.find((b) => b.slug === target.slug)
    return { title: bot?.name ?? `bot:${target.slug}`, dir: bot?.folderPath ?? '' }
  }
  const group = useBotGroupsStore.getState().groups.find((g) => g.id === target.groupId)
  return { title: group?.name ?? `group:${target.groupId}`, dir: '' }
}

function visibleWorkspaceId(): string {
  return useWorkspaceStore.getState().activeProjectId
}

function WorkspaceSurface(): JSX.Element {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const projects = useProjectStore((state) => state.projects)
  const mountedIds = useMountedProjectIds()
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeProjectId)
  const location = useLocation()
  const [sending, setSending] = useState<string | null>(null)

  // The real workspace lifecycle: binds the coordinator, persists edits,
  // drives the project-store intent, and tracks visible chats for unread.
  useEditorPersistence(activeProjectId)
  useShellUnreadTracker()
  const { switchTo } = useProjectSwitch('integration')

  const target = parseWorkspaceTarget(activeWorkspaceId)
  const view = visibleView()
  const activeProject =
    target.kind === 'project' ? projects.find((p) => p.id === target.projectId) : undefined

  const sendMessage = (): void => {
    const paneId = useWorkspaceStore.getState().activePaneId
    const botSlug = target.kind === 'bot' ? target.slug : undefined
    const bot = botSlug
      ? useBotWorkspaceStore.getState().bots.find((item) => item.slug === botSlug)
      : undefined
    const cwd = bot?.folderPath ?? activeProject?.path ?? 'C:/work'
    const placeholder = {
      models: null,
      modes: null,
      configOptions: [],
      initialUserBlocks: [{ type: 'text' as const, text: 'hello' }]
    }
    const homeTxn = botSlug ? useBotHomeTxnStore.getState().draftTxnByBot[botSlug] : undefined
    setSending('sending')
    const launch = launchChat({
      configId: 'cfg-1',
      projectId: activeProject?.id ?? '',
      surface: { kind: 'pane', paneId },
      checkout: { launchCwd: cwd },
      placeholder,
      ...(botSlug ? { botSlug, botHome: true } : {}),
      ...(botSlug && homeTxn ? { botHomeTxn: homeTxn } : {}),
      beforeStart: async () => ({
        blocks: [{ type: 'text' as const, text: 'hello' }],
        pending: null
      })
    })
    void launch.started.then(
      () => setSending(null),
      () => setSending(null)
    )
  }

  const openLauncher = (): void => {
    const paneId = useWorkspaceStore.getState().activePaneId
    useWorkspaceStore.getState().showAgentLauncher(paneId)
  }

  return (
    <TooltipProvider>
      <header data-testid="canvas-title">{view.title}</header>
      <div data-testid="composer-target">{view.dir}</div>
      <div data-testid="location">{location.pathname}</div>
      <div data-testid="chat-panels">
        {mountedIds.map((projectId) => (
          <ProjectTreeHost
            key={projectId}
            projectId={projectId}
            isActiveProject={projectId === activeWorkspaceId}
          />
        ))}
      </div>
      <ChatRoute />
      {projects.map((project) => (
        <div key={project.id} data-testid={`sidebar-project-${project.id}`}>
          <ProjectItem
            project={project}
            isActive={project.id === activeWorkspaceId}
            isEditing={false}
            editName=""
            status={{ live: false, attentionCount: 0, crashed: false }}
            onOpenNeedsYou={() => {}}
            onClick={() => switchTo(project.id)}
            onNewChat={() => {}}
            onContextMenu={() => {}}
            onEditNameChange={() => {}}
            onSaveRename={() => {}}
            onCancelRename={() => {}}
            onSettingsClick={() => {}}
          />
        </div>
      ))}
      <BotsSection />
      <button type="button" onClick={sendMessage} disabled={sending === 'sending'}>
        Send first message
      </button>
      <button type="button" onClick={openLauncher}>
        Open new-chat overlay
      </button>
      <button type="button" onClick={() => openAgentChatInOwnProject('sess-a', 'click')}>
        Open bot-chat A
      </button>
      <button type="button" onClick={() => openAgentChatInOwnProject('sess-b', 'click')}>
        Open bot-chat B
      </button>
      <button type="button" onClick={() => openAgentChatInOwnProject('sess-c', 'click')}>
        Open bot-chat C
      </button>
    </TooltipProvider>
  )
}

function renderApp(initialPath = '/') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <WorkspaceSurface />
    </MemoryRouter>
  )
}

/** Click the real sidebar row button of a project (not its row actions). */
function clickProject(projectId: string): void {
  const row = screen.getByTestId(`sidebar-project-${projectId}`)
  const buttons = within(row).getAllByRole('button')
  // The first button is the project row itself; later ones are +/settings.
  fireEvent.click(buttons[0])
}

function resetAll(): void {
  h.invoke.mockReset()
  h.persistenceRead.mockReset()
  h.clearBotHome.mockReset()
  h.listBots.mockReset()
  h.listBotGroups.mockReset()
  h.botFiles.mockReset()

  _resetEphemeralSessionIdsForTesting()
  _resetInFlightHistoryOpensForTesting()
  _resetInFlightPromotionsForTesting()
  useAcpStore.setState({
    agentConfigs: [],
    agents: {},
    agentStatus: {},
    configToLiveAgent: {},
    sessionIndex: [],
    sessions: {},
    messages: {},
    activeSessionId: null,
    preparedSessions: {},
    preparingChatKeys: {},
    prepareChatErrors: {},
    selectedAgentConfigId: null,
    mcpServers: []
  })
  useWorkspaceStore.setState({
    activeProjectId: '',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-root', tabs: [], activeTabId: null },
    activePaneId: 'pane-root',
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  })
  useBotWorkspaceStore.setState({
    bots: [],
    loaded: true,
    busySlug: null,
    busyKind: null,
    draftHomeByBot: {}
  })
  useBotGroupsStore.setState({
    groups: [],
    loaded: true,
    refreshing: false,
    homesByGroup: {},
    loadingHome: {},
    selectedProjectByGroup: {},
    readAtByGroup: {}
  })
  useBotHomeTxnStore.getState().reset()

  h.persistenceRead.mockResolvedValue({ success: false, data: null })
  h.listBots.mockResolvedValue({ ok: true, data: [] })
  h.listBotGroups.mockResolvedValue({ ok: true, data: [] })
  h.clearBotHome.mockResolvedValue({ ok: true, data: [] })
  h.botFiles.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
  })
  h.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'acp_spawn_agent') {
      return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
    }
    if (command === 'acp_new_session') {
      return { sessionId: `sess-${String(args?.cwd ?? 'x').replace(/\W+/g, '')}` }
    }
    if (command === 'acp_send_prompt') return 'end_turn'
    if (command === 'acp_kill_agent') return undefined
    return undefined
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetAll()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('workspace navigation integration (real stores, real UI)', () => {
  it('Scenario 1: Project A -> Bot -> Project B (delayed restore) never flashes back to Project A', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      activeProjectId: PROJECT_A.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_A.id,
      parkedTrees: {},
      root: {
        type: 'leaf',
        id: 'pane-a',
        tabs: [{ type: 'agent-chat', id: 'chat-a', sessionId: 'chat-a', mountKey: 'chat-a' }],
        activeTabId: 'chat-a'
      },
      activePaneId: 'pane-a'
    })
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    h.listBots.mockResolvedValue({ ok: true, data: [BOT_A] })
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 'chat-a',
          title: 'A chat',
          projectId: PROJECT_A.id,
          lastActivityAt: 1
        } as never
      ]
    })

    // Project B's hydration is slow: the UI must keep showing the Bot tree.
    const bHydrate = deferred<{ success: boolean; data: null }>()
    h.persistenceRead.mockImplementation(async (key: string) => {
      if (key.includes(PROJECT_B.id)) return bHydrate.promise
      return { success: false, data: null }
    })

    renderApp()
    expect(screen.getByTestId('canvas-title')).toHaveTextContent('Project A')

    const seen: string[] = [visibleView().title]
    const unsubs = [
      useWorkspaceStore.subscribe(() => seen.push(visibleView().title)),
      useProjectStore.subscribe(() => seen.push(visibleView().title)),
      useBotWorkspaceStore.subscribe(() => seen.push(visibleView().title))
    ]

    // User clicks the Bot row in the real sidebar.
    fireEvent.click(await screen.findByRole('button', { name: 'Open Arch Bot' }))
    await waitFor(() => expect(visibleWorkspaceId()).toBe('bot:arch'))
    await waitFor(() => expect(screen.getByTestId('canvas-title')).toHaveTextContent('Arch Bot'))
    expect(seen).toContain('Arch Bot')

    // User clicks Project B while its restore is still pending.
    const botIndex = seen.indexOf('Arch Bot')
    clickProject('proj-b')
    await waitFor(() => expect(useProjectStore.getState().activeProjectId).toBe(PROJECT_B.id))
    // Pending: the canvas must still be the Bot, never A.
    expect(screen.getByTestId('canvas-title')).toHaveTextContent('Arch Bot')
    expect(visibleWorkspaceId()).toBe('bot:arch')
    for (const title of seen.slice(botIndex)) {
      expect(title).not.toBe('Project A')
    }

    await act(async () => {
      bHydrate.resolve({ success: false, data: null })
    })
    await waitFor(() => expect(visibleWorkspaceId()).toBe(PROJECT_B.id))
    await waitFor(() => expect(screen.getByTestId('canvas-title')).toHaveTextContent('Project B'))
    expect(screen.getByTestId('composer-target')).toHaveTextContent(PROJECT_B.path)
    expect(seen.slice(botIndex)).not.toContain('Project A')
    expect(seen.at(-1)).toBe('Project B')
    for (const unsub of unsubs) unsub()
  })

  it('Scenario 2a: a background Bot launch never steals focus or URL after switching to Project B', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      activeProjectId: PROJECT_A.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_A.id,
      parkedTrees: {},
      root: { type: 'leaf', id: 'pane-a', tabs: [], activeTabId: null },
      activePaneId: 'pane-a'
    })
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    h.listBots.mockResolvedValue({ ok: true, data: [BOT_A] })
    await useAcpStore.getState().saveAgentConfig({
      id: 'cfg-1',
      name: 'Agent One',
      command: 'x',
      args: [],
      env: {}
    })
    useAcpStore.setState((s) => ({
      agents: { ...s.agents, 'agent-1': { id: 'agent-1', capabilities: null } },
      agentStatus: { ...s.agentStatus, 'agent-1': 'connected' },
      configToLiveAgent: {
        ...s.configToLiveAgent,
        [agentReuseKey('cfg-1', BOT_A.folderPath, '')]: 'agent-1'
      }
    }))

    // Warm prepared session + delayed host promotion.
    const newSession = deferred<{ sessionId: string }>()
    const promote = deferred<undefined>()
    h.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'acp_new_session') {
        if (args?.ephemeral) return newSession.promise
        return { sessionId: 's-real' }
      }
      if (command === 'acp_promote_session') return promote.promise
      if (command === 'acp_send_prompt') return 'end_turn'
      if (command === 'acp_spawn_agent') {
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      }
      return undefined
    })

    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Arch Bot' }))
    await waitFor(() => expect(visibleWorkspaceId()).toBe('bot:arch'))

    // The launcher warms a prepared bot session (as AgentLauncher does).
    useAcpStore.getState().prepareChat('cfg-1', BOT_A.folderPath, undefined, '', {
      silent: true,
      botSlug: 'arch',
      botHome: true
    })
    await act(async () => {
      newSession.resolve({ sessionId: 's-real' })
    })
    await waitFor(() =>
      expect(Object.values(useAcpStore.getState().preparedSessions)).toContain('s-real')
    )

    // User sends the first message: placeholder opens and host promotion is in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Send first message' }))
    await waitFor(() => {
      expect(
        useAcpStore.getState().sessionIndex.some((entry) => entry.id.startsWith('launch-'))
      ).toBe(true)
    })
    const placeholder = useAcpStore
      .getState()
      .sessionIndex.find((entry) => entry.id.startsWith('launch-'))!.id
    await waitFor(() => expect(useAcpStore.getState().sessions[placeholder]).toBeDefined())

    // User immediately switches to Project B (fast restore).
    clickProject('proj-b')
    await waitFor(() => expect(visibleWorkspaceId()).toBe(PROJECT_B.id))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/'))
    const urlBefore = screen.getByTestId('location').textContent
    const titleBefore = screen.getByTestId('canvas-title').textContent
    const updates: Array<{ workspace: string; title: string }> = []
    const unsub = useWorkspaceStore.subscribe(() =>
      updates.push({
        workspace: visibleWorkspaceId(),
        title: visibleView().title
      })
    )

    // The Bot's session finally finishes starting in the background.
    await act(async () => {
      promote.resolve(undefined)
    })
    await waitFor(() => {
      const botTree = useWorkspaceStore.getState().parkedTrees['bot:arch']
      expect(botTree).toBeDefined()
      const tabs = botTree ? getAllLeafPanes(botTree.root).flatMap((leaf) => leaf.tabs) : []
      expect(tabs.some((tab) => tab.id === 'chat-s-real')).toBe(true)
    })
    // Never a workspace change, never a title flash, never a URL change.
    expect(updates.every((entry) => entry.workspace === PROJECT_B.id)).toBe(true)
    expect(updates.every((entry) => entry.title === 'Project B')).toBe(true)
    expect(visibleWorkspaceId()).toBe(PROJECT_B.id)
    expect(screen.getByTestId('canvas-title').textContent).toBe(titleBefore)
    expect(screen.getByTestId('location').textContent).toBe(urlBefore)
    expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === placeholder)).toBe(
      false
    )
    expect(
      useAcpStore.getState().sessionIndex.find((entry) => entry.id === 's-real')?.botHome
    ).toBe(true)
    unsub()
  })

  it('Scenario 2b: same-workspace switch and closing the placeholder are never disturbed by a late launch', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A],
      activeProjectId: '',
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:arch',
      parkedTrees: {},
      root: {
        type: 'leaf',
        id: 'pane-arch',
        tabs: [
          { type: 'agent-chat', id: 'chat-other', sessionId: 'other', mountKey: 'chat-other' }
        ],
        activeTabId: 'chat-other'
      },
      activePaneId: 'pane-arch'
    })
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    h.listBots.mockResolvedValue({ ok: true, data: [BOT_A] })
    await useAcpStore.getState().saveAgentConfig({
      id: 'cfg-1',
      name: 'Agent One',
      command: 'x',
      args: [],
      env: {}
    })
    useAcpStore.setState((s) => ({
      agents: { ...s.agents, 'agent-1': { id: 'agent-1', capabilities: null } },
      agentStatus: { ...s.agentStatus, 'agent-1': 'connected' },
      configToLiveAgent: {
        ...s.configToLiveAgent,
        [agentReuseKey('cfg-1', BOT_A.folderPath, '')]: 'agent-1'
      },
      sessionIndex: [
        { id: 'other', title: 'Other chat', botSlug: 'arch', lastActivityAt: 2 } as never
      ]
    }))
    const newSession = deferred<{ sessionId: string }>()
    const promote = deferred<undefined>()
    h.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'acp_new_session') {
        return args?.ephemeral ? newSession.promise : { sessionId: 's-late' }
      }
      if (command === 'acp_promote_session') return promote.promise
      if (command === 'acp_send_prompt') return 'end_turn'
      if (command === 'acp_spawn_agent') {
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      }
      return undefined
    })

    renderApp('/c/other')
    useAcpStore.getState().prepareChat('cfg-1', BOT_A.folderPath, undefined, '', {
      silent: true,
      botSlug: 'arch',
      botHome: true
    })
    await act(async () => {
      newSession.resolve({ sessionId: 's-late' })
    })
    await waitFor(() =>
      expect(Object.values(useAcpStore.getState().preparedSessions)).toContain('s-late')
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send first message' }))
    let placeholder = ''
    await waitFor(() => {
      const found = useAcpStore
        .getState()
        .sessionIndex.find((entry) => entry.id.startsWith('launch-'))
      expect(found).toBeDefined()
      placeholder = found!.id
    })
    expect(useAcpStore.getState().sessions[placeholder]).toBeDefined()
    await waitFor(() =>
      expect(h.invoke.mock.calls.some((call) => call[0] === 'acp_promote_session')).toBe(true)
    )

    // User switches to the other chat in the same workspace (real tab click).
    const otherTab = await screen.findByRole('tab', { name: /Other chat/ })
    fireEvent.click(otherTab)
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch'))
    const activeBefore = useWorkspaceStore.getState().activePaneId
    const root = useWorkspaceStore.getState().root
    const activeTabBefore =
      root.type === 'leaf' ? root.tabs.find((tab) => tab.id === root.activeTabId)?.id : null
    expect(activeTabBefore).toBe('chat-other')
    const urlBefore = screen.getByTestId('location').textContent
    expect(urlBefore).toBe('/c/other')

    await act(async () => {
      promote.resolve(undefined)
    })
    await waitFor(() => {
      const leaf = findPaneById(useWorkspaceStore.getState().root, activeBefore)
      expect(leaf?.type === 'leaf' && leaf.tabs.some((tab) => tab.id === 'chat-s-late')).toBe(true)
    })
    const after = useWorkspaceStore.getState().root
    const activeAfter =
      after.type === 'leaf' ? after.tabs.find((tab) => tab.id === after.activeTabId)?.id : null
    expect(activeAfter).toBe('chat-other')
    // The placeholder completed as a background tab in the same pane: the
    // route must stay on the chat the user switched to, never jump to the
    // replaced real session.
    expect(screen.getByTestId('location').textContent).toBe(urlBefore)
    expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === placeholder)).toBe(
      false
    )
  })

  it('Scenario 2c: delayed bot-list lookups resolve out of order; only the last click (C) wins', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A],
      activeProjectId: PROJECT_A.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_A.id,
      parkedTrees: {},
      root: { type: 'leaf', id: 'pane-a', tabs: [], activeTabId: null },
      activePaneId: 'pane-a'
    })
    useBotWorkspaceStore.setState({ bots: [], loaded: true })
    const bots = {
      a: { ...BOT_A, slug: 'bot-a', name: 'Bot A' },
      b: { ...BOT_A, slug: 'bot-b', name: 'Bot B' },
      c: { ...BOT_A, slug: 'bot-c', name: 'Bot C' }
    }
    useAcpStore.setState({
      sessionIndex: [
        { id: 'sess-a', title: 'A', botSlug: 'bot-a', lastActivityAt: 3 } as never,
        { id: 'sess-b', title: 'B', botSlug: 'bot-b', lastActivityAt: 2 } as never,
        { id: 'sess-c', title: 'C', botSlug: 'bot-c', lastActivityAt: 1 } as never
      ]
    })
    const lookups: Record<string, ReturnType<typeof deferred<{ ok: boolean; data: BotView[] }>>> = {
      a: deferred(),
      b: deferred(),
      c: deferred()
    }
    let call = 0
    h.listBots.mockImplementation(() => {
      call += 1
      return (call === 1 ? lookups.a : call === 2 ? lookups.b : lookups.c).promise
    })

    // Three user clicks in order A, B, C while the bot list is still loading.
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: 'Open bot-chat A' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open bot-chat B' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open bot-chat C' }))
    // The host answers C first, then B, then A.
    await act(async () => {
      lookups.c.resolve({ ok: true, data: [bots.c] })
    })
    await waitFor(() => expect(visibleWorkspaceId()).toBe('bot:bot-c'))
    await act(async () => {
      lookups.b.resolve({ ok: true, data: [bots.b] })
      lookups.a.resolve({ ok: true, data: [bots.a] })
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(visibleWorkspaceId()).toBe('bot:bot-c')
    expect(useBotWorkspaceStore.getState().bots.map((bot) => bot.slug)).toEqual(['bot-c'])
    const root = useWorkspaceStore.getState().root
    expect(
      root.type === 'leaf'
        ? root.tabs.filter((tab) => tab.type === 'agent-chat').map((t) => t.id)
        : []
    ).toEqual(['chat-sess-c'])
  })

  it('Scenario 3: restarting the Main chat never resurrects old homes or flashes a second row', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A],
      activeProjectId: PROJECT_A.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_A.id,
      parkedTrees: {},
      root: { type: 'leaf', id: 'pane-a', tabs: [], activeTabId: null },
      activePaneId: 'pane-a'
    })
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    h.listBots.mockResolvedValue({ ok: true, data: [BOT_A] })
    await useAcpStore.getState().saveAgentConfig({
      id: 'cfg-1',
      name: 'Agent One',
      command: 'x',
      args: [],
      env: {}
    })
    const oldHomeEntry = {
      id: 's-old-home',
      title: 'Old home',
      botSlug: 'arch',
      botHome: true,
      agentId: 'agent-1',
      projectId: '',
      cwd: BOT_A.folderPath,
      lastActivityAt: 50,
      createdAt: 10
    }
    useAcpStore.setState((s) => ({
      agents: { ...s.agents, 'agent-1': { id: 'agent-1', capabilities: null } },
      agentStatus: { ...s.agentStatus, 'agent-1': 'connected' },
      configToLiveAgent: {
        ...s.configToLiveAgent,
        [agentReuseKey('cfg-1', BOT_A.folderPath, '')]: 'agent-1'
      },
      sessionIndex: [oldHomeEntry as never],
      sessions: {
        's-old-home': {
          id: 's-old-home',
          agentId: 'agent-1',
          cwd: BOT_A.folderPath,
          projectId: '',
          botSlug: 'arch',
          botHome: true,
          status: 'closed'
        } as never
      }
    }))

    const clearCalls: Array<ReturnType<typeof deferred<{ ok: boolean; data: string[] }>>> = []
    h.clearBotHome.mockImplementation(() => {
      const pending = deferred<{ ok: boolean; data: string[] }>()
      clearCalls.push(pending)
      return pending.promise
    })
    let prepDeferred: ReturnType<typeof deferred<{ sessionId: string }>> | null = null
    let promoteDeferred: ReturnType<typeof deferred<undefined>> | null = null
    let nextPrepareId = 's-real-new'
    let failPromotion = false
    h.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'acp_spawn_agent') {
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      }
      if (command === 'acp_new_session') {
        if (args?.ephemeral) {
          const d = deferred<{ sessionId: string }>()
          prepDeferred = d
          return prepDeferred.promise
        }
        return { sessionId: nextPrepareId }
      }
      if (command === 'acp_promote_session') {
        const d = deferred<undefined>()
        promoteDeferred = d
        return failPromotion ? Promise.reject(new Error('promotion failed')) : d.promise
      }
      if (command === 'acp_send_prompt') return 'end_turn'
      return undefined
    })

    // Subscribe to EVERY store notification: the effective bot list may never
    // show more than one main chat, and the placeholder and real row may never
    // coexist (the two ghost windows).
    const violations: string[] = []
    const unsubscribe = useAcpStore.subscribe((state) => {
      const effective = effectiveBotChatEntries(state.sessionIndex)
      const homes = effective.filter((entry) => entry.botSlug === 'arch' && entry.botHome === true)
      if (homes.length > 1)
        violations.push(`two effective homes: ${homes.map((h) => h.id).join(',')}`)
      for (const launch of state.sessionIndex.filter(
        (entry) => entry.botSlug === 'arch' && entry.id.startsWith('launch-')
      )) {
        const siblingReal = state.sessionIndex.find(
          (entry) =>
            entry.botSlug === 'arch' &&
            !entry.id.startsWith('launch-') &&
            entry.botHomeTxn !== undefined &&
            entry.botHomeTxn === launch.botHomeTxn
        )
        if (siblingReal) {
          violations.push(`placeholder and real row coexist: ${launch.id} + ${siblingReal.id}`)
        }
      }
    })

    renderApp()
    fireEvent.click(await screen.findByRole('button', { name: 'Open Arch Bot' }))
    await waitFor(() => expect(visibleWorkspaceId()).toBe('bot:arch'))
    await screen.findByTestId('bot-item-arch')

    const clickRestart = async (): Promise<void> => {
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Arch Bot' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Restart main chat' }))
      fireEvent.click(await screen.findByRole('button', { name: /确认重新开始/ }))
    }

    // 1) User restarts the main chat: the host reset is still in flight when a
    // stale history index refresh arrives with the old home still pinned.
    await clickRestart()
    await waitFor(() => expect(h.clearBotHome).toHaveBeenCalledTimes(1))
    const txn1 = h.clearBotHome.mock.calls[0][1] as string
    expect(typeof txn1).toBe('string')
    expect(
      chatsOfBot(effectiveBotChatEntries(useAcpStore.getState().sessionIndex), 'arch').home
    ).toBe(null)
    await act(async () => {
      await useAcpStore.getState().applySessionIndexSnapshot([{ ...oldHomeEntry } as never])
    })
    // The stale host row must not revive the old home while the reset is pending.
    expect(
      chatsOfBot(effectiveBotChatEntries(useAcpStore.getState().sessionIndex), 'arch').home
    ).toBe(null)
    expect(
      effectiveBotChatEntries(useAcpStore.getState().sessionIndex).find(
        (entry) => entry.id === 's-old-home'
      )?.botHome
    ).toBeUndefined()

    await act(async () => {
      clearCalls[0].resolve({ ok: true, data: ['s-old-home'] })
    })
    await waitFor(() =>
      expect(
        useAcpStore.getState().sessionIndex.find((entry) => entry.id === 's-old-home')?.botHome
      ).toBeUndefined()
    )
    await waitFor(() =>
      expect(useAcpStore.getState().sessions['s-old-home']?.botHome).toBeUndefined()
    )

    // 2) First send of the fresh home draft: warm prepared session, host
    // promotion delayed. The sidebar must only ever show ONE main chat.
    const txn = useBotHomeTxnStore.getState().draftTxnByBot.arch
    expect(txn).toBe(txn1)
    useAcpStore.getState().prepareChat('cfg-1', BOT_A.folderPath, undefined, '', {
      silent: true,
      botSlug: 'arch',
      botHome: true,
      ...(txn ? { botHomeTxn: txn } : {})
    })
    await waitFor(() => expect(prepDeferred).not.toBeNull())
    await act(async () => {
      prepDeferred!.resolve({ sessionId: nextPrepareId })
    })
    await waitFor(() =>
      expect(Object.values(useAcpStore.getState().preparedSessions)).toContain(nextPrepareId)
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send first message' }))
    await waitFor(() => expect(promoteDeferred).not.toBeNull())
    const launchId = useAcpStore
      .getState()
      .sessionIndex.find((entry) => entry.id.startsWith('launch-'))?.id
    expect(launchId).toBeTruthy()
    // Host promotion still pending: only the placeholder row exists.
    expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === nextPrepareId)).toBe(
      false
    )
    expect(
      useAcpStore
        .getState()
        .sessionIndex.filter((entry) => entry.botSlug === 'arch' && entry.botHome === true)
    ).toHaveLength(1)
    expect(
      useAcpStore.getState().sessionIndex.find((entry) => entry.id === launchId)?.botHomeTxn
    ).toBe(txn)

    await act(async () => {
      promoteDeferred!.resolve(undefined)
    })
    await waitFor(() =>
      expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === nextPrepareId)).toBe(
        true
      )
    )
    expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === launchId)).toBe(false)
    expect(
      useAcpStore.getState().sessionIndex.find((entry) => entry.id === nextPrepareId)?.botHome
    ).toBe(true)
    expect(
      effectiveBotChatEntries(useAcpStore.getState().sessionIndex).filter(
        (entry) => entry.botSlug === 'arch' && entry.botHome === true
      )
    ).toHaveLength(1)

    // 3) Two consecutive restarts with out-of-order host confirmations stay clean.
    prepDeferred = null
    promoteDeferred = null
    const txn2Index = clearCalls.length
    await clickRestart()
    await waitFor(() => expect(h.clearBotHome).toHaveBeenCalledTimes(txn2Index + 1))
    const txn2 = h.clearBotHome.mock.calls[txn2Index][1] as string
    await clickRestart()
    await waitFor(() => expect(h.clearBotHome).toHaveBeenCalledTimes(txn2Index + 2))
    const txn3 = h.clearBotHome.mock.calls[txn2Index + 1][1] as string
    expect(txn2).not.toBe(txn3)
    // Answer the newer restart first, then the older one late.
    await act(async () => {
      clearCalls[txn2Index + 1].resolve({ ok: true, data: [] })
    })
    await act(async () => {
      clearCalls[txn2Index].resolve({ ok: true, data: [nextPrepareId] })
    })
    await act(async () => {
      await useAcpStore
        .getState()
        .applySessionIndexSnapshot([
          { ...oldHomeEntry, id: nextPrepareId, botHome: true, botHomeTxn: txn } as never
        ])
    })
    expect(
      chatsOfBot(effectiveBotChatEntries(useAcpStore.getState().sessionIndex), 'arch').home
    ).toBe(null)

    // 4) Promotion failure rollback: the placeholder stays the single error row,
    // the failed real session never appears as a ghost home.
    const failTxn = useBotHomeTxnStore.getState().draftTxnByBot.arch
    nextPrepareId = 's-failed-promote'
    failPromotion = true
    useAcpStore.getState().prepareChat('cfg-1', BOT_A.folderPath, undefined, '', {
      silent: true,
      botSlug: 'arch',
      botHome: true,
      ...(failTxn ? { botHomeTxn: failTxn } : {})
    })
    await waitFor(() => expect(prepDeferred).not.toBeNull())
    await act(async () => {
      prepDeferred!.resolve({ sessionId: nextPrepareId })
    })
    await waitFor(() =>
      expect(Object.values(useAcpStore.getState().preparedSessions)).toContain(nextPrepareId)
    )
    fireEvent.click(screen.getByRole('button', { name: 'Send first message' }))
    await waitFor(() => {
      const failedLaunch = useAcpStore
        .getState()
        .sessionIndex.find((entry) => entry.id.startsWith('launch-'))
      expect(failedLaunch?.status).toBe('error')
    })
    expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === nextPrepareId)).toBe(
      false
    )
    expect(
      effectiveBotChatEntries(useAcpStore.getState().sessionIndex).filter(
        (entry) => entry.botSlug === 'arch' && entry.botHome === true
      )
    ).toHaveLength(1)
    expect(violations).toEqual([])
    unsubscribe()
  })

  it('Scenario 5: the new-chat overlay keeps the covered old chat unread until it is seen', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A],
      activeProjectId: PROJECT_A.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_A.id,
      parkedTrees: {},
      root: {
        type: 'split',
        id: 'split-1',
        direction: 'horizontal',
        sizes: [50, 50],
        children: [
          {
            type: 'leaf',
            id: 'left',
            tabs: [
              { type: 'agent-chat', id: 'chat-left', sessionId: 'left-chat', mountKey: 'chat-left' }
            ],
            activeTabId: 'chat-left'
          },
          {
            type: 'leaf',
            id: 'right',
            tabs: [
              {
                type: 'agent-chat',
                id: 'chat-right',
                sessionId: 'right-chat',
                mountKey: 'chat-right'
              }
            ],
            activeTabId: 'chat-right'
          }
        ]
      },
      activePaneId: 'left',
      agentLauncherPaneId: null
    })
    useAcpStore.setState({
      sessionIndex: [
        { id: 'left-chat', title: 'Left', projectId: PROJECT_A.id, lastActivityAt: 2 } as never,
        { id: 'right-chat', title: 'Right', projectId: PROJECT_A.id, lastActivityAt: 1 } as never
      ]
    })
    useChatActivityStore.setState({ sessions: {}, viewing: [] })

    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const visibilitySpy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('visible' as DocumentVisibilityState)
    const readMarks: string[] = []
    h.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'mark_chat_read') {
        const sessionId = String(args?.sessionId ?? '')
        readMarks.push(sessionId)
        // Host ack: clear the unread marker for that chat.
        useChatActivityStore.setState((state) => {
          const record = state.sessions[sessionId]
          if (!record) return state
          return {
            sessions: {
              ...state.sessions,
              [sessionId]: { ...record, unread: false, turnEnd: null }
            }
          }
        })
        return { sessionId, seq: Number(args?.seq ?? 0) }
      }
      return undefined
    })

    renderApp()
    expect(await screen.findByTestId('chat-panel-left-chat')).toBeInTheDocument()
    await waitFor(() =>
      expect(useChatActivityStore.getState().viewing).toEqual(['left-chat', 'right-chat'])
    )

    // User opens the new-chat overlay on the LEFT pane; it covers the old chat.
    fireEvent.click(screen.getByRole('button', { name: 'Open new-chat overlay' }))
    const dialog = await screen.findByRole('dialog', { name: 'Agent launcher' })
    await waitFor(() => expect(useChatActivityStore.getState().viewing).toEqual(['right-chat']))
    expect(screen.getByTestId('chat-panel-left-chat')).toHaveAttribute('data-chat-visible', 'false')
    expect(screen.getByTestId('chat-panel-right-chat')).toHaveAttribute('data-chat-visible', 'true')

    // Both chats receive a new reply while the overlay is up.
    const turnEnd = { seq: 5, logEpoch: 'e1' }
    act(() => {
      useChatActivityStore.setState({
        sessions: {
          'left-chat': { busy: false, needsYou: false, unread: true, turnEnd },
          'right-chat': { busy: false, needsYou: false, unread: true, turnEnd }
        }
      })
    })
    await waitFor(() => expect(readMarks).toContain('right-chat'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The covered left chat stays unread; the visible right one is read.
    expect(readMarks).not.toContain('left-chat')
    expect(useChatActivityStore.getState().sessions['left-chat']?.unread).toBe(true)
    expect(useChatActivityStore.getState().sessions['right-chat']?.unread).toBe(false)

    // Escape closes the overlay (real keyboard path) and the left chat is seen.
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Agent launcher' })).toBeNull())
    await waitFor(() => expect(readMarks).toContain('left-chat'))
    await waitFor(() =>
      expect(useChatActivityStore.getState().sessions['left-chat']?.unread).toBe(false)
    )
    expect(screen.getByTestId('chat-panel-left-chat')).toHaveAttribute('data-chat-visible', 'true')
    focusSpy.mockRestore()
    visibilitySpy.mockRestore()
  })

  it('Item #240: project/Bot avatar or name restores the workspace; the separate chevron only folds the chat list; a chat row opens exactly that chat', async () => {
    const PROJECT_A_CHAT = {
      ...mockSessionIndexEntry({
        id: 'proj-chat-a',
        title: 'Project Chat A',
        projectId: PROJECT_A.id,
        cwd: PROJECT_A.path,
        status: 'active',
        lastActivityAt: 2
      })
    }
    const BOT_HOME = mockSessionIndexEntry({
      id: 'bot-home-a',
      title: 'Arch home',
      botSlug: 'arch',
      botHome: true,
      lastActivityAt: 3
    })
    const BOT_CHAT = mockSessionIndexEntry({
      id: 'bot-chat-a',
      title: 'Secondary Bot Chat',
      botSlug: 'arch',
      lastActivityAt: 2
    })
    useProjectStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      activeProjectId: PROJECT_B.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_B.id,
      parkedTrees: {},
      root: { type: 'leaf', id: 'pane-b', tabs: [], activeTabId: null },
      activePaneId: 'pane-b',
      fullscreenPaneId: null,
      agentLauncherPaneId: null,
      agentBrowserPaneId: null
    })
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    useShellLayoutStore.setState({ status: 'ready' })
    h.listBots.mockResolvedValue({ ok: true, data: [BOT_A] })
    useAcpStore.setState({
      sessionIndex: [PROJECT_A_CHAT, BOT_HOME, BOT_CHAT]
    })

    function UnifiedRowsHarness(): JSX.Element {
      const { switchTo } = useProjectSwitch('item240-rows')
      useEditorPersistence(useProjectStore((state) => state.activeProjectId))
      const activeId = useWorkspaceStore((state) => state.activeProjectId)
      return (
        <TooltipProvider>
          <div data-testid="project-sidebar">
            <RailProjectItem
              project={PROJECT_A}
              isActive={activeId === PROJECT_A.id}
              isEditing={false}
              editName=""
              status={{ live: null, attentionCount: 0, crashed: false }}
              onOpenNeedsYou={() => {}}
              onClick={() => switchTo(PROJECT_A.id)}
              onNewChat={() => {}}
              onContextMenu={() => {}}
              onEditNameChange={() => {}}
              onSaveRename={() => {}}
              onCancelRename={() => {}}
              onSettingsClick={() => {}}
            />
            <RailProjectChats project={PROJECT_A} isOpenProject={activeId === PROJECT_A.id} />
            <RailProjectItem
              project={PROJECT_B}
              isActive={activeId === PROJECT_B.id}
              isEditing={false}
              editName=""
              status={{ live: null, attentionCount: 0, crashed: false }}
              onOpenNeedsYou={() => {}}
              onClick={() => switchTo(PROJECT_B.id)}
              onNewChat={() => {}}
              onContextMenu={() => {}}
              onEditNameChange={() => {}}
              onSaveRename={() => {}}
              onCancelRename={() => {}}
              onSettingsClick={() => {}}
            />
          </div>
          <div data-testid="bot-sidebar">
            <BotsSection />
          </div>
        </TooltipProvider>
      )
    }

    render(
      <MemoryRouter initialEntries={['/']}>
        <UnifiedRowsHarness />
      </MemoryRouter>
    )

    // Project row: icon/name restores workspace A.
    const projectAButton = await screen.findByRole('button', { name: /Project: Project A/ })
    fireEvent.click(projectAButton)
    await waitFor(() => expect(visibleWorkspaceId()).toBe(PROJECT_A.id))
    // Project chevron toggles the chat list only and never changes the workspace.
    const projectToggle = screen.getByRole('button', { name: 'Hide chats in Project A' })
    expect(projectToggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(projectToggle)
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Show chats in Project A' })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    )
    expect(visibleWorkspaceId()).toBe(PROJECT_A.id)
    fireEvent.click(screen.getByRole('button', { name: 'Show chats in Project A' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Hide chats in Project A' })).toHaveAttribute(
        'aria-expanded',
        'true'
      )
    )
    expect(visibleWorkspaceId()).toBe(PROJECT_A.id)

    // Clicking a specific project chat opens that exact chat.
    fireEvent.click(await screen.findByRole('button', { name: /^Project Chat A/ }))
    await waitFor(() => {
      const tabs = getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) => leaf.tabs)
      expect(tabs.some((tab) => tab.id === 'chat-proj-chat-a')).toBe(true)
    })

    // Bot row: avatar/name restores the Bot workspace (first entry opens main chat).
    fireEvent.click(await screen.findByRole('button', { name: 'Open Arch Bot' }))
    await waitFor(() => expect(visibleWorkspaceId()).toBe('bot:arch'))
    await waitFor(() => {
      const tabs = getAllLeafPanes(useWorkspaceStore.getState().root).flatMap((leaf) => leaf.tabs)
      expect(tabs.some((tab) => tab.id === 'chat-bot-home-a')).toBe(true)
    })
    // Bot chevron folds/expands only; workspace stays unchanged.
    fireEvent.click(screen.getByRole('button', { name: 'Hide chats of Arch Bot' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Show chats of Arch Bot' })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    )
    expect(visibleWorkspaceId()).toBe('bot:arch')
    fireEvent.click(screen.getByRole('button', { name: 'Show chats of Arch Bot' }))
    expect(await screen.findByText('Secondary Bot Chat')).toBeInTheDocument()
    expect(visibleWorkspaceId()).toBe('bot:arch')
    // Specific Bot chat opens precisely that session.
    fireEvent.click(screen.getByRole('button', { name: 'Secondary Bot Chat' }))
    await waitFor(() => {
      const state = useWorkspaceStore.getState()
      const tabs = getAllLeafPanes(state.root).flatMap((leaf) => leaf.tabs)
      expect(tabs.some((tab) => tab.id === 'chat-bot-chat-a')).toBe(true)
      expect(state.root.type === 'leaf' ? state.root.activeTabId : null).toBe('chat-bot-chat-a')
    })
  })

  it('Scenario 4: rapid Project -> Bot -> Group -> Project switches drop stale hydrations', async () => {
    useProjectStore.setState({
      projects: [PROJECT_A, PROJECT_B],
      activeProjectId: PROJECT_A.id,
      isLoaded: true
    })
    useWorkspaceStore.setState({
      activeProjectId: PROJECT_A.id,
      parkedTrees: {},
      root: { type: 'leaf', id: 'pane-a', tabs: [], activeTabId: null },
      activePaneId: 'pane-a'
    })
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    h.listBots.mockResolvedValue({ ok: true, data: [BOT_A] })
    h.listBotGroups.mockResolvedValue({ ok: true, data: [GROUP] })
    const bHydrate = deferred<{ success: boolean; data: null }>()
    h.persistenceRead.mockImplementation(async (key: string) =>
      key.includes(PROJECT_B.id) ? bHydrate.promise : { success: false, data: null }
    )

    renderApp()
    // Start switching to Project B (slow restore), then quickly enter Bot, then Group.
    clickProject('proj-b')
    await waitFor(() => expect(useProjectStore.getState().activeProjectId).toBe(PROJECT_B.id))
    fireEvent.click(await screen.findByRole('button', { name: 'Open Arch Bot' }))
    await waitFor(() => expect(visibleWorkspaceId()).toBe('bot:arch'))
    fireEvent.click(await screen.findByRole('button', { name: 'Team Group' }))
    await waitFor(() => expect(visibleWorkspaceId()).toBe('group:grp-1'))

    // The stale Project B restore lands late and is dropped.
    await act(async () => {
      bHydrate.resolve({ success: false, data: null })
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(visibleWorkspaceId()).toBe('group:grp-1')
    expect(screen.getByTestId('canvas-title')).toHaveTextContent('Team Group')

    // Then a stale Bot switch cannot overwrite an explicit Project A pick.
    clickProject('proj-a')
    await waitFor(() => expect(visibleWorkspaceId()).toBe(PROJECT_A.id))
    expect(screen.getByTestId('canvas-title')).toHaveTextContent('Project A')
  })
})
