import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  grantFsScope: vi.fn(),
  logFrontendError: vi.fn(),
  clearBotHome: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  filesystemApi: { grantFsScope: h.grantFsScope }
}))
vi.mock('@/lib/bots-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bots-api')>()
  return { ...actual, clearBotHome: h.clearBotHome }
})
vi.mock('@/lib/log-api', () => ({
  logFrontendError: h.logFrontendError
}))
vi.mock('@/lib/no-project-chat', () => ({
  leaveQuickChatView: vi.fn()
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

import { toast } from 'sonner'
import { chatsOfBot } from '@/lib/bot-chats'
import { _resetBotHomeTxnForTests } from '@/lib/bot-home-txn'
import { _resetBotReturnProjectForTests } from '@/lib/bot-workspace-exit'
import type { BotView } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import {
  _resetGrantedBotFoldersForTests,
  _resetStartupBotPrewarmForTests,
  activeBotSlugNow,
  mostRecentEnabledBot,
  startStartupBotPrewarm,
  useBotWorkspaceStore
} from './bot-workspace-store'

const BOT_A: BotView = {
  slug: 'arch',
  name: '架构Bot',
  avatar: 'thumbs:orca:d8e6f8',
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
  soulBytes: 12,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}

const BOT_B: BotView = {
  ...BOT_A,
  slug: 'ui',
  name: 'UI大王',
  folderPath: 'C:/data/bots/ui'
}

const PROJECT: Project = {
  id: 'proj-1',
  name: 'Project One',
  color: 'blue',
  path: 'C:/projects/one',
  isActive: true
}

const originalAcp = useAcpStore.getState()
let startChatMock: ReturnType<typeof vi.fn>
let applyPendingMock: ReturnType<typeof vi.fn>
let prewarmMock: ReturnType<typeof vi.fn>

function resetWorkspace(): void {
  useWorkspaceStore.setState({
    activeProjectId: 'proj-1',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetGrantedBotFoldersForTests()
  _resetStartupBotPrewarmForTests()
  _resetBotReturnProjectForTests()
  _resetBotHomeTxnForTests()
  h.clearBotHome.mockResolvedValue({ ok: true, data: [] })
  h.grantFsScope.mockResolvedValue({ success: true, data: { granted: [], failed: [] } })
  useProjectStore.setState({
    projects: [PROJECT],
    activeProjectId: 'proj-1'
  })
  resetWorkspace()
  useBotWorkspaceStore.setState({
    bots: [BOT_A, BOT_B],
    loaded: true,
    busySlug: null,
    busyKind: null,
    draftHomeByBot: {}
  })
  startChatMock = vi.fn().mockResolvedValue('sess-new')
  applyPendingMock = vi.fn(async () => undefined)
  prewarmMock = vi.fn(async () => undefined)
  useAcpStore.setState({
    agentConfigs: [
      {
        id: 'agent-1',
        name: 'Claude Code',
        templateId: 'claude-acp',
        command: 'npx',
        args: [],
        env: {}
      }
    ],
    sessionIndex: [],
    sessions: {},
    configToLiveAgent: {},
    agentStatus: {},
    startChat: startChatMock,
    applyPendingLauncherOptions: applyPendingMock,
    openHistorySession: vi.fn(async () => undefined),
    prewarmAgent: prewarmMock
  })
})

afterEach(() => {
  vi.useRealTimers()
  useBotWorkspaceStore.setState({
    bots: [],
    loaded: false,
    busySlug: null,
    busyKind: null,
    draftHomeByBot: {}
  })
  useAcpStore.setState({
    startChat: originalAcp.startChat,
    applyPendingLauncherOptions: originalAcp.applyPendingLauncherOptions,
    openHistorySession: originalAcp.openHistorySession,
    deleteHistorySession: originalAcp.deleteHistorySession,
    setMode: originalAcp.setMode,
    prewarmAgent: originalAcp.prewarmAgent
  })
  _resetBotReturnProjectForTests()
})

describe('bot-workspace-store', () => {
  it('mostRecentEnabledBot ranks enabled bots by newest session lastActivityAt', () => {
    const disabledRecent = {
      ...BOT_B,
      slug: 'disabled-recent',
      folderPath: 'C:/data/bots/disabled',
      enabled: false
    }
    const picked = mostRecentEnabledBot(
      [BOT_A, BOT_B, disabledRecent],
      [
        { botSlug: 'arch', lastActivityAt: 40 },
        { botSlug: 'ui', lastActivityAt: 90 },
        { botSlug: 'disabled-recent', lastActivityAt: 999 }
      ]
    )
    expect(picked?.slug).toBe('ui')
  })

  it('startup prewarm silently warms the most recently active enabled bot', async () => {
    const disabledRecent = {
      ...BOT_B,
      slug: 'disabled-recent',
      folderPath: 'C:/data/bots/disabled',
      enabled: false
    }
    useBotWorkspaceStore.setState({
      bots: [BOT_A, BOT_B, disabledRecent],
      loaded: true
    })
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-arch',
          title: 'arch',
          projectId: '',
          cwd: '',
          lastActivityAt: 40,
          botSlug: 'arch'
        } as never,
        {
          id: 's-ui',
          title: 'ui',
          projectId: '',
          cwd: '',
          lastActivityAt: 90,
          botSlug: 'ui'
        } as never,
        {
          id: 's-disabled',
          title: 'disabled',
          projectId: '',
          cwd: '',
          lastActivityAt: 999,
          botSlug: 'disabled-recent'
        } as never
      ],
      prewarmAgent: prewarmMock
    })

    const stop = startStartupBotPrewarm()
    await vi.waitFor(() => expect(prewarmMock).toHaveBeenCalledTimes(1))
    expect(prewarmMock).toHaveBeenCalledWith('agent-1', BOT_B.folderPath, undefined)
    expect(toast.error).not.toHaveBeenCalled()
    stop()
  })

  it('startup prewarm logs failures as warnings without toasting', async () => {
    prewarmMock.mockRejectedValueOnce(new Error('warm failed'))
    useBotWorkspaceStore.setState({ bots: [BOT_A], loaded: true })
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-arch',
          title: 'arch',
          projectId: '',
          cwd: '',
          lastActivityAt: 5,
          botSlug: 'arch'
        } as never
      ],
      prewarmAgent: prewarmMock
    })

    const stop = startStartupBotPrewarm()
    await vi.waitFor(() =>
      expect(h.logFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          source: 'BotWorkspaceStore.startupPrewarm',
          message: expect.stringContaining('warm failed')
        })
      )
    )
    expect(toast.error).not.toHaveBeenCalled()
    stop()
  })

  it('derives the active bot from the workspace tree and isolates each bot tree', () => {
    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_A)
    expect(activeBotSlugNow()).toBe('arch')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect('proj-1' in useWorkspaceStore.getState().parkedTrees).toBe(true)

    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_B)
    expect(activeBotSlugNow()).toBe('ui')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:ui')
    expect('bot:arch' in useWorkspaceStore.getState().parkedTrees).toBe(true)

    useBotWorkspaceStore.getState().removeBotWorkspace('ui')
    expect(activeBotSlugNow()).toBeNull()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj-1')
    expect('bot:ui' in useWorkspaceStore.getState().parkedTrees).toBe(false)
  })

  it('removeBotWorkspace drops the parked tree, unbinds orphan bot chats and releases an idle warm process', async () => {
    const killAgent = vi.fn(async (agentId: string) => {
      useAcpStore.setState((state) => ({
        configToLiveAgent: Object.fromEntries(
          Object.entries(state.configToLiveAgent ?? {}).filter(([, id]) => id !== agentId)
        )
      }))
    })
    useWorkspaceStore.setState({
      parkedTrees: {
        'bot:arch': {
          root: { type: 'leaf', id: 'pane-bot', tabs: [], activeTabId: null },
          activePaneId: 'pane-bot',
          fullscreenPaneId: null,
          agentLauncherPaneId: null
        }
      }
    } as never)
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-bot',
          title: 'Bot chat',
          projectId: '',
          cwd: '',
          botSlug: 'arch',
          botHome: true,
          botSessionKind: 'automation',
          refId: 'run-1',
          archivedAt: 7
        } as never,
        { id: 's-other', title: 'Other', projectId: '', cwd: '', botSlug: 'ui' } as never
      ],
      sessions: {
        's-bot': {
          id: 's-bot',
          agentId: 'live-chat',
          botSlug: 'arch',
          botHome: true,
          botSessionKind: 'automation',
          refId: 'run-1',
          archivedAt: 7
        } as never
      },
      agentConfigs: [
        {
          id: 'agent-1',
          name: 'Claude Code',
          templateId: 'claude-acp',
          command: 'npx',
          args: [],
          env: {}
        }
      ],
      agentOptionsCache: {
        'agent-1': { models: null, modes: null, configOptions: [], updatedAt: 1 }
      },
      configToLiveAgent: {
        'agent-1\u0000C:/data/bots/arch': 'live-warm',
        'agent-1\u0000/repo': 'live-2'
      },
      killAgent
    } as never)

    useBotWorkspaceStore.getState().removeBotWorkspace('arch')
    await vi.waitFor(() => expect(killAgent).toHaveBeenCalledWith('live-warm'))

    const acp = useAcpStore.getState()
    expect(killAgent).not.toHaveBeenCalledWith('live-chat')
    expect(killAgent).not.toHaveBeenCalledWith('live-2')
    expect(acp.agentConfigs.map((config) => config.id)).toEqual(['agent-1'])
    expect(acp.agentOptionsCache['agent-1']).toEqual({
      models: null,
      modes: null,
      configOptions: [],
      updatedAt: 1
    })
    expect(Object.keys(acp.configToLiveAgent)).toEqual(['agent-1\u0000/repo'])
    expect('bot:arch' in useWorkspaceStore.getState().parkedTrees).toBe(false)
    const unbound = acp.sessionIndex.find((entry) => entry.id === 's-bot')
    expect(unbound?.botSlug).toBeUndefined()
    expect(unbound?.botHome).toBeUndefined()
    expect(unbound?.botSessionKind).toBeUndefined()
    expect(unbound?.refId).toBeUndefined()
    expect(unbound?.archivedAt).toBeUndefined()
    expect(acp.sessions['s-bot']?.botSlug).toBeUndefined()
    expect(acp.sessions['s-bot']?.botHome).toBeUndefined()
    expect(acp.sessions['s-bot']?.botSessionKind).toBeUndefined()
    expect(acp.sessions['s-bot']?.refId).toBeUndefined()
    expect(acp.sessions['s-bot']?.archivedAt).toBeUndefined()
    expect(acp.sessionIndex.find((entry) => entry.id === 's-other')?.botSlug).toBe('ui')
  })

  it('grants Tauri fs scope for bot.folderPath when entering a bot workspace and stays non-blocking on failure', async () => {
    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_A)
    expect(h.grantFsScope).toHaveBeenCalledWith([BOT_A.folderPath])

    await Promise.resolve()
    h.grantFsScope.mockResolvedValueOnce({ success: false, error: 'scope denied' })
    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_B)
    expect(h.grantFsScope).toHaveBeenCalledWith([BOT_B.folderPath])
    expect(activeBotSlugNow()).toBe('ui')
    await Promise.resolve()
    expect(h.logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'BotWorkspaceStore.grantFsScope'
      })
    )
  })

  it('openMainChat opens the existing home chat without starting another one', async () => {
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-home',
          title: 'Home',
          botSlug: 'arch',
          botHome: true,
          lastActivityAt: 10
        } as never
      ]
    })
    const id = await useBotWorkspaceStore.getState().openMainChat(BOT_A)
    expect(id).toBe('s-home')
    expect(startChatMock).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(activeBotSlugNow()).toBe('arch')
  })

  it('openMainChat opens the instant draft when the bot has no home chat yet', async () => {
    useWorkspaceStore.setState({
      activeProjectId: 'bot:arch',
      parkedTrees: {},
      root: {
        type: 'leaf',
        id: 'pane-1',
        tabs: [{ id: 'term-1', type: 'terminal' }],
        activeTabId: 'term-1'
      },
      activePaneId: 'pane-1',
      agentLauncherPaneId: null
    } as never)

    const id = await useBotWorkspaceStore.getState().openMainChat(BOT_A)

    expect(id).toBeNull()
    expect(startChatMock).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(useWorkspaceStore.getState().agentLauncherPaneId).toBe('pane-1')
  })

  it('restartMainChat demotes the old main chat into history and opens a 0ms home draft without starting a chat yet', async () => {
    useWorkspaceStore.setState({
      activeProjectId: 'bot:arch',
      parkedTrees: {},
      root: {
        type: 'leaf',
        id: 'pane-1',
        tabs: [
          { id: 'chat-s-old-home', type: 'agent-chat', sessionId: 's-old-home' },
          { id: 'term-1', type: 'terminal' }
        ],
        activeTabId: 'chat-s-old-home'
      },
      activePaneId: 'pane-1',
      agentLauncherPaneId: null
    } as never)
    const deleteHistorySession = vi.fn(async (id: string) => {
      useAcpStore.setState((state) => ({
        sessionIndex: state.sessionIndex.filter((entry) => entry.id !== id)
      }))
    })
    useAcpStore.setState({
      deleteHistorySession,
      sessionIndex: [
        {
          id: 's-old-home',
          title: 'Old home',
          botSlug: 'arch',
          botHome: true,
          lastActivityAt: 50,
          createdAt: 10
        } as never,
        {
          id: 's-side',
          title: 'Side chat',
          botSlug: 'arch',
          lastActivityAt: 20,
          createdAt: 5
        } as never
      ],
      sessions: {
        's-old-home': {
          id: 's-old-home',
          agentId: 'agent-1',
          cwd: BOT_A.folderPath,
          projectId: '',
          botSlug: 'arch',
          botHome: true,
          status: 'active'
        } as never
      }
    })

    const id = useBotWorkspaceStore.getState().restartMainChat(BOT_A)

    expect(id).toBeNull()
    expect(startChatMock).not.toHaveBeenCalled()
    expect(useBotWorkspaceStore.getState().busySlug).toBeNull()
    expect(useBotWorkspaceStore.getState().draftHomeByBot.arch).toBe(true)
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    // The old conversation stays in history; its host home pin is cleared by
    // the one host transaction (the stale host index is hidden by the pending
    // reset until confirmation, then the local projection follows the host).
    expect(deleteHistorySession).not.toHaveBeenCalled()
    expect(h.clearBotHome).toHaveBeenCalledWith('arch', expect.any(String))
    await vi.waitFor(() =>
      expect(useAcpStore.getState().sessions['s-old-home']?.botHome).toBeUndefined()
    )
    const { home, chats } = chatsOfBot(useAcpStore.getState().sessionIndex, 'arch')
    expect(home).toBeNull()
    expect(chats.map((entry) => entry.id)).toEqual(['s-old-home', 's-side'])
    const tabs = useWorkspaceStore.getState().root
    expect(tabs.type === 'leaf' ? tabs.tabs.map((tab) => tab.id) : []).toEqual(['term-1'])
  })

  it('restartMainChat switches the active canvas to the bot home draft and removes the old main chat tab from any tree', async () => {
    // Another bot workspace is on screen; the target bot's old main chat sits
    // in its parked tree and is still marked home in both index and live map.
    useWorkspaceStore.setState({
      activeProjectId: 'bot:ui',
      root: { type: 'leaf', id: 'pane-ui', tabs: [], activeTabId: null },
      activePaneId: 'pane-ui',
      parkedTrees: {
        'bot:arch': {
          root: {
            type: 'leaf',
            id: 'pane-arch',
            tabs: [
              { id: 'chat-s-old-home', type: 'agent-chat', sessionId: 's-old-home' },
              { id: 'chat-s-side', type: 'agent-chat', sessionId: 's-side' }
            ],
            activeTabId: 'chat-s-old-home'
          },
          activePaneId: 'pane-arch',
          fullscreenPaneId: null,
          agentLauncherPaneId: null
        }
      },
      agentLauncherPaneId: null
    } as never)
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-old-home',
          title: 'Old home',
          botSlug: 'arch',
          botHome: true,
          lastActivityAt: 50,
          createdAt: 10
        } as never,
        {
          id: 's-side',
          title: 'Side chat',
          botSlug: 'arch',
          lastActivityAt: 20,
          createdAt: 5
        } as never
      ],
      sessions: {
        's-old-home': {
          id: 's-old-home',
          agentId: 'agent-1',
          cwd: BOT_A.folderPath,
          projectId: '',
          botSlug: 'arch',
          botHome: true,
          status: 'active'
        } as never
      },
      activeSessionId: 's-old-home'
    })

    useBotWorkspaceStore.getState().restartMainChat(BOT_A)

    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(activeBotSlugNow()).toBe('arch')
    const tree = useWorkspaceStore.getState().root
    expect(tree.type === 'leaf' ? tree.tabs.map((tab) => tab.id) : []).toEqual(['chat-s-side'])
    expect(useBotWorkspaceStore.getState().draftHomeByBot.arch).toBe(true)
    await vi.waitFor(() =>
      expect(useAcpStore.getState().sessions['s-old-home']?.botHome).toBeUndefined()
    )
    const { home, chats } = chatsOfBot(useAcpStore.getState().sessionIndex, 'arch')
    expect(home).toBeNull()
    expect(chats.map((entry) => entry.id)).toContain('s-old-home')
  })

  it('openBotChat opens deferred history immediately and prewarms the agent silently afterwards', async () => {
    let resolveOpen!: () => void
    const openHistorySession = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve
        })
    )
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-hist',
          title: 'History',
          botSlug: 'arch',
          agentConfigId: 'agent-1',
          cwd: BOT_A.folderPath,
          projectId: '',
          lastActivityAt: 1
        } as never
      ],
      sessions: {},
      configToLiveAgent: {},
      agentStatus: {},
      openHistorySession,
      prewarmAgent: prewarmMock
    })

    useBotWorkspaceStore.getState().openBotChat(BOT_A, 's-hist')

    expect(openHistorySession).toHaveBeenCalledWith('s-hist', { deferAgent: true })
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect(prewarmMock).not.toHaveBeenCalled()

    resolveOpen()
    await vi.waitFor(() =>
      expect(prewarmMock).toHaveBeenCalledWith('agent-1', BOT_A.folderPath, undefined)
    )
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('silently logs a failed history prewake without toasting', async () => {
    prewarmMock.mockRejectedValueOnce(new Error('spawn failed'))
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-hist-fail',
          title: 'History',
          botSlug: 'arch',
          agentConfigId: 'agent-1',
          cwd: BOT_A.folderPath,
          projectId: '',
          lastActivityAt: 1
        } as never
      ],
      sessions: {},
      configToLiveAgent: {},
      agentStatus: {},
      openHistorySession: vi.fn(async () => undefined),
      prewarmAgent: prewarmMock
    })

    useBotWorkspaceStore.getState().openBotChat(BOT_A, 's-hist-fail')

    await vi.waitFor(() =>
      expect(h.logFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          source: 'BotWorkspaceStore.prewakeHistory',
          message: expect.stringContaining('spawn failed')
        })
      )
    )
    expect(toast.error).not.toHaveBeenCalled()
  })
})
