import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetBotHomeTxnForTests } from '@/lib/bot-home-txn'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'

const { api, clipboard, store, workspace, rail, botItemsApi, templateMocks } = vi.hoisted(() => ({
  templateMocks: {
    templates: [
      {
        id: 'architect',
        category: 'engineering',
        name: { en: 'Architect', zh: '架构与调度官' },
        subtitle: { en: 'Scope, delegate, and gate delivery', zh: '需求拆解与派单把关' },
        summary: { en: 'Turns fuzzy requests into clear tasks.', zh: '把模糊需求拆成清晰任务。' },
        modelTierHint: { en: 'Flagship reasoning', zh: '旗舰推理' },
        defaultPermissionBias: 'ask',
        collaboration: {
          upstream: { en: 'Owner', zh: '负责人' },
          downstream: { en: 'Builders', zh: '执行方' }
        },
        avatar: { style: 'bottts', seed: 'orbit' },
        soulMd: '# Role\n\nYou are the Architect.\n',
        starterPrompt: { en: 'Map this project first.', zh: '先帮我梳理这个项目。' }
      },
      {
        id: 'tech-writer',
        category: 'general',
        name: { en: 'Tech Writer', zh: '文档与更新文案' },
        subtitle: { en: 'Docs grounded in real changes', zh: '基于真实变更写文档' },
        summary: { en: 'Writes release notes from real commits.', zh: '基于真实提交写发版说明。' },
        modelTierHint: { en: 'Documentation writing', zh: '文档写作' },
        defaultPermissionBias: 'accept-edits',
        collaboration: {
          upstream: { en: 'Real commits', zh: '真实提交' },
          downstream: { en: 'Requester', zh: '请求人' }
        },
        avatar: { style: 'pixel-art', seed: 'cosmos' },
        soulMd: '# Role\n\nYou are the Tech Writer.\n',
        starterPrompt: {
          en: 'Draft release notes from recent commits.',
          zh: '根据最近的提交记录起草更新说明。'
        }
      }
    ]
  },
  api: {
    listBots: vi.fn(),
    openBotFolder: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    writeBotFile: vi.fn(),
    clearBotHome: vi.fn()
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
      botSessionKind?: string
      refId?: string
      lastActivityAt: number
    }[],
    startChat: vi.fn(),
    mcpServers: [] as { id?: string; name: string }[],
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ] as { id: string; name: string; templateId?: string; command?: string }[],
    agentOptionsCache: {},
    sessions: {} as Record<string, unknown>,
    messages: {} as Record<string, Array<{ role: string; timestamp: number }>>,
    applyPendingLauncherOptions: vi.fn(async () => undefined),
    openHistorySession: vi.fn(async () => undefined),
    deleteHistorySession: vi.fn(async (id: string) => {
      store.sessionIndex = store.sessionIndex.filter((entry) => entry.id !== id)
    })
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
    removeTab: vi.fn(),
    dropProjectTree: vi.fn()
  },
  rail: {
    collapsed: false,
    openChatId: null as string | null,
    liveStateBySession: {} as Record<string, 'running' | 'needs-you' | 'done' | 'idle'>
  }
}))

// jsdom has no row geometry. Drive Motion's controlled callback while keeping
// the real Group and Item mounted for the row interaction tests.
const { captureReorder } = vi.hoisted(() => ({
  captureReorder: vi.fn<(values: string[], onReorder: (ids: string[]) => void) => void>()
}))

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    Reorder: {
      ...actual.Reorder,
      Group(props: React.ComponentProps<typeof actual.Reorder.Group<string[]>>) {
        captureReorder(props.values, props.onReorder)
        return <actual.Reorder.Group {...props} />
      }
    }
  }
})

