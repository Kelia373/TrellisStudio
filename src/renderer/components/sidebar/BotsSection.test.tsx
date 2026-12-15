import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, store, workspace, rail } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    openBotFolder: vi.fn(),
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    listBotMemoryTopics: vi.fn(),
    listBotSkills: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn()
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
    ] as { id: string; name: string; templateId?: string; command?: string }[]
  },
  workspace: { addAgentChatTab: vi.fn() },
  rail: { collapsed: false, openChatId: null as string | null }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: Object.assign((selector: (state: typeof store) => unknown) => selector(store), {
    getState: () => store
  })
}))
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: { getState: () => workspace }
}))
vi.mock('@/components/shell/rail/rail-density', () => ({
  useRailCollapsed: () => rail.collapsed
}))
// The tree's rows are not about turns in flight: the row's time is enough.
vi.mock('@/components/shell/use-project-chats', () => ({
  useChatLiveState: () => ({ liveState: 'idle', statusWord: null, signals: {} }),
  useOpenChatSessionId: () => rail.openChatId
}))
vi.mock('@/lib/tauri-dialog', () => ({ confirm: vi.fn(async () => true) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppSettingsStore } from '@/stores/app-settings-store'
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

/** The bot's main chat, one other chat, and a chat that belongs elsewhere. */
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
  api.readBotFile.mockResolvedValue({ ok: true, data: { content: '', exists: true, bytes: 0 } })
  api.writeBotFile.mockResolvedValue({ ok: true, data: { content: '', exists: true, bytes: 0 } })
  api.listBotMemoryTopics.mockResolvedValue({ ok: true, data: [] })
  api.listBotSkills.mockResolvedValue({ ok: true, data: [] })
  api.saveBot.mockResolvedValue({ ok: true, data: DEV })
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  store.startChat.mockResolvedValue('session-1')
  store.sessionIndex = []
  store.agentConfigs = [
    { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
  ]
  useAppSettingsStore.getState().updateSetting('experimentalBot', true)
})

describe('BotsSection', () => {
  afterEach(() => {
    // Mounted dialogs subscribe to stores; unmount before the next test so a
    // previous tree cannot answer the next one's calls.
    cleanup()
    vi.clearAllMocks()
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)
    act(() => useSettingsModalStore.getState().close())
    rail.collapsed = false
    rail.openChatId = null
  })

  it('renders nothing while the bot experiment is off', () => {
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(screen.queryByText('Bots')).toBeNull()
    expect(screen.queryByText('No bots yet.')).toBeNull()
  })

  it('renders nothing in the collapsed Rail', () => {
    rail.collapsed = true

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(screen.queryByText('Bots')).toBeNull()
  })

  it('lists the bots the Rail may offer, and leaves a paused one out', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV, WRITER] })

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByText('Dev')).toBeTruthy()
    expect(screen.queryByText('Writer')).toBeNull()
  })

  it('says so when every bot is paused', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [WRITER] })

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByText('Every bot is paused')).toBeTruthy()
  })

  it('shows the main chat first, then the bot’s own chats, open by default', async () => {
    indexWithChats()

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByText('Main chat')).toBeTruthy()
    expect(screen.getByText('Fix the build')).toBeTruthy()
    expect(screen.queryByText('Not this bot')).toBeNull()
    expect(screen.getByText('2 chats')).toBeTruthy()

    // Folding is a click on the chevron; opening it again brings the rows back.
    fireEvent.click(screen.getByRole('button', { name: 'Hide chats of Dev' }))
    expect(screen.queryByText('Fix the build')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show chats of Dev' }))
    expect(screen.getByText('Fix the build')).toBeTruthy()
  })

  it('opens a chat from the tree in a tab', async () => {
    indexWithChats()

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByText('Fix the build'))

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
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('session-1')
  })

  it('starts a new chat from the row menu, not as the main chat', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'New chat as Dev' }))

    await waitFor(() => expect(store.startChat).toHaveBeenCalledTimes(1))
    expect(store.startChat).toHaveBeenCalledWith('agent-1', 'C:/data/bots/dev', undefined, '', {
      botSlug: 'dev',
      botHome: false
    })
  })

  it('starts a custom-API bot on its OpenCode config, not on the last chat’s agent', async () => {
    api.listBots.mockResolvedValue({
      ok: true,
      data: [
        {
          ...DEV,
          engineBinding: { kind: 'opencode-api', agentId: null, providerId: 'apip-1', model: null }
        }
      ]
    })
    store.agentConfigs = [
      { id: 'cfg-claude', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' },
      { id: 'cfg-opencode', name: 'OpenCode', templateId: 'opencode', command: 'opencode' }
    ]

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'New chat as Dev' }))

    await waitFor(() => expect(store.startChat).toHaveBeenCalledTimes(1))
    expect(store.startChat).toHaveBeenCalledWith(
      'cfg-opencode',
      'C:/data/bots/dev',
      undefined,
      '',
      { botSlug: 'dev', botHome: false }
    )
  })

  it('opens the bot folder and the bot settings from the row', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Open Dev folder' }))
    await waitFor(() => expect(api.openBotFolder).toHaveBeenCalledWith('dev'))

    fireEvent.click(screen.getByRole('button', { name: 'Dev settings' }))
    expect(await screen.findByText('Soul and memory')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Delete bot/ })).toBeTruthy()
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

  it('reloads the list when the settings modal closes', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await waitFor(() => expect(api.listBots).toHaveBeenCalledTimes(1))

    act(() => useSettingsModalStore.getState().openApp())
    expect(api.listBots).toHaveBeenCalledTimes(1)

    useSettingsModalStore.getState().close()
    await waitFor(() => expect(api.listBots).toHaveBeenCalledTimes(2))
  })

  it('renders a DiceBear avatar on the bot row and marks the active chat row open', async () => {
    indexWithChats()
    rail.openChatId = 's-2'

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByText('Fix the build')).toBeTruthy()
    expect(screen.getByTestId('bot-avatar').getAttribute('data-avatar-seed')).toBe('dev')
    expect(screen.getByRole('button', { name: 'Fix the build' }).getAttribute('aria-current')).toBe(
      'true'
    )
    expect(
      screen.getByRole('button', { name: 'Main chat' }).getAttribute('aria-current')
    ).toBeNull()
  })
})
