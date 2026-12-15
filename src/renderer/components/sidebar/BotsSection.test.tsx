import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, clipboard, store, workspace, rail } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    openBotFolder: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    writeBotFile: vi.fn()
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
    activateProject: vi.fn((id: string) => {
      workspace.activeProjectId = id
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
import { useAppSettingsStore } from '@/stores/app-settings-store'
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
  permissionBias: 'workspace-write' as const,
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
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
  useAppSettingsStore.getState().updateSetting('experimentalBot', true)
})

describe('BotsSection', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)
    useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
    act(() => useSettingsModalStore.getState().close())
    rail.collapsed = false
    rail.openChatId = null
  })

  it('renders nothing while the bot experiment is off or Rail is collapsed', () => {
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    expect(screen.queryByText('Bots')).toBeNull()
    cleanup()

    useAppSettingsStore.getState().updateSetting('experimentalBot', true)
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
    expect(screen.queryByText('Writer')).toBeNull()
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

  it('starts the main chat from its fixed row when it does not exist yet', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Start the main chat' }))

    await waitFor(() => expect(store.startChat).toHaveBeenCalledTimes(1))
    expect(store.startChat).toHaveBeenCalledWith('agent-1', 'C:/data/bots/dev', undefined, '', {
      botSlug: 'dev',
      botHome: true
    })
    expect(workspace.activateProject).toHaveBeenCalledWith('bot:dev')
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('session-1')
  })

  it('shows immediate busy feedback while the main chat is starting, then releases it', async () => {
    let resolveStart!: (id: string) => void
    store.startChat.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveStart = resolve
      })
    )
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Start the main chat' }))
    await waitFor(() => expect(screen.getByText('Starting…')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Start the main chat' })).toBeDisabled()

    resolveStart('session-busy')
    await waitFor(() => expect(screen.queryByText('Starting…')).toBeNull())
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('session-busy')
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

  it('filters the tree by name and says when every bot is paused or nothing matches', async () => {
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
