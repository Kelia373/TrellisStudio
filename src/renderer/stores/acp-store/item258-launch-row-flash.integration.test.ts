/**
 * Item #258: sending in a bot's main chat (launch placeholder -> real host
 * session) must never expose two bot chats while the host index snapshot lands
 * mid-launch. Real useAcpStore + real chatsOfBot; only the IPC boundary is
 * scripted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { toastError, toastWarning, logFrontendError } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  logFrontendError: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, warning: toastWarning, info: vi.fn(), success: vi.fn() }
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/tauri-runtime', async (actual) => ({
  ...(await actual<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => true
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError }))
vi.mock('@/lib/bots-api', async (actual) => ({
  ...(await actual<typeof import('@/lib/bots-api')>()),
  listBots: vi.fn(async () => ({ ok: true, data: [] }))
}))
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
      read: vi.fn(async () => ({ success: false })),
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: vi.fn(async () => ({ success: true })),
      flushPendingWrites: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true }))
    }
  }
})

const workspaceState = {
  root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
  addAgentChatTab: vi.fn(),
  removeTab: vi.fn(),
  remapAgentChatSession: vi.fn()
}
vi.mock('@/stores/workspace-store', () => ({
  getAllLeafPanes: (root: { type: string; children?: unknown[] }) =>
    root.type === 'leaf' ? [root] : [],
  getAllTreeRoots: () => [workspaceState.root],
  findPaneContainingTab: () => null,
  agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
  getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
  useWorkspaceStore: {
    getState: () => ({
      addAgentChatTab: workspaceState.addAgentChatTab,
      removeTab: workspaceState.removeTab,
      remapAgentChatSession: workspaceState.remapAgentChatSession,
      root: workspaceState.root,
      parkedTrees: {}
    })
  }
}))

import { invoke } from '@tauri-apps/api/core'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import { type BotChatEntry, chatsOfBot } from '@/lib/bot-chats'
import { effectiveBotChatEntries, useBotHomeTxnStore } from '@/lib/bot-home-txn'
import {
  _resetInFlightPreparedForTesting,
  _resetInFlightPromotionsForTesting,
  _resetSessionIndexLoadGenerationForTesting,
  prepareChatKey,
  useAcpStore
} from '@/stores/acp-store'
import { FRESH } from './testkit'

const BOT_SLUG = 'arch'
const BOT_CWD = 'C:/data/bots/arch'
const CONFIG_ID = 'cfg-bot'

function botChats(): { home: BotChatEntry | null; chats: BotChatEntry[] } {
  return chatsOfBot(effectiveBotChatEntries(useAcpStore.getState().sessionIndex), BOT_SLUG)
}

function hostRow(sessionId: string, overrides: Partial<BotChatEntry> = {}): BotChatEntry {
  const now = Date.now()
  return {
    id: sessionId,
    agentId: 'agent-1',
    agentConfigId: CONFIG_ID,
    title: 'Untitled Chat',
    cwd: BOT_CWD,
    projectId: '',
    createdAt: now,
    lastActivityAt: now,
    messageCount: 0,
    status: 'active',
    discovered: false,
    botSlug: BOT_SLUG,
    botHome: true,
    botSessionKind: 'chat',
    ...overrides
  } as BotChatEntry
}

function observeBotChats(): {
  snapshots: Array<{ total: number; ids: string[]; chatIds: string[] }>
  stop: () => void
} {
  const snapshots: Array<{ total: number; ids: string[]; chatIds: string[] }> = []
  const record = (): void => {
    const { home, chats } = botChats()
    snapshots.push({
      total: (home ? 1 : 0) + chats.length,
      ids: [home?.id, ...chats.map((chat) => chat.id)].filter((id): id is string => Boolean(id)),
      chatIds: chats.map((chat) => chat.id)
    })
  }
  record()
  const stop = useAcpStore.subscribe(record)
  return { snapshots, stop }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(invoke).mockReset()
  _resetAcpTransportForTests(null)
  _resetInFlightPreparedForTesting()
  _resetInFlightPromotionsForTesting()
  _resetSessionIndexLoadGenerationForTesting()
  useBotHomeTxnStore.getState().reset()
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [
      {
        id: CONFIG_ID,
        name: 'Gemini',
        command: 'gemini',
        args: [],
        env: {}
      }
    ]
  })
})

describe('Item #258 bot main chat launch row stability', () => {
  it('keeps exactly one main-chat row when the host index snapshot lands mid session/new', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') {
        const sessionId = 'sess-main-1'
        // Host registers the session and publishes chat_history before the
        // session/new reply returns to the renderer.
        await useAcpStore.getState().applySessionIndexSnapshot([hostRow(sessionId) as never])
        expect(args).toMatchObject({ botSlug: BOT_SLUG, botHome: true })
        return { sessionId, agentId: 'agent-1' }
      }
      if (command === 'acp_send_prompt') return 'end_turn'
      return undefined
    })

    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: CONFIG_ID,
      cwd: BOT_CWD,
      projectId: '',
      initialUserBlocks: [{ type: 'text', text: 'hello main chat' }],
      botSlug: BOT_SLUG,
      botHome: true
    })
    const observer = observeBotChats()
    try {
      await useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: CONFIG_ID,
        cwd: BOT_CWD,
        projectId: '',
        initialBlocks: [{ type: 'text', text: 'hello main chat' }],
        botSlug: BOT_SLUG,
        botHome: true
      })
    } finally {
      observer.stop()
    }

    const duplicates = observer.snapshots.filter((snap) => snap.total > 1)
    expect(duplicates, JSON.stringify(duplicates)).toEqual([])
    const final = botChats()
    expect(final.home?.id).toBe('sess-main-1')
    expect(final.chats).toEqual([])
  })

  it('keeps exactly one main-chat row when a prewarmed session is promoted and the host snapshot lands first', async () => {
    let promoteStarted = false
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') {
        expect(args).toMatchObject({
          ephemeral: true,
          botSlug: BOT_SLUG,
          botHome: true
        })
        return { sessionId: 'sess-main-warm', agentId: 'agent-1' }
      }
      if (command === 'acp_promote_session') {
        promoteStarted = true
        // Promotion registers the durable row and publishes chat_history
        // before the promote reply resolves; the placeholder is still mounted.
        await useAcpStore.getState().applySessionIndexSnapshot([hostRow('sess-main-warm') as never])
        return null
      }
      if (command === 'acp_send_prompt') return 'end_turn'
      return undefined
    })

    const key = prepareChatKey(CONFIG_ID, BOT_CWD, undefined, BOT_SLUG)
    useAcpStore.getState().prepareChat(CONFIG_ID, BOT_CWD, undefined, '', {
      silent: true,
      botSlug: BOT_SLUG,
      botHome: true
    })
    await vi.waitFor(() =>
      expect(useAcpStore.getState().preparedSessions[key]).toBe('sess-main-warm')
    )

    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: CONFIG_ID,
      cwd: BOT_CWD,
      projectId: '',
      initialUserBlocks: [{ type: 'text', text: 'hello warm main chat' }],
      botSlug: BOT_SLUG,
      botHome: true
    })
    const observer = observeBotChats()
    try {
      await useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: CONFIG_ID,
        cwd: BOT_CWD,
        projectId: '',
        initialBlocks: [{ type: 'text', text: 'hello warm main chat' }],
        botSlug: BOT_SLUG,
        botHome: true
      })
    } finally {
      observer.stop()
    }

    expect(promoteStarted).toBe(true)
    const duplicates = observer.snapshots.filter((snap) => snap.total > 1)
    expect(duplicates, JSON.stringify(duplicates)).toEqual([])
    const final = botChats()
    expect(final.home?.id).toBe('sess-main-warm')
    expect(final.chats).toEqual([])
  })

  it('keeps the existing main chat as one row and opens no extra tab when a cold-restored main chat sends', async () => {
    const existing = hostRow('s-home', { title: 'Main chat' }) as never
    await useAcpStore.getState().applySessionIndexSnapshot([existing])
    useAcpStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        's-home': {
          id: 's-home',
          agentId: 'agent-1',
          cwd: BOT_CWD,
          projectId: '',
          status: 'active',
          title: 'Main chat',
          activeTurn: false,
          openTurnId: null,
          modes: null,
          models: null,
          configOptions: [],
          lastError: null,
          createdAt: 1,
          botSlug: BOT_SLUG,
          botHome: true,
          botSessionKind: 'chat'
        }
      },
      messages: { ...state.messages, 's-home': [] }
    }))
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_send_prompt') {
        // The host pushes the updated index (now with the derived title) while
        // the follow-up prompt on the restored home chat is in flight.
        await useAcpStore.getState().applySessionIndexSnapshot([
          hostRow('s-home', {
            title: 'hello main chat',
            lastActivityAt: Date.now(),
            messageCount: 2
          }) as never
        ])
        return 'end_turn'
      }
      return undefined
    })

    const observer = observeBotChats()
    try {
      await useAcpStore
        .getState()
        .sendPromptBlocks('s-home', [{ type: 'text', text: 'hello main chat' }])
    } finally {
      observer.stop()
    }

    const duplicates = observer.snapshots.filter((snap) => snap.total > 1)
    expect(duplicates, JSON.stringify(duplicates)).toEqual([])
    expect(workspaceState.addAgentChatTab).not.toHaveBeenCalled()
    const final = botChats()
    expect(final.home?.id).toBe('s-home')
    expect(final.chats).toEqual([])
  })

  it('does not hide an unrelated bot chat that only shares the folder while a home launch is in flight', async () => {
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: CONFIG_ID,
      cwd: BOT_CWD,
      projectId: '',
      initialUserBlocks: [{ type: 'text', text: 'hello main chat' }],
      botSlug: BOT_SLUG,
      botHome: true
    })
    const side = { ...hostRow('sess-side', { title: 'Side chat' }), botHome: undefined } as never
    await useAcpStore.getState().applySessionIndexSnapshot([side])
    const { home, chats } = botChats()
    expect(home?.id).toBe(placeholderId)
    expect(chats.map((chat) => chat.id)).toEqual(['sess-side'])
  })
})