function reorder(before: string[], after: string[]): void {
  const call = captureReorder.mock.lastCall
  if (!call) throw new Error('Expected a mounted Reorder.Group')
  const [values, onReorder] = call
  expect(values).toEqual(before)
  act(() => onReorder(after))
}

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/bot-templates', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-templates')>('@/lib/bot-templates')
  return {
    ...actual,
    loadBotTemplates: vi.fn(async () => templateMocks.templates),
    cachedBotTemplates: () => null
  }
})
vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...botItemsApi }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard,
  persistenceApi: {
    read: vi.fn(),
    write: vi.fn(async () => ({ success: true, data: undefined })),
    writeDebounced: vi.fn(async () => ({ success: true, data: undefined })),
    delete: vi.fn(async () => ({ success: true, data: undefined }))
  }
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
  agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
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
  useChatLiveState: (sessionId: string) => ({
    liveState: rail.liveStateBySession[sessionId] ?? 'idle',
    statusWord: null,
    signals: {}
  }),
  useOpenChatSessionId: () => rail.openChatId
}))
vi.mock('@/components/bots/BotModelPicker', () => ({
  BotModelPicker: () => <div data-testid="mock-bot-model-picker">Claude Code</div>
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { TooltipProvider } from '@/components/ui/tooltip'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotMailStore } from '@/stores/bot-mail-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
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
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
  _resetBotHomeTxnForTests()
  botItemsApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
  api.openBotFolder.mockResolvedValue({ ok: true, data: 'C:/data/bots/dev' })
  api.saveBot.mockResolvedValue({ ok: true, data: DEV })
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  api.writeBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
  })
  api.clearBotHome.mockResolvedValue({ ok: true, data: [] })
  store.startChat.mockResolvedValue('session-1')
  store.sessionIndex = []
  store.sessions = {}
  store.messages = {}
  useChatActivityStore.setState({ sessions: {}, viewing: [] })
  useBotMailStore.getState().reset()
  localStorage.removeItem('trellis:bots-sort-mode')
  localStorage.removeItem('trellis:bots-manual-order')
  localStorage.removeItem('trellis:bots-hide-paused')
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    readAtByGroup: {},
    refreshGroups: vi.fn(async () => [])
  })
  store.agentConfigs = [
    { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
  ]
  workspace.activeProjectId = 'proj-1'
  workspace.activePaneId = 'pane-1'
  workspace.agentLauncherPaneId = null
  workspace.root = { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
  useBotWorkspaceStore.setState({
    bots: [],
    loaded: false,
    busySlug: null,
    busyKind: null,
    draftHomeByBot: {}
  })
  useShellLayoutStore.setState({
    status: 'ready',
    sidePanelVisible: false,
    sidePanelVisibleByProject: {},
    lastColumnTabByProject: {},
    botSettingsPageByProject: {}
  })
})

