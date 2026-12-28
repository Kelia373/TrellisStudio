import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, clipboard, acpState, log, botItemsApi } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    listBotMemoryTopics: vi.fn(),
    listBotSkills: vi.fn(),
    readBotSkill: vi.fn(),
    writeBotSkill: vi.fn(),
    previewBot: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    openBotFolder: vi.fn()
  },
  clipboard: {
    writeText: vi.fn(async () => undefined)
  },
  botItemsApi: {
    listBotItems: vi.fn()
  },
  acpState: {
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ],
    mcpServers: [
      { id: 'mcp-1', name: 'Linear' },
      { id: 'mcp-2', name: 'GitHub' }
    ],
    agentOptionsCache: {},
    sessions: {},
    messages: {},
    sessionIndex: [] as Array<Record<string, unknown>>,
    startChat: vi.fn(),
    applyPendingLauncherOptions: vi.fn(async () => undefined),
    openHistorySession: vi.fn(async () => undefined)
  },
  log: vi.fn(async () => undefined)
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...botItemsApi }
})
vi.mock('@/lib/bot-groups-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/bot-groups-api')>('@/lib/bot-groups-api')
  return {
    ...actual,
    listBotGroups: vi.fn(async () => ({ ok: true, data: [] })),
    getBotGroup: vi.fn(async () => ({ ok: false, message: 'not found' })),
    listBotGroupItems: vi.fn(async () => ({ ok: true, data: [] }))
  }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard,
  filesystemApi: {
    grantFsScope: vi.fn(async () => ({ success: true, data: { granted: [], failed: [] } }))
  },
  persistenceApi: {
    read: vi.fn(),
    write: vi.fn(async () => ({ success: true, data: undefined })),
    writeDebounced: vi.fn(async () => ({ success: true, data: undefined })),
    delete: vi.fn(async () => ({ success: true, data: undefined }))
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: log }))
vi.mock('@/hooks/use-agent-skills', () => ({
  useAgentSkills: () => ({ skills: [], loading: false, reload: vi.fn() })
}))
vi.mock('@/components/bots/BotModelPicker', () => ({
  BotModelPicker: () => <div data-testid="mock-bot-model-picker">Claude Code</div>
}))
vi.mock('@/components/file-explorer/FileExplorer', () => ({
  FileExplorer: () => <div data-testid="file-explorer" />
}))
vi.mock('@/stores/acp-store', () => ({
  isEphemeralAcpSession: () => false,
  useAcpStore: Object.assign(
    (selector: (state: typeof acpState) => unknown) => selector(acpState),
    {
      getState: () => acpState
    }
  )
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

import { SidePanelColumn } from '@/components/shell/SidePanelColumn'
import { TooltipProvider } from '@/components/ui/tooltip'
import { botToVirtualProject, parseWorkspaceTarget } from '@/lib/workspace-target'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { resetBotSettingsDraftsForTests } from '@/stores/bot-settings-draft-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import {
  resetShellLayoutStoreForTests,
  useShellLayoutStore,
  useSidePanelVisible
} from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { BotsSection } from '../BotsSection'

function makeBot(slug: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    slug,
    name,
    avatar: 'thumbs:orca:d8e6f8',
    engineBinding: { kind: 'acp' as const, agentId: 'agent-1', providerId: null, model: null },
    memoryMode: 'trellis' as const,
    includeUserMd: true,
    mcpMode: 'inherit' as const,
    mcpServerIds: [],
    skillMode: 'inherit' as const,
    skillNames: [],
    permissionBias: 'same-as-chat' as const,
    enabled: true,
    extraArgs: [],
    defaultWorkingDir: null,
    soulBytes: 24,
    memoryLines: 2,
    skills: [],
    folderPath: `C:/data/bots/${slug}`,
    ...overrides
  }
}

const ARCH_BOT = makeBot('arch', 'Arch', {
  mcpMode: 'isolated' as const,
  mcpServerIds: ['mcp-1']
})
const UI_BOT = makeBot('ui', 'UI Bot')

const ARCH_HOME_TAB = {
  type: 'agent-chat' as const,
  id: 'chat-arch-home',
  sessionId: 'arch-home',
  mountKey: 'chat-arch-home'
}
const ARCH_SIDE_TAB = {
  type: 'agent-chat' as const,
  id: 'chat-arch-side',
  sessionId: 'arch-side',
  mountKey: 'chat-arch-side'
}
const ARCH_EDITOR_TAB = {
  type: 'editor' as const,
  id: 'edit-C:/data/bots/arch/notes.md',
  filePath: 'C:/data/bots/arch/notes.md'
}
const UI_EDITOR_TAB = {
  type: 'editor' as const,
  id: 'edit-C:/data/bots/ui/README.md',
  filePath: 'C:/data/bots/ui/README.md'
}

function tree(
  paneId: string,
  tabs: Array<Record<string, unknown>>,
  activeTabId: string | null
): Record<string, unknown> {
  return {
    root: { type: 'leaf', id: paneId, tabs, activeTabId },
    activePaneId: paneId,
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  }
}

function WorkspaceHarness(): React.JSX.Element {
  const activeId = useWorkspaceStore((state) => state.activeProjectId)
  const root = useWorkspaceStore((state) => state.root)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const target = parseWorkspaceTarget(activeId)
  const bot =
    target.kind === 'bot' ? bots.find((candidate) => candidate.slug === target.slug) : undefined
  const visible = useSidePanelVisible(activeId)
  const activeLeaf = root.type === 'leaf' ? root : null
  const activeTab = activeLeaf?.tabs.find((tab) => tab.id === activeLeaf.activeTabId)
  return (
    <TooltipProvider>
      <main data-testid="chat-canvas">
        {activeTab ? `${activeTab.type}:${activeTab.id}` : 'no-tab'}
      </main>
      <BotsSection />
      {bot && visible ? <SidePanelColumn activeProject={botToVirtualProject(bot)} /> : null}
    </TooltipProvider>
  )
}

function fileOutcome(slug: string, target: string) {
  return {
    ok: true as const,
    data: {
      target,
      content: `# ${target} for ${slug}`,
      exists: true,
      bytes: 16,
      revision: `rev-${slug}-${target}`
    }
  }
}

function seedWorkspace(
  activeProjectId: string,
  activeTree: Record<string, unknown>,
  parkedTrees: Record<string, Record<string, unknown>>
): void {
  useWorkspaceStore.setState({
    activeProjectId,
    parkedTrees,
    ...activeTree
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetBotSettingsDraftsForTests()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'ready',
    sidePanelVisible: false,
    sidePanelVisibleByProject: {},
    lastColumnTabByProject: {},
    botSettingsPageByProject: {}
  })
  useProjectStore.setState({ projects: [], activeProjectId: '' })
  useBotItemsStore.getState().reset()
  useBotWorkspaceStore.setState({
    bots: [ARCH_BOT, UI_BOT],
    loaded: true,
    busySlug: null,
    busyKind: null
  })
  api.listBots.mockResolvedValue({ ok: true, data: [ARCH_BOT, UI_BOT] })
  api.readBotFile.mockImplementation(async (slug: string, target: string) =>
    fileOutcome(slug, target)
  )
  api.writeBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
  })
  api.listBotMemoryTopics.mockResolvedValue({ ok: true, data: [] })
  api.listBotSkills.mockResolvedValue({ ok: true, data: [] })
  api.readBotSkill.mockResolvedValue({ ok: true, data: { name: 'notes', content: '' } })
  api.writeBotSkill.mockResolvedValue({ ok: true, data: { name: 'notes', content: '' } })
  api.previewBot.mockResolvedValue({
    ok: true,
    data: { instructions: '', skills: [], sources: [], bytes: 0 }
  })
  api.saveBot.mockImplementation(async (input: { slug: string; name: string }) => ({
    ok: true,
    data: { ...(input.slug === 'arch' ? ARCH_BOT : UI_BOT), name: input.name }
  }))
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  api.openBotFolder.mockResolvedValue({ ok: true, data: 'C:/data/bots/arch' })
  botItemsApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  acpState.sessionIndex = [
    {
      id: 'arch-home',
      title: 'Arch home',
      botSlug: 'arch',
      botHome: true,
      lastActivityAt: 100
    },
    {
      id: 'arch-side',
      title: 'Arch secondary chat',
      botSlug: 'arch',
      lastActivityAt: 90
    }
  ]
})

