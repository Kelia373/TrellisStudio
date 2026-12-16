import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  grantFsScope: vi.fn(),
  logFrontendError: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  filesystemApi: { grantFsScope: h.grantFsScope }
}))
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
import { _resetBotReturnProjectForTests } from '@/lib/bot-workspace-exit'
import type { BotView } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import {
  _resetGrantedBotFoldersForTests,
  activeBotSlugNow,
  BOT_CHAT_START_TIMEOUT_MS,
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

const BOT_BOUND: BotView = {
  ...BOT_A,
  engineBinding: {
    kind: 'acp',
    agentId: 'agent-1',
    providerId: null,
    model: 'model-x',
    thoughtLevel: 'high'
  }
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
  _resetBotReturnProjectForTests()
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
    busyKind: null
  })
  startChatMock = vi.fn().mockResolvedValue('sess-new')
  applyPendingMock = vi.fn(async () => undefined)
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
    startChat: startChatMock,
    applyPendingLauncherOptions: applyPendingMock,
    openHistorySession: vi.fn(async () => undefined)
  })
})

afterEach(() => {
  vi.useRealTimers()
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
  useAcpStore.setState({
    startChat: originalAcp.startChat,
    applyPendingLauncherOptions: originalAcp.applyPendingLauncherOptions,
    openHistorySession: originalAcp.openHistorySession,
    setMode: originalAcp.setMode
  })
  _resetBotReturnProjectForTests()
})

describe('bot-workspace-store', () => {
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

  it('removeBotWorkspace drops the parked tree, unbinds orphan bot chats and prunes derived configs', () => {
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
          botSlug: 'arch',
          botHome: true,
          botSessionKind: 'automation',
          refId: 'run-1',
          archivedAt: 7
        } as never
      },
      agentConfigs: [
        {
          id: 'agent-1::bot:arch',
          name: 'Dev',
          templateId: 'claude-acp',
          command: 'npx',
          args: [],
          env: {}
        },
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
        'agent-1::bot:arch': { models: null, modes: null, configOptions: [], updatedAt: 1 }
      },
      configToLiveAgent: {
        ['agent-1::bot:arch\u0000C:/data/bots/arch']: 'live-1',
        ['agent-1\u0000/repo']: 'live-2'
      }
    } as never)

    useBotWorkspaceStore.getState().removeBotWorkspace('arch')

    const acp = useAcpStore.getState()
    expect(acp.agentConfigs.map((config) => config.id)).toEqual(['agent-1'])
    expect(acp.agentOptionsCache['agent-1::bot:arch']).toBeUndefined()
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

  it('startBotChat applies the bot permission policy to the created session', async () => {
    const setModeMock = vi.fn(async () => undefined)
    useAcpStore.setState({ setMode: setModeMock } as never)
    startChatMock.mockImplementation(async () => {
      useAcpStore.setState({
        sessions: {
          'sess-mode': {
            id: 'sess-mode',
            configOptions: [],
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'yolo', name: 'YOLO' }
              ]
            }
          }
        }
      } as never)
      return 'sess-mode'
    })

    const id = await useBotWorkspaceStore
      .getState()
      .startBotChat({ ...BOT_A, permissionBias: 'full-access' }, false)

    expect(id).toBe('sess-mode')
    expect(setModeMock).toHaveBeenCalledWith('sess-mode', 'yolo')
  })

  it('startBotChat applies the bot binding (model + thought level) and opens the chat in the bot tree', async () => {
    startChatMock.mockImplementation(async () => {
      useAcpStore.setState({
        sessions: {
          'sess-new': {
            id: 'sess-new',
            configOptions: [
              {
                id: 'thinking',
                name: 'Thinking',
                category: 'thought_level',
                type: 'select',
                currentValue: 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' }
                ]
              }
            ]
          } as never
        }
      })
      return 'sess-new'
    })

    const id = await useBotWorkspaceStore.getState().startBotChat(BOT_BOUND, false)
    expect(id).toBe('sess-new')
    expect(startChatMock).toHaveBeenCalledWith('agent-1', BOT_BOUND.folderPath, undefined, '', {
      botSlug: 'arch',
      botHome: false
    })
    expect(applyPendingMock).toHaveBeenCalledWith('sess-new', {
      modelId: 'model-x',
      configValues: { thinking: 'high' }
    })
    expect(activeBotSlugNow()).toBe('arch')
    expect(useBotWorkspaceStore.getState().busySlug).toBeNull()
  })

  it('shows busy immediately and releases it with a toast when starting the chat fails', async () => {
    let rejectStart!: (error: Error) => void
    startChatMock.mockReturnValue(
      new Promise((_, reject) => {
        rejectStart = reject
      })
    )
    const pending = useBotWorkspaceStore.getState().startBotChat(BOT_A, false)
    expect(useBotWorkspaceStore.getState().busySlug).toBe('arch')
    expect(useBotWorkspaceStore.getState().busyKind).toBe('new')

    rejectStart(new Error('spawn failed'))
    await expect(pending).resolves.toBeNull()
    expect(useBotWorkspaceStore.getState().busySlug).toBeNull()
    expect(toast.error).toHaveBeenCalledWith('Could not start the chat', {
      description: 'spawn failed'
    })
  })

  it('times out with a clear toast and releases busySlug when the agent never answers', async () => {
    vi.useFakeTimers()
    startChatMock.mockReturnValue(new Promise(() => {}))
    const pending = useBotWorkspaceStore.getState().startBotChat(BOT_A, true)
    expect(useBotWorkspaceStore.getState().busySlug).toBe('arch')
    expect(useBotWorkspaceStore.getState().busyKind).toBe('home')

    await vi.advanceTimersByTimeAsync(BOT_CHAT_START_TIMEOUT_MS)
    await expect(pending).resolves.toBeNull()
    expect(useBotWorkspaceStore.getState().busySlug).toBeNull()
    expect(toast.error).toHaveBeenCalledWith(
      'Starting the chat timed out',
      expect.objectContaining({
        description:
          'The agent did not answer in time. Check that it is installed and signed in, then try again.'
      })
    )
  })
})