describe('BotsSection', () => {
  afterEach(() => {
    cleanup()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    __resetServerCapabilityCache()
    _resetBotHomeTxnForTests()
    vi.clearAllMocks()
    useBotItemsStore.getState().reset()
    useBotMailStore.getState().reset()
    useChatActivityStore.setState({ sessions: {}, viewing: [] })
    useBotWorkspaceStore.setState({
      bots: [],
      loaded: false,
      busySlug: null,
      busyKind: null,
      draftHomeByBot: {}
    })
    useBotGroupsStore.setState({ groups: [], homesByGroup: {}, readAtByGroup: {} })
    localStorage.removeItem('trellis:bots-sort-mode')
    localStorage.removeItem('trellis:bots-manual-order')
    localStorage.removeItem('trellis:bots-hide-paused')
    act(() => useSettingsModalStore.getState().close())
    rail.collapsed = false
    rail.openChatId = null
    rail.liveStateBySession = {}
  })

  it('renders nothing while Rail is collapsed', async () => {
    rail.collapsed = true
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await waitFor(() => expect(useBotWorkspaceStore.getState().loaded).toBe(true))
    expect(screen.queryByText('Bots')).toBeNull()
    expect(captureReorder).not.toHaveBeenCalled()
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

    const row = screen.getByRole('button', { name: 'Open Dev' })
    fireEvent.pointerDown(row, { button: 0, pointerType: 'mouse' })
    fireEvent.pointerUp(row, { button: 0, pointerType: 'mouse' })
    fireEvent.click(row)
    expect(localStorage.getItem('trellis:bots-sort-mode')).toBeNull()
    expect(localStorage.getItem('trellis:bots-manual-order')).toBeNull()
    expect(workspace.activeProjectId).toBe('bot:dev')
    expect(workspace.activateProject).toHaveBeenCalledWith('bot:dev')
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('s-home')
  })

  it('keeps the current active tab when the already-active bot row is clicked', async () => {
    indexWithChats()
    workspace.activeProjectId = 'bot:dev'
    workspace.root = {
      type: 'leaf',
      id: 'pane-1',
      tabs: [
        { id: 'chat-home', type: 'chat' },
        { id: 'chat-s-2', type: 'chat' }
      ],
      activeTabId: 'chat-s-2'
    }
    rail.openChatId = 's-2'

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Open Dev' }))

    expect(workspace.root.activeTabId).toBe('chat-s-2')
    expect(workspace.addAgentChatTab).not.toHaveBeenCalledWith('s-home')
    expect(workspace.showAgentLauncher).not.toHaveBeenCalled()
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

  it('keeps the bot parent row minimal: no plus button, time trail or extra right-side action', async () => {
    indexWithChats()
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: 'Open Dev' })
    expect(screen.queryByRole('button', { name: 'New main chat' })).toBeNull()
    expect(screen.queryByTestId('bot-new-main-chat-dev')).toBeNull()
    const item = screen.getByTestId('bot-item-dev')
    expect(item.textContent).not.toMatch(/\b(now|\d+[mhd])\b/)
  })

  it('right-clicking the main chat exposes exactly Open chat and Restart; Restart confirms before opening a 0ms home draft', async () => {
    indexWithChats()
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

    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Main chat' }))
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((node) => node.textContent)).toEqual(['Open chat', 'Restart'])
    expect(screen.queryByRole('menuitem', { name: 'Delete chat' })).toBeNull()

    // Clicking Restart opens the confirmation dialog first without switching workspaces yet.
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restart' }))
    const cancelDialog = await screen.findByRole('alertdialog')
    expect(within(cancelDialog).getByText('重新开始主聊天')).toBeInTheDocument()
    expect(store.startChat).not.toHaveBeenCalled()
    expect(workspace.activateProject).not.toHaveBeenCalled()
    expect(workspace.showAgentLauncher).not.toHaveBeenCalled()
    expect(workspace.addAgentChatTab).not.toHaveBeenCalled()
    expect(workspace.activeProjectId).toBe('proj-1')
    expect(useBotWorkspaceStore.getState().draftHomeByBot.dev).toBeUndefined()

    // Cancel path closes the dialog and leaves the current workspace intact.
    fireEvent.click(within(cancelDialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(workspace.activateProject).not.toHaveBeenCalled()
    expect(workspace.showAgentLauncher).not.toHaveBeenCalled()
    expect(workspace.activeProjectId).toBe('proj-1')
    expect(useBotWorkspaceStore.getState().draftHomeByBot.dev).toBeUndefined()

    // Confirm path closes the dialog and enters the bot's 0ms home draft.
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Main chat' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restart' }))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认重新开始' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(store.startChat).not.toHaveBeenCalled()
    expect(workspace.activateProject).toHaveBeenCalledWith('bot:dev')
    expect(workspace.showAgentLauncher).toHaveBeenCalledWith('pane-1')
    expect(workspace.addAgentChatTab).not.toHaveBeenCalled()
    expect(useBotWorkspaceStore.getState().draftHomeByBot.dev).toBe(true)
  })

  it('right-clicking another bot chat exposes exactly Open chat and Delete chat', async () => {
    indexWithChats()
    workspace.activeProjectId = 'bot:dev'
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    const row = await screen.findByRole('button', { name: 'Fix the build' })
    fireEvent.contextMenu(row)
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((node) => node.textContent)).toEqual(['Open chat', 'Delete chat'])
    expect(screen.queryByRole('menuitem', { name: 'Restart' })).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Open chat' }))
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('s-2')

    fireEvent.contextMenu(row)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(store.deleteHistorySession).not.toHaveBeenCalledWith('s-2')
    expect(store.sessionIndex.some((entry) => entry.id === 's-2')).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(store.deleteHistorySession).not.toHaveBeenCalledWith('s-2')

    fireEvent.contextMenu(row)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete chat' }))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(store.deleteHistorySession).toHaveBeenCalledWith('s-2'))
    expect(workspace.removeTab).toHaveBeenCalledWith('chat-s-2')
    expect(store.sessionIndex.some((entry) => entry.id === 's-2')).toBe(false)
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

  it('shows a light working spinner on a bot with a busy bound session', async () => {
    indexWithChats()
    store.sessionIndex.push({
      id: 's-task',
      title: 'Peer mail task',
      botSlug: 'dev',
      botSessionKind: 'task',
      refId: 'thread:t-1',
      lastActivityAt: NOW
    })
    store.sessions = { 's-task': { id: 's-task', botSlug: 'dev', refId: 'thread:t-1' } }
    useChatActivityStore.setState({
      sessions: {
        's-task': {
          busy: true,
          needsYou: false,
          unread: false,
          turnEnd: null,
          projectId: null
        }
      },
      viewing: []
    })
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    const indicator = await screen.findByTestId('bot-working-dev')
    const mark = indicator.querySelector('[data-status-mark="running"]')
    expect(mark).toBeTruthy()
    expect(mark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(mark).not.toHaveClass('text-primary')
    const spinner = mark?.querySelector('svg[data-running-spinner]')
    expect(spinner).toBeTruthy()
    expect(spinner).toHaveClass('animate-spin', 'motion-reduce:animate-none')
    expect(screen.getByText('Peer mail task')).toBeTruthy()
    expect(screen.queryByTestId('bot-working-writer')).toBeNull()
  })

  it('uses the same theme-independent yellow spinner on a running bot child chat row', async () => {
    indexWithChats()
    rail.liveStateBySession = { 's-home': 'running' }
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    const chatButton = await screen.findByRole('button', { name: 'Main chat' })
    const mark = chatButton.querySelector('[data-status-mark="running"]')
    expect(mark).toBeTruthy()
    expect(mark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(mark).not.toHaveClass('text-primary')
    expect(mark?.querySelector('svg[data-running-spinner]')).toHaveClass(
      'animate-spin',
      'motion-reduce:animate-none'
    )
  })

  it('lists a bot task session immediately so the owner can open it', async () => {
    indexWithChats()
    store.sessionIndex.push({
      id: 's-task-open',
      title: 'Collaboration task',
      botSlug: 'dev',
      botSessionKind: 'task',
      refId: 'thread:t-2',
      lastActivityAt: NOW + 1
    })
    workspace.activeProjectId = 'bot:dev'
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    const row = await screen.findByRole('button', { name: 'Collaboration task' })
    fireEvent.click(row)
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('s-task-open')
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

    expect(await screen.findByRole('menuitem', { name: 'Restart main chat' })).toBeTruthy()
    expect(await screen.findByRole('menuitem', { name: 'New chat' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Open folder' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Delete bot…' })).toBeTruthy()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy path' }))
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith('C:/data/bots/dev'))

    fireEvent.contextMenu(rowBtn)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Bot settings' }))
    expect(workspace.activeProjectId).toBe('bot:dev')
    const layout = useShellLayoutStore.getState()
    expect(layout.lastColumnTabByProject['bot:dev']).toBe('settings')
    expect(layout.botSettingsPageByProject['bot:dev']).toBe('general')
    expect(layout.sidePanelVisibleByProject['bot:dev']).toBe(true)
    expect(useSettingsModalStore.getState().view).toBeNull()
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
  it('merges bot groups into Bots with creation, menu, badges and a member avatar stack', async () => {
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Review crew',
      description: '',
      projectIds: [],
      createdAt: 1,
      updatedAt: 2,
      members: [
        { groupId: 'g1', botSlug: 'dev', joinedAt: 1 },
        { groupId: 'g1', botSlug: 'writer', joinedAt: 2 }
      ]
    }
    const home = {
      group,
      messages: [
        {
          id: 'm1',
          groupId: 'g1',
          senderKind: 'bot' as const,
          senderSlug: 'dev',
          body: 'ready',
          mentions: [],
          createdAt: 100
        }
      ],
      items: [
        {
          id: 'i1',
          botSlug: 'dev',
          title: 'Needs you',
          doneMeans: '',
          description: '',
          status: 'needs_you' as const,
          links: [],
          createdAt: 1,
          updatedAt: 2,
          groupId: 'g1'
        }
      ]
    }
    api.listBots.mockResolvedValue({ ok: true, data: [DEV, WRITER] })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: home },
      readAtByGroup: {},
      refreshGroups: vi.fn(async () => [group]),
      enterGroupWorkspace: vi.fn()
    })
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    expect(await screen.findByRole('heading', { name: 'Bots' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Bot Groups' })).not.toBeInTheDocument()
    const createMenu = screen.getByRole('button', { name: 'New bot or group' })
    expect(createMenu).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New bot' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New bot group' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Bot 选项与筛选' })).toBeInTheDocument()
    expect(screen.getByTestId('group-item-g1')).toBeInTheDocument()
    expect(screen.getByTestId('group-unread-g1')).toHaveTextContent('1')
    expect(screen.getByTestId('group-needs-you-g1')).toHaveTextContent('1')
    const stack = screen.getByTestId('group-avatar-stack-g1')
    expect(stack).toHaveAttribute('data-avatar-layout', 'diagonal')
    expect(stack.querySelectorAll('[data-testid="bot-avatar"]')).toHaveLength(2)

    fireEvent.click(screen.getByText('Review crew'))
    expect(useBotGroupsStore.getState().enterGroupWorkspace).toHaveBeenCalledWith(group)

    fireEvent.contextMenu(screen.getByTestId('group-item-g1'))
    expect(await screen.findByRole('menuitem', { name: 'Group settings' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Delete group' })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'Delete group' })).toBeNull())

    fireEvent.keyDown(screen.getByRole('button', { name: 'New bot or group' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New bot group' }))
    expect(await screen.findByRole('heading', { name: 'New bot group' })).toBeInTheDocument()
  })

  it('keeps New bot opening the blank creation form unchanged', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    fireEvent.keyDown(await screen.findByRole('button', { name: 'New bot or group' }), {
      key: 'Enter'
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New bot' }))

    expect(await screen.findByRole('heading', { name: 'New bot' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Blank bot' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('bot-template-picker')).toBeNull()
    expect(screen.getByLabelText('Who is it, and what does it do? (optional)')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'New bot group' })).toBeNull()
  })

  it('opens the categorized template picker from the Create from template menu item', async () => {
    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    fireEvent.keyDown(await screen.findByRole('button', { name: 'New bot or group' }), {
      key: 'Enter'
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Create from template' }))

    expect(await screen.findByRole('heading', { name: 'New bot' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'From template' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(await screen.findByRole('region', { name: 'Engineering' })).toHaveTextContent(
      'Architect'
    )
    expect(screen.getByRole('region', { name: 'General' })).toHaveTextContent('Tech Writer')
  })

  it('supports manual/recent/name sort modes, drag-and-drop manual ordering persistence, and hiding paused bots', async () => {
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Review crew',
      description: '',
      projectIds: [],
      createdAt: 1,
      updatedAt: 200,
      members: [{ groupId: 'g1', botSlug: 'dev', joinedAt: 1 }]
    }
    const home = {
      group,
      messages: [
        {
          id: 'm-owner',
          groupId: 'g1',
          senderKind: 'owner' as const,
          body: 'review this',
          mentions: [],
          createdAt: 180
        }
      ],
      items: [],
      failedDeliveries: []
    }
    api.listBots.mockResolvedValue({ ok: true, data: [DEV, WRITER] })
    store.sessionIndex = [
      { id: 's-home', title: 'Dev notes', botSlug: 'dev', botHome: true, lastActivityAt: 100 },
      { id: 's-writer', title: 'Writer notes', botSlug: 'writer', lastActivityAt: 50 }
    ]
    store.messages = {
      's-home': [
        { role: 'user', timestamp: 120 },
        { role: 'agent', timestamp: 130 }
      ]
    }
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: home },
      readAtByGroup: {},
      refreshGroups: vi.fn(async () => [group])
    })
    const { container, unmount } = render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: 'Open Dev' })
    const rowIds = (root: HTMLElement = container) =>
      Array.from(
        root.querySelectorAll('[data-testid^="bot-item-"], [data-testid^="group-item-"]')
      ).map((node) => node.getAttribute('data-testid'))

    // Default mode: recent activity (group 200 > dev 100 > writer 50)
    expect(rowIds()).toEqual(['group-item-g1', 'bot-item-dev', 'bot-item-writer'])
    // Icon is SlidersHorizontal, not ArrowDown
    const menuTrigger = screen.getByTestId('bots-sort-menu')
    expect(menuTrigger.querySelector('[data-termul-icon="Sliders"]')).toBeInTheDocument()
    expect(menuTrigger.querySelector('[data-termul-icon="ArrowDown"]')).toBeNull()
    // A no-op reorder must leave recent sorting and storage untouched.
    const recent = ['group:g1', 'bot:dev', 'bot:writer']
    reorder(recent, [...recent])
    expect(localStorage.getItem('trellis:bots-sort-mode')).toBeNull()
    expect(localStorage.getItem('trellis:bots-manual-order')).toBeNull()
    expect(screen.getByTestId('bot-entry-wrapper-bot:dev')).not.toHaveAttribute('draggable', 'true')

    // Open menu: two blocks (Bot 选项 with 3 menuitemradio + 筛选条件 with hide-paused switch)
    fireEvent.keyDown(menuTrigger, { key: 'Enter' })
    expect(await screen.findByText('Bot 选项')).toBeInTheDocument()
    expect(screen.getByText('筛选条件')).toBeInTheDocument()
    const radios = screen.getAllByRole('menuitemradio')
    expect(radios.map((node) => node.textContent)).toEqual(['手动', '最近活动', '按名称排序'])
    expect(screen.getByTestId('bots-sort-recent')).toHaveAttribute('aria-checked', 'true')
    // Floating single-select uses neutral wash, no checkmark icon
    expect(screen.getByTestId('bots-sort-recent').querySelector('svg')).toBeNull()

    // Switch to Name sort
    fireEvent.click(screen.getByTestId('bots-sort-name'))
    await waitFor(() =>
      expect(rowIds()).toEqual(['bot-item-dev', 'group-item-g1', 'bot-item-writer'])
    )
    expect(localStorage.getItem('trellis:bots-sort-mode')).toBe('name')

    // Move the group below Writer directly from name sort, then continue in manual mode.
    const firstMove = ['bot:dev', 'bot:writer', 'group:g1']
    reorder(['bot:dev', 'group:g1', 'bot:writer'], firstMove)
    expect(localStorage.getItem('trellis:bots-sort-mode')).toBe('manual')
    expect(JSON.parse(localStorage.getItem('trellis:bots-manual-order') ?? '[]')).toEqual(firstMove)
    reorder(firstMove, ['bot:writer', 'bot:dev', 'group:g1'])

    await waitFor(() =>
      expect(rowIds()).toEqual(['bot-item-writer', 'bot-item-dev', 'group-item-g1'])
    )
    expect(JSON.parse(localStorage.getItem('trellis:bots-manual-order') ?? '[]')).toEqual([
      'bot:writer',
      'bot:dev',
      'group:g1'
    ])

    // Toggle "隐藏已暂停的 Bot" -> hides Writer (enabled: false) and shows active dot
    fireEvent.keyDown(menuTrigger, { key: 'Enter' })
    const hideSwitch = await screen.findByTestId('bots-filter-hide-paused')
    fireEvent.click(hideSwitch)
    await waitFor(() => expect(rowIds()).toEqual(['bot-item-dev', 'group-item-g1']))
    expect(localStorage.getItem('trellis:bots-hide-paused')).toBe('true')
    expect(screen.getByTestId('bots-filter-active-dot')).toBeInTheDocument()

    // Remount preserves manual sort, manual order, and hide-paused filter
    unmount()
    const remount = render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: 'Open Dev' })
    expect(rowIds(remount.container)).toEqual(['bot-item-dev', 'group-item-g1'])
    expect(screen.getByTestId('bots-filter-active-dot')).toBeInTheDocument()
  })

  it('shows a helpful notice with quick show action when every bot is paused and hidden', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [WRITER] })
    localStorage.setItem('trellis:bots-hide-paused', 'true')

    render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )

    const notice = await screen.findByTestId('bots-hidden-paused-notice')
    expect(notice).toHaveTextContent('已隐藏 1 个已暂停的 Bot')
    expect(screen.queryByRole('button', { name: 'Open Writer' })).toBeNull()

    fireEvent.click(screen.getByTestId('bots-show-paused-button'))
    expect(await screen.findByRole('button', { name: 'Open Writer' })).toBeInTheDocument()
    expect(localStorage.getItem('trellis:bots-hide-paused')).toBe('false')
  })

  it.each([
    'manual',
    'recent'
  ])('preserves hidden and search-filtered slots when dragging from %s sort', async (mode) => {
    const botA = { ...DEV, slug: 'a', name: 'Alpha Team', enabled: true }
    const botB = { ...DEV, slug: 'b', name: 'Beta Team', enabled: false }
    const botC = { ...DEV, slug: 'c', name: 'Gamma Team', enabled: true }
    const botD = { ...DEV, slug: 'd', name: 'Delta Ops', enabled: true }
    api.listBots.mockResolvedValue({ ok: true, data: [botA, botB, botC, botD] })
    localStorage.setItem('trellis:bots-sort-mode', mode)
    localStorage.setItem(
      'trellis:bots-manual-order',
      JSON.stringify(
        mode === 'manual'
          ? ['bot:a', 'bot:b', 'bot:c', 'bot:d']
          : ['bot:d', 'bot:c', 'bot:b', 'bot:a']
      )
    )

    const { container } = render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: 'Open Alpha Team' })
    const rowIds = () =>
      Array.from(container.querySelectorAll('[data-testid^="bot-item-"]')).map((node) =>
        node.getAttribute('data-testid')
      )

    expect(rowIds()).toEqual(['bot-item-a', 'bot-item-b', 'bot-item-c', 'bot-item-d'])

    // Hide paused bot B, then search "Team" to filter out D -> visible [A, C] at slots [0, 2]
    fireEvent.keyDown(screen.getByTestId('bots-sort-menu'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('bots-filter-hide-paused'))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('bots-filter-hide-paused')).toBeNull())
    await waitFor(() => expect(rowIds()).toEqual(['bot-item-a', 'bot-item-c', 'bot-item-d']))

    fireEvent.click(screen.getByRole('button', { name: 'Search bots' }))
    fireEvent.change(screen.getByLabelText('Filter the bots'), { target: { value: 'Team' } })
    expect(rowIds()).toEqual(['bot-item-a', 'bot-item-c'])

    // Drag C before A -> full order must refill slots [0, 2] => [C, B, A, D]
    reorder(['bot:a', 'bot:c'], ['bot:c', 'bot:a'])

    expect(localStorage.getItem('trellis:bots-sort-mode')).toBe('manual')
    await waitFor(() => expect(rowIds()).toEqual(['bot-item-c', 'bot-item-a']))
    expect(JSON.parse(localStorage.getItem('trellis:bots-manual-order') ?? '[]')).toEqual([
      'bot:c',
      'bot:b',
      'bot:a',
      'bot:d'
    ])

    // Clear search and unhide paused -> B and D remain in their original slots
    fireEvent.click(screen.getByRole('button', { name: 'Search bots' }))
    fireEvent.keyDown(screen.getByTestId('bots-sort-menu'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('bots-filter-hide-paused'))
    await waitFor(() =>
      expect(rowIds()).toEqual(['bot-item-c', 'bot-item-b', 'bot-item-a', 'bot-item-d'])
    )
  })

  it('snapshots the full effective order when first switching to manual mode under active filters', async () => {
    const botA = { ...DEV, slug: 'a', name: 'Alpha Team', enabled: true }
    const botB = { ...DEV, slug: 'b', name: 'Beta Team', enabled: false }
    const botC = { ...DEV, slug: 'c', name: 'Gamma Team', enabled: true }
    const botD = { ...DEV, slug: 'd', name: 'Delta Ops', enabled: true }
    api.listBots.mockResolvedValue({ ok: true, data: [botD, botC, botB, botA] })
    // Timestamps establish effective `recent` order: A (400) > B (300) > C (200) > D (100)
    store.sessionIndex = [
      { id: 's-a', title: 'A', botSlug: 'a', lastActivityAt: 400 },
      { id: 's-b', title: 'B', botSlug: 'b', lastActivityAt: 300 },
      { id: 's-c', title: 'C', botSlug: 'c', lastActivityAt: 200 },
      { id: 's-d', title: 'D', botSlug: 'd', lastActivityAt: 100 }
    ]

    const { container } = render(
      <TooltipProvider>
        <BotsSection />
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: 'Open Alpha Team' })
    const rowIds = () =>
      Array.from(container.querySelectorAll('[data-testid^="bot-item-"]')).map((node) =>
        node.getAttribute('data-testid')
      )

    expect(rowIds()).toEqual(['bot-item-a', 'bot-item-b', 'bot-item-c', 'bot-item-d'])

    // Hide paused B and filter out D while still in default `recent` mode
    fireEvent.keyDown(screen.getByTestId('bots-sort-menu'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('bots-filter-hide-paused'))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('bots-filter-hide-paused')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Search bots' }))
    fireEvent.change(screen.getByLabelText('Filter the bots'), { target: { value: 'Team' } })
    expect(rowIds()).toEqual(['bot-item-a', 'bot-item-c'])

    // First switch to manual mode must snapshot the full effective order [A, B, C, D]
    fireEvent.keyDown(screen.getByTestId('bots-sort-menu'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('bots-sort-manual'))
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('trellis:bots-manual-order') ?? '[]')).toEqual([
        'bot:a',
        'bot:b',
        'bot:c',
        'bot:d'
      ])
    )

    // Drag C before A -> preserves B and D in slots 1 and 3
    reorder(['bot:a', 'bot:c'], ['bot:c', 'bot:a'])

    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('trellis:bots-manual-order') ?? '[]')).toEqual([
        'bot:c',
        'bot:b',
        'bot:a',
        'bot:d'
      ])
    )

    fireEvent.click(screen.getByRole('button', { name: 'Search bots' }))
    fireEvent.keyDown(screen.getByTestId('bots-sort-menu'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('bots-filter-hide-paused'))
    await waitFor(() =>
      expect(rowIds()).toEqual(['bot-item-c', 'bot-item-b', 'bot-item-a', 'bot-item-d'])
    )
  })
})
