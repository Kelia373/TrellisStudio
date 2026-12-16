import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, clipboard, store, workspace, rail, botItemsApi } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    openBotFolder: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    writeBotFile: vi.fn()
  },
  botItemsApi: {
    listBotItems: vi.fn()
  },
  clipboard: {
    writeText: vi.fn(async () => undefined)
  },
  store: {
    sessionIndex: [] as {
      id: string
      title: string
      botSlug?: string
      botHome?: boolean
      lastActivityAt: number
    }[],
    startChat: vi.fn(),
    mcpServers: [] as { id?: string; name: string }[],
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ] as { id: string; name: string; templateId?: string; command?: string }[],
    agentOptionsCache: {},
    sessions: {} as Record<string, unknown>,
    applyPendingLauncherOptions: vi.fn(async () => undefined),
    openHistorySession: vi.fn(async () => undefined)
  },
  workspace: {
    activeProjectId: 'proj-1',
    parkedTrees: {} as Record<string, unknown>,
    activePaneId: 'pane-1',
    agentLauncherPaneId: null as string | null,
    root: {
      type: 'leaf',
      id: 'pane-1',
      tabs: [] as Array<{ id: string; type: string }>,
      activeTabId: null as string | null
    },
    activateProject: vi.fn((id: string) => {
      workspace.activeProjectId = id
    }),
    showAgentLauncher: vi.fn((paneId: string) => {
      workspace.agentLauncherPaneId = paneId
    }),
    addAgentChatTab: vi.fn(),
    dropProjectTree: vi.fn()
  },
  rail: { collapsed: false, openChatId: null as string | null }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...botItemsApi }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard
}))
vi.mock('@/lib/no-project-chat', () => ({
  leaveQuickChatView: vi.fn()
}))
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: Object.assign((selector: (state: typeof store) => unknown) => selector(store), {
    getState: () => store
  })
}))
vi.mock('@/stores/workspace-store', () => ({
  findPaneById: (root: typeof workspace.root, paneId: string) =>
    root.type === 'leaf' && root.id === paneId ? root : null,
  useWorkspaceStore: Object.assign(
    (selector: (state: typeof workspace) => unknown) => selector(workspace),
    { getState: () => workspace }
  )
}))
vi.mock('@/components/shell/rail/rail-density', () => ({
  useRailCollapsed: () => rail.collapsed
}))
vi.mock('@/components/shell/use-project-chats', () => ({
  useChatLiveState: () => ({ liveState: 'idle', statusWord: null, signals: {} }),
  useOpenChatSessionId: () => rail.openChatId
}))
vi.mock('@/components/bots/BotModelPicker', () => ({
  BotModelPicker: () => <div data-testid="mock-bot-model-picker">Claude Code</div>
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { TooltipProvider } from '@/components/ui/tooltip'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotsSection } from './BotsSection'

const DEV = {
  slug: 'dev',
  name: 'Dev',
  avatar: null,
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
  defaultWorkingDir: null as string | null,
  soulBytes: 10,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/dev'
}

const WRITER = { ...DEV, slug: 'writer', name: 'Writer', enabled: false }

const NOW = Date.now()

function indexWithChats(): void {
  store.sessionIndex = [
    {
      id: 's-home',
      title: 'Dev notes',
      botSlug: 'dev',
      botHome: true,
      lastActivityAt: NOW - 60_000
    },
    { id: 's-2', title: 'Fix the build', botSlug: 'dev', lastActivityAt: NOW - 3_600_000 },
    { id: 's-3', title: 'Not this bot', botSlug: 'writer', lastActivityAt: NOW }
  ]
}

beforeEach(() => {
  botItemsApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
  api.openBotFolder.mockResolvedValue({ ok: true, data: 'C:/data/bots/dev' })
  api.saveBot.mockResolvedValue({ ok: true, data: DEV })
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  api.writeBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
  })
  store.startChat.mockResolvedValue('session-1')
  store.sessionIndex = []
  store.agentConfigs = [
    { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
  ]
  workspace.activeProjectId = 'proj-1'
  workspace.activePaneId = 'pane-1'
  workspace.agentLauncherPaneId = null
  workspace.root = { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
})

describe('BotsSection', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    useBotItemsStore.getState().reset()
    useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
    act(() => useSettingsModalStore.getState().close())
    rail.collapsed = false
    rail.openChatId = null
  })

  it('renders nothing while Rail is collapsed', () => {
    rail.collapsed = true
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    expect(screen.queryByText('Bots')).toBeNull()
  })

  it('lists enabled bots cleanly without cluttering hover buttons and enters the bot workspace on click', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV, WRITER] })
    indexWithChats()

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByText('Dev')).toBeTruthy()
    expect(screen.getByText('Writer')).toBeTruthy()
    expect(screen.getByText('Paused')).toBeTruthy()
    // Old 3 inline hover action buttons are removed from the minimal row.
    expect(screen.queryByRole('button', { name: 'New chat as Dev' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open Dev folder' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dev settings' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Open Dev' }))
    expect(workspace.activeProjectId).toBe('bot:dev')
    expect(workspace.activateProject).toHaveBeenCalledWith('bot:dev')
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('s-home')
  })

  it('shows the main chat first, supports folding, and opens chats inside the bot workspace', async () => {
    indexWithChats()
    workspace.activeProjectId = 'bot:dev'
    rail.openChatId = 's-2'

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByText('Main chat')).toBeTruthy()
    expect(screen.getByText('Fix the build')).toBeTruthy()
    expect(screen.queryByText('Not this bot')).toBeNull()
    expect(screen.getByRole('button', { name: 'Fix the build' }).getAttribute('aria-current')).toBe(
      'true'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Hide chats of Dev' }))
    expect(screen.queryByText('Fix the build')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show chats of Dev' }))
    expect(screen.getByText('Fix the build')).toBeTruthy()

    fireEvent.click(screen.getByText('Fix the build'))
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('s-2')
  })

  it('opens the instant draft launcher for the main chat when none exists yet', async () => {
    workspace.root = {
      type: 'leaf',
      id: 'pane-1',
      tabs: [{ id: 'term-1', type: 'terminal' }],
      activeTabId: 'term-1'
    }
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Start the main chat' }))

    expect(store.startChat).not.toHaveBeenCalled()
    expect(workspace.activateProject).toHaveBeenCalledWith('bot:dev')
    expect(workspace.showAgentLauncher).toHaveBeenCalledWith('pane-1')
    expect(workspace.addAgentChatTab).not.toHaveBeenCalled()
  })

  it('opens the instant draft launcher from the right-click New chat action', async () => {
    workspace.root = {
      type: 'leaf',
      id: 'pane-1',
      tabs: [{ id: 'term-1', type: 'terminal' }],
      activeTabId: 'term-1'
    }
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Open Dev' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New chat' }))

    expect(store.startChat).not.toHaveBeenCalled()
    expect(workspace.activateProject).toHaveBeenCalledWith('bot:dev')
    expect(workspace.showAgentLauncher).toHaveBeenCalledWith('pane-1')
  })

  it('pauses and resumes a bot from the context menu and keeps enabled in sync', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV, WRITER] })
    api.saveBot
      .mockResolvedValueOnce({ ok: true, data: { ...DEV, enabled: false } })
      .mockResolvedValueOnce({ ok: true, data: { ...WRITER, enabled: true } })
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Open Dev' }))
    expect(screen.getByRole('menuitem', { name: 'New chat' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Resume bot' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pause bot' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev', enabled: false })
    await waitFor(() => expect(screen.getAllByText('Paused')).toHaveLength(2))

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Writer' }))
    expect(screen.queryByRole('menuitem', { name: 'Pause bot' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Resume bot' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resume bot' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(2))
    expect(api.saveBot.mock.calls[1][0]).toMatchObject({ slug: 'writer', enabled: true })
    await waitFor(() => expect(screen.getAllByText('Paused')).toHaveLength(1))
  })

  it('shows busy feedback from store state and releases it', async () => {
    useBotWorkspaceStore.setState({ bots: [DEV], loaded: true, busySlug: 'dev', busyKind: 'new' })
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    expect(await screen.findByText('Starting…')).toBeTruthy()
    act(() => useBotWorkspaceStore.setState({ busySlug: null, busyKind: null }))
    await waitFor(() => expect(screen.queryByText('Starting…')).toBeNull())
  })

  it('exposes New chat, Bot settings, Open folder, Copy path and Delete bot in the right-click context menu', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    const rowBtn = await screen.findByRole('button', { name: 'Open Dev' })
    fireEvent.contextMenu(rowBtn)

    expect(await screen.findByRole('menuitem', { name: 'New chat' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Open folder' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Delete bot…' })).toBeTruthy()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy path' }))
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith('C:/data/bots/dev'))

    fireEvent.contextMenu(rowBtn)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bot settings' }))
    expect(useSettingsModalStore.getState().view).toBe('bot')
    expect(useSettingsModalStore.getState().botSlug).toBe('dev')
  })

  it('filters the tree by name and says when nothing matches', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV, { ...WRITER, enabled: true }] })

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Search bots' }))
    fireEvent.change(screen.getByLabelText('Filter the bots'), { target: { value: 'wri' } })

    expect(screen.getByText('Writer')).toBeTruthy()
    expect(screen.queryByText('Dev')).toBeNull()

    fireEvent.change(screen.getByLabelText('Filter the bots'), { target: { value: 'zeta' } })
    expect(screen.getByText('No bots match')).toBeTruthy()
  })

  it('keeps a paused bot listed dimmed with no child chats and no expand control', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [WRITER] })
    store.sessionIndex = [
      {
        id: 's-w-home',
        title: 'Writer home',
        botSlug: 'writer',
        botHome: true,
        lastActivityAt: NOW
      }
    ]
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByRole('button', { name: 'Open Writer' })).toBeTruthy()
    expect(screen.getByText('Paused')).toBeTruthy()
    expect(screen.queryByText('Main chat')).toBeNull()
    expect(screen.queryByText('Writer home')).toBeNull()
    expect(screen.queryByRole('button', { name: /chats of Writer/ })).toBeNull()
    expect(screen.getByTestId('bot-item-writer').querySelector('.grayscale')).toBeTruthy()
  })

  it('shows a needs-you subtitle in orange when items wait on the owner', async () => {
    const item = (id: string) => ({
      id,
      botSlug: 'dev',
      title: id,
      doneMeans: '',
      description: '',
      status: 'needs_you' as const,
      links: [],
      createdAt: 1,
      updatedAt: 1
    })
    botItemsApi.listBotItems.mockResolvedValue({ ok: true, data: [item('a'), item('b')] })
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    const badge = await screen.findByTestId('bot-needs-you-dev')
    expect(badge.textContent).toBe('2 need you')
    expect(badge.className).toContain('text-orange-500')
  })

  it('does not refetch bot items when a new bots array keeps the same slug list', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: 'Open Dev' })
    await waitFor(() => expect(botItemsApi.listBotItems).toHaveBeenCalledTimes(1))
    expect(botItemsApi.listBotItems).toHaveBeenCalledWith('dev')

    // A refreshed bot row (enabled flag, metrics, file counts) arrives as a
    // fresh array with the same slugs: no full item refetch is triggered.
    act(() => {
      useBotWorkspaceStore.setState({ bots: [{ ...DEV, enabled: true, memoryLines: 4 }] })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(botItemsApi.listBotItems).toHaveBeenCalledTimes(1)
  })

  it('reloads the list when the settings modal closes', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await waitFor(() => expect(api.listBots).toHaveBeenCalledTimes(1))

    act(() => useSettingsModalStore.getState().openApp())
    expect(api.listBots).toHaveBeenCalledTimes(1)

    act(() => useSettingsModalStore.getState().close())
    await waitFor(() => expect(api.listBots).toHaveBeenCalledTimes(2))
  })
})