afterEach(() => {
  cleanup()
  resetBotSettingsDraftsForTests()
  resetShellLayoutStoreForTests()
  useBotItemsStore.getState().reset()
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
  useWorkspaceStore.setState({
    activeProjectId: '',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  } as never)
})

describe('Rail bot clicks restore existing workspace tabs (#145 follow-up)', () => {
  it.each([
    {
      label: 'non-main chat',
      archTabs: [ARCH_HOME_TAB, ARCH_SIDE_TAB],
      archActiveTabId: ARCH_SIDE_TAB.id
    },
    {
      label: 'editor file',
      archTabs: [ARCH_HOME_TAB, ARCH_EDITOR_TAB],
      archActiveTabId: ARCH_EDITOR_TAB.id
    }
  ])('A $label + MCP -> right-click B settings -> click A -> click B keeps both parked tabs, panels and no launcher', async ({
    archTabs,
    archActiveTabId
  }) => {
    seedWorkspace('bot:arch', tree('pane-arch', archTabs, archActiveTabId), {
      'bot:ui': tree('pane-ui', [UI_EDITOR_TAB], UI_EDITOR_TAB.id)
    })
    useShellLayoutStore.setState({
      sidePanelVisibleByProject: { 'bot:arch': true },
      lastColumnTabByProject: { 'bot:arch': 'settings' },
      botSettingsPageByProject: { 'bot:arch': 'tools' }
    })

    render(<WorkspaceHarness />)
    await screen.findByRole('button', { name: 'Open Arch' })
    expect(screen.getByTestId('chat-canvas')).toHaveTextContent(
      archActiveTabId === ARCH_SIDE_TAB.id
        ? `agent-chat:${ARCH_SIDE_TAB.id}`
        : `editor:${ARCH_EDITOR_TAB.id}`
    )
    expect(await screen.findAllByText('MCP 服务器')).not.toHaveLength(0)
    expect(screen.getByRole('switch', { name: 'Linear' })).toHaveAttribute('data-state', 'checked')

    // Right-click B's Rail row -> Bot settings keeps B's parked editor tab
    // and switches B's right panel to Settings / General.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open UI Bot' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bot settings' }))

    let state = useWorkspaceStore.getState()
    expect(state.activeProjectId).toBe('bot:ui')
    expect(state.root).toMatchObject({ activeTabId: UI_EDITOR_TAB.id })
    expect(state.agentLauncherPaneId).toBeNull()
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': true, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'settings', 'bot:ui': 'settings' },
      botSettingsPageByProject: { 'bot:arch': 'tools', 'bot:ui': 'general' }
    })
    const uiPanel = await screen.findByTestId('bot-settings-panel')
    expect(uiPanel).toHaveAttribute('data-bot', 'ui')
    expect(await within(uiPanel).findByLabelText('显示名称')).toBeInTheDocument()

    // Ordinary click A: restores A's parked active tab and A's MCP page; it
    // must not open the home chat nor overwrite A's right panel state.
    fireEvent.click(screen.getByRole('button', { name: 'Open Arch' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch'))
    state = useWorkspaceStore.getState()
    expect(state.root).toMatchObject({ activeTabId: archActiveTabId })
    expect(state.root.type === 'leaf' ? state.root.tabs : []).toHaveLength(archTabs.length)
    expect(state.agentLauncherPaneId).toBeNull()
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': true, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'settings', 'bot:ui': 'settings' },
      botSettingsPageByProject: { 'bot:arch': 'tools', 'bot:ui': 'general' }
    })
    const archPanel = await screen.findByTestId('bot-settings-panel')
    expect(archPanel).toHaveAttribute('data-bot', 'arch')
    expect(await screen.findAllByText('MCP 服务器')).not.toHaveLength(0)
    expect(screen.getByRole('switch', { name: 'Linear' })).toHaveAttribute('data-state', 'checked')

    // Ordinary click B: restores B's parked editor tab and B's Settings / General
    // panel; no home chat or launcher may be added.
    fireEvent.click(screen.getByRole('button', { name: 'Open UI Bot' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:ui'))
    state = useWorkspaceStore.getState()
    expect(state.root).toMatchObject({ activeTabId: UI_EDITOR_TAB.id })
    expect(state.root.type === 'leaf' ? state.root.tabs : []).toHaveLength(1)
    expect(state.agentLauncherPaneId).toBeNull()
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': true, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'settings', 'bot:ui': 'settings' },
      botSettingsPageByProject: { 'bot:arch': 'tools', 'bot:ui': 'general' }
    })
    const restoredUiPanel = await screen.findByTestId('bot-settings-panel')
    expect(restoredUiPanel).toHaveAttribute('data-bot', 'ui')
    expect(await within(restoredUiPanel).findByLabelText('显示名称')).toBeInTheDocument()
    expect(screen.getByTestId('chat-canvas')).toHaveTextContent(`editor:${UI_EDITOR_TAB.id}`)
  })

  it('A non-main chat + chats -> right-click B settings -> click A restores Chats -> close A and round-trip A/B without affecting the other panel', async () => {
    seedWorkspace('bot:arch', tree('pane-arch', [ARCH_HOME_TAB, ARCH_SIDE_TAB], ARCH_SIDE_TAB.id), {
      'bot:ui': tree('pane-ui', [UI_EDITOR_TAB], UI_EDITOR_TAB.id)
    })
    useShellLayoutStore.setState({
      sidePanelVisibleByProject: { 'bot:arch': true },
      lastColumnTabByProject: { 'bot:arch': 'chats' },
      botSettingsPageByProject: {}
    })

    render(<WorkspaceHarness />)
    await screen.findByRole('button', { name: 'Open Arch' })
    expect(screen.getByTestId('chat-canvas')).toHaveTextContent('agent-chat:chat-arch-side')
    expect(await screen.findByTestId('bot-chats-panel')).toBeInTheDocument()
    expect(screen.getByTestId('bot-side-panel-view-label')).toHaveTextContent('会话')

    // Right-click B settings while A's Connectors panel is open.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open UI Bot' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bot settings' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:ui'))
    expect(useWorkspaceStore.getState().root).toMatchObject({ activeTabId: UI_EDITOR_TAB.id })
    expect(useWorkspaceStore.getState().agentLauncherPaneId).toBeNull()
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': true, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'chats', 'bot:ui': 'settings' }
    })
    const uiPanel = await screen.findByTestId('bot-settings-panel')
    expect(uiPanel).toHaveAttribute('data-bot', 'ui')
    expect(await within(uiPanel).findByLabelText('显示名称')).toBeInTheDocument()

    // Ordinary click A restores its non-main chat and the Chats panel.
    fireEvent.click(screen.getByRole('button', { name: 'Open Arch' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch'))
    expect(useWorkspaceStore.getState().root).toMatchObject({ activeTabId: ARCH_SIDE_TAB.id })
    const archTabs =
      useWorkspaceStore.getState().root.type === 'leaf'
        ? useWorkspaceStore.getState().root.tabs
        : []
    expect(archTabs.map((tab) => tab.id)).toEqual([ARCH_HOME_TAB.id, ARCH_SIDE_TAB.id])
    expect(useWorkspaceStore.getState().agentLauncherPaneId).toBeNull()
    expect(await screen.findByTestId('bot-chats-panel')).toBeInTheDocument()
    expect(screen.getByTestId('bot-side-panel-view-label')).toHaveTextContent('会话')
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': true, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'chats', 'bot:ui': 'settings' },
      botSettingsPageByProject: { 'bot:ui': 'general' }
    })

    // Close A's panel via the real header close button, then round-trip A/B.
    fireEvent.click(screen.getByRole('button', { name: '关闭面板' }))
    await waitFor(() =>
      expect(useShellLayoutStore.getState().sidePanelVisibleByProject['bot:arch']).toBe(false)
    )
    expect(screen.queryByTestId('bot-chats-panel')).toBeNull()
    expect(useShellLayoutStore.getState().lastColumnTabByProject['bot:arch']).toBe('chats')
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject['bot:ui']).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Open UI Bot' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:ui'))
    expect(useWorkspaceStore.getState().root).toMatchObject({ activeTabId: UI_EDITOR_TAB.id })
    expect(useWorkspaceStore.getState().agentLauncherPaneId).toBeNull()
    const uiAfter = await screen.findByTestId('bot-settings-panel')
    expect(uiAfter).toHaveAttribute('data-bot', 'ui')
    expect(await within(uiAfter).findByLabelText('显示名称')).toBeInTheDocument()
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': false, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'chats', 'bot:ui': 'settings' }
    })

    fireEvent.click(screen.getByRole('button', { name: 'Open Arch' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch'))
    expect(useWorkspaceStore.getState().root).toMatchObject({ activeTabId: ARCH_SIDE_TAB.id })
    expect(useWorkspaceStore.getState().agentLauncherPaneId).toBeNull()
    expect(screen.queryByTestId('bot-chats-panel')).toBeNull()
    expect(screen.queryByTestId('bot-settings-panel')).toBeNull()
    expect(useShellLayoutStore.getState()).toMatchObject({
      sidePanelVisibleByProject: { 'bot:arch': false, 'bot:ui': true },
      lastColumnTabByProject: { 'bot:arch': 'chats', 'bot:ui': 'settings' }
    })

    // Reopening A later still shows Chats; it did not inherit B's Settings view.
    act(() => useShellLayoutStore.getState().setSidePanelVisible(true, 'bot:arch'))
    expect(await screen.findByTestId('bot-chats-panel')).toBeInTheDocument()
    expect(useShellLayoutStore.getState().lastColumnTabByProject['bot:ui']).toBe('settings')
  })

  it('treats an existing tab in a non-active split pane as content on ordinary Rail click', async () => {
    const splitRoot = {
      type: 'split' as const,
      id: 'split-arch',
      direction: 'vertical' as const,
      sizes: [50, 50],
      children: [
        { type: 'leaf' as const, id: 'pane-arch-empty', tabs: [], activeTabId: null },
        {
          type: 'leaf' as const,
          id: 'pane-arch-editor',
          tabs: [ARCH_EDITOR_TAB],
          activeTabId: ARCH_EDITOR_TAB.id
        }
      ]
    }
    seedWorkspace('bot:ui', tree('pane-ui', [UI_EDITOR_TAB], UI_EDITOR_TAB.id), {
      'bot:arch': {
        root: splitRoot,
        activePaneId: 'pane-arch-empty',
        fullscreenPaneId: null,
        agentLauncherPaneId: null,
        agentBrowserPaneId: null
      }
    })

    render(<WorkspaceHarness />)
    fireEvent.click(await screen.findByRole('button', { name: 'Open Arch' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch'))
    const state = useWorkspaceStore.getState()
    expect(state.activePaneId).toBe('pane-arch-empty')
    expect(state.agentLauncherPaneId).toBeNull()
    expect(state.root).toEqual(splitRoot)
  })

  it('defaults a first-time empty Bot workspace to the main chat and keeps explicit openMainChat unchanged', async () => {
    seedWorkspace('bot:ui', tree('pane-ui', [UI_EDITOR_TAB], UI_EDITOR_TAB.id), {})
    useShellLayoutStore.setState({ sidePanelVisibleByProject: { 'bot:ui': false } })
    render(<WorkspaceHarness />)
    await screen.findByRole('button', { name: 'Open Arch' })

    // First entry into Arch has no parked tree/content -> default main chat.
    fireEvent.click(screen.getByRole('button', { name: 'Open Arch' }))
    await waitFor(() => expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch'))
    expect(useWorkspaceStore.getState().root).toMatchObject({ activeTabId: 'chat-arch-home' })
    const archTabs =
      useWorkspaceStore.getState().root.type === 'leaf'
        ? useWorkspaceStore.getState().root.tabs
        : []
    expect(archTabs.map((tab) => tab.id)).toEqual(['chat-arch-home'])
    expect(useWorkspaceStore.getState().agentLauncherPaneId).toBeNull()

    // Explicit main-chat opening still activates the home chat over an existing
    // non-main parked tab.
    act(() => {
      seedWorkspace(
        'bot:arch',
        tree('pane-arch', [ARCH_HOME_TAB, ARCH_SIDE_TAB], ARCH_SIDE_TAB.id),
        {}
      )
    })
    await act(async () => {
      await useBotWorkspaceStore.getState().openMainChat(ARCH_BOT)
    })
    expect(useWorkspaceStore.getState().root).toMatchObject({ activeTabId: 'chat-arch-home' })
    const explicitTabs =
      useWorkspaceStore.getState().root.type === 'leaf'
        ? useWorkspaceStore.getState().root.tabs
        : []
    expect(explicitTabs.map((tab) => tab.id)).toEqual(['chat-arch-home', 'chat-arch-side'])
  })
})
