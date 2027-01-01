/**
 * Item #263 store-level integration: prepared warm sessions are reused only
 * when their complete launch identity matches (project, account, route,
 * permission, bot home), and every mismatched/cancelled/completed slot is
 * released through the real host boundary (dispose + history delete + process
 * reclaim) without touching siblings or promoted chats.
 *
 * Only the Tauri IPC boundary is stubbed; the real store, prepare/claim/cancel
 * lifecycle and reap path run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { toastError, toastWarning, host } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  host: {
    invoke: vi.fn(),
    calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
    spawnCounter: 0,
    sessionCounter: 0,
    heldSessions: [] as Array<{
      resolve: (value: unknown) => void
      reject: (error: unknown) => void
    }>
  }
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, warning: toastWarning }
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => host.invoke(command, args)
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/bots-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/bots-api')>()),
  listBots: vi.fn(async () => ({ ok: true, data: [] }))
}))
vi.mock('@/lib/acp-agents-persistence', async (orig) => ({
  ...(await orig<typeof import('@/lib/acp-agents-persistence')>()),
  loadAgentConfigs: vi.fn(async () => []),
  saveAgentConfigs: vi.fn(async () => {})
}))
vi.mock('@/lib/acp-history-persistence', async (orig) => ({
  ...(await orig<typeof import('@/lib/acp-history-persistence')>()),
  loadSessionIndex: vi.fn(async () => []),
  saveSessionIndex: vi.fn(async () => {}),
  saveSessionPayload: vi.fn(async () => {}),
  queueSessionPayloadSave: vi.fn(async () => {}),
  queueSessionPayloadDelete: vi.fn(async () => {})
}))
vi.mock('@/lib/acp-mcp-persistence', async (orig) => ({
  ...(await orig<typeof import('@/lib/acp-mcp-persistence')>()),
  loadMcpServers: vi.fn(async () => []),
  saveMcpServers: vi.fn(async () => {})
}))
vi.mock('@/lib/api', async (orig) => {
  const actual = await orig<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn(async () => ({ success: false })),
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true })),
      flushPendingWrites: vi.fn(async () => true)
    }
  }
})
vi.mock('@/stores/workspace-store', () => ({
  getAllLeafPanes: () => [],
  getAllTreeRoots: () => [],
  findPaneContainingTab: () => null,
  agentChatTabId: (id: string) => `chat-${id}`,
  getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
  useWorkspaceStore: {
    getState: () => ({
      addAgentChatTab: vi.fn(),
      removeTab: vi.fn(),
      remapAgentChatSession: vi.fn(),
      dropProjectTree: vi.fn(),
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
    })
  }
}))

import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import { prewarmBotSilently } from '@/lib/bot-prewarm'
import type { BotView } from '@/lib/bots-api'
import {
  _resetInFlightPreparedForTesting,
  agentReuseKey,
  prepareChatKey,
  useAcpStore
} from '@/stores/acp-store'
import { _resetComposerSessionsForTesting } from '@/stores/acp-store/composer-options'
import { deferred, FRESH, flushTurnEnd } from '@/stores/acp-store/testkit'
import { _resetStartupBotPrewarmForTests, useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'

const CONFIG_ID = 'cfg-1'
const CWD = '/work'
const PROJECT_ID = 'p1'
const BOT_FOLDER = 'C:/bots/arch'
const BOT_SLUG = 'arch'

const ROUTE_ONE = {
  poolId: 'pool-1',
  slotId: 'slot-1',
  accountKey: 'acct-1',
  agentId: CONFIG_ID,
  providerId: null,
  modelId: 'model-1',
  thinkingLevel: 'high'
}

const ROUTE_TWO = {
  ...ROUTE_ONE,
  slotId: 'slot-2',
  accountKey: 'acct-2',
  modelId: 'model-2'
}

function bindingFor(route: typeof ROUTE_ONE) {
  return {
    ...(route.accountKey ? { accountId: route.accountKey } : {}),
    agentId: route.agentId ?? '',
    ...(route.modelId ? { modelId: route.modelId } : {}),
    ...(route.thinkingLevel ? { thinkingLevel: route.thinkingLevel } : {}),
    ...(route.poolId && route.poolId !== 'auto' ? { poolId: route.poolId } : {})
  }
}

type HostCall = { command: string; args: Record<string, unknown> | undefined }

function callsOf(command: string): HostCall[] {
  return host.calls.filter((call) => call.command === command)
}

function installHost(): void {
  host.calls = []
  host.spawnCounter = 0
  host.sessionCounter = 0
  host.heldSessions = []
  host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    host.calls.push({ command, args })
    switch (command) {
      case 'acp_spawn_agent':
        host.spawnCounter += 1
        return {
          agentId: `agent-${host.spawnCounter}`,
          capabilities: { sessionCapabilities: {}, promptCapabilities: {} },
          authMethods: []
        }
      case 'acp_new_session': {
        const route = args?.initialRoute as typeof ROUTE_ONE | undefined
        const sessionId = `sess-${++host.sessionCounter}`
        const binding = route ? bindingFor(route) : null
        if (binding) useSessionBindingsStore.getState().applyHostBinding(sessionId, binding)
        return {
          sessionId,
          agentId: `agent-${host.spawnCounter}`,
          modes: null,
          models: {
            currentModelId: 'm1',
            availableModels: [{ modelId: 'm1', name: 'Model 1' }]
          },
          configOptions: [],
          ...(binding ? { sessionBinding: binding } : {})
        }
      }
      case 'acp_promote_session':
        return null
      case 'acp_dispose_ephemeral_session':
      case 'acp_close_session':
      case 'acp_kill_agent':
      case 'acp_set_mode':
      case 'acp_set_model':
      case 'acp_set_config_option':
      case 'acp_set_session_full_access':
        return null
      default:
        return null
    }
  })
}

function seedConfig(): void {
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [
      {
        id: CONFIG_ID,
        name: 'Agent',
        command: 'agent',
        args: [],
        env: {}
      }
    ]
  })
}

async function waitForDisposed(sessionId: string): Promise<void> {
  await vi.waitFor(() => {
    expect(
      callsOf('acp_dispose_ephemeral_session').some(
        (call) => (call.args as { sessionId?: string } | undefined)?.sessionId === sessionId
      )
    ).toBe(true)
  })
  await flushTurnEnd()
}

beforeEach(() => {
  vi.clearAllMocks()
  host.invoke.mockReset()
  _resetAcpTransportForTests(null)
  _resetInFlightPreparedForTesting()
  _resetComposerSessionsForTesting()
  useSessionBindingsStore.setState({
    bindings: {},
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
  seedConfig()
  installHost()
})

describe('Item #263 unified prewarm reuse and release lifecycle', () => {
  it('reuses a routed warm session only when the host-confirmed binding matches the requested route', async () => {
    const key = prepareChatKey(CONFIG_ID, CWD, undefined)
    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, undefined, PROJECT_ID, {
      silent: true,
      initialRoute: ROUTE_ONE
    })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[key]).toBe('sess-1'))
    expect(callsOf('acp_new_session')).toHaveLength(1)

    const sessionId = await useAcpStore
      .getState()
      .startChat(CONFIG_ID, CWD, undefined, PROJECT_ID, {
        initialRoute: ROUTE_ONE,
        accountKey: ROUTE_ONE.accountKey ?? undefined
      })

    expect(sessionId).toBe('sess-1')
    expect(callsOf('acp_new_session')).toHaveLength(1)
    expect(callsOf('acp_dispose_ephemeral_session')).toEqual([])
    expect(callsOf('acp_promote_session')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ sessionId: 'sess-1' })
      })
    ])
  })

  it('releases a completed non-routed warm slot when a routed launch asks for another identity', async () => {
    const key = prepareChatKey(CONFIG_ID, CWD, undefined)
    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, undefined, PROJECT_ID, { silent: true })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[key]).toBe('sess-1'))

    const sessionId = await useAcpStore
      .getState()
      .startChat(CONFIG_ID, CWD, undefined, PROJECT_ID, {
        initialRoute: ROUTE_ONE,
        accountKey: ROUTE_ONE.accountKey ?? undefined
      })

    expect(sessionId).not.toBe('sess-1')
    await waitForDisposed('sess-1')
    // Released exactly once, and the stale slot is gone before the new launch.
    expect(
      callsOf('acp_dispose_ephemeral_session').filter(
        (call) => (call.args as { sessionId?: string } | undefined)?.sessionId === 'sess-1'
      )
    ).toHaveLength(1)
    expect(useAcpStore.getState().preparedSessions[key]).toBeUndefined()
    expect(useAcpStore.getState().sessions['sess-1']).toBeUndefined()
    // The fresh launch owns its own session; the stale session was released
    // rather than left behind for reuse.
    const freshCall = callsOf('acp_new_session').at(-1)
    expect(freshCall?.args).toMatchObject({ initialRoute: ROUTE_ONE })
  })

  it('cancels an in-flight prepare for another route and reaps its landing session', async () => {
    const key = prepareChatKey(CONFIG_ID, CWD, undefined)
    const held = deferred<unknown>()
    host.heldSessions.push({ resolve: held.resolve, reject: held.reject })
    host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      host.calls.push({ command, args })
      if (command === 'acp_spawn_agent') {
        host.spawnCounter += 1
        return {
          agentId: `agent-${host.spawnCounter}`,
          capabilities: { sessionCapabilities: {}, promptCapabilities: {} },
          authMethods: []
        }
      }
      if (command === 'acp_new_session') {
        const route = args?.initialRoute as typeof ROUTE_ONE | undefined
        if (!route) {
          // First (non-routed) prepare: hold its session/new open.
          await held.promise
          return { sessionId: 'sess-stale-inflight', agentId: 'agent-1' }
        }
        const sessionId = `sess-route-${++host.sessionCounter}`
        const binding = bindingFor(route)
        useSessionBindingsStore.getState().applyHostBinding(sessionId, binding)
        return {
          sessionId,
          agentId: 'agent-1',
          modes: null,
          models: null,
          configOptions: [],
          sessionBinding: binding
        }
      }
      if (
        command === 'acp_dispose_ephemeral_session' ||
        command === 'acp_close_session' ||
        command === 'acp_kill_agent' ||
        command === 'acp_promote_session'
      ) {
        return null
      }
      return null
    })

    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, undefined, PROJECT_ID, { silent: true })
    await vi.waitFor(() => expect(callsOf('acp_new_session')).toHaveLength(1))
    expect(useAcpStore.getState().preparingChatKeys[key]).toBe(true)

    const sessionId = await useAcpStore
      .getState()
      .startChat(CONFIG_ID, CWD, undefined, PROJECT_ID, {
        initialRoute: ROUTE_ONE,
        accountKey: ROUTE_ONE.accountKey ?? undefined
      })
    expect(sessionId).not.toBe('sess-stale-inflight')
    expect(useAcpStore.getState().preparingChatKeys[key]).toBeUndefined()

    // The cancelled prepare's session lands late: it must be reaped, never
    // published or left as an orphan.
    held.resolve({ sessionId: 'sess-stale-inflight', agentId: 'agent-1' })
    await waitForDisposed('sess-stale-inflight')
    expect(useAcpStore.getState().preparedSessions[key]).toBeUndefined()
    expect(useAcpStore.getState().sessions['sess-stale-inflight']).toBeUndefined()
  })

  it('releases a warm slot on project, permission and bot-home mismatches', async () => {
    // Project mismatch.
    const projectKey = prepareChatKey(CONFIG_ID, CWD, undefined)
    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, undefined, PROJECT_ID, { silent: true })
    await vi.waitFor(() =>
      expect(useAcpStore.getState().preparedSessions[projectKey]).toBe('sess-1')
    )
    const projectSession = await useAcpStore
      .getState()
      .startChat(CONFIG_ID, CWD, undefined, 'p2', {})
    expect(projectSession).not.toBe('sess-1')
    await waitForDisposed('sess-1')

    // Bot home mismatch (the regression-reference branch): one release only.
    const botKey = prepareChatKey(CONFIG_ID, BOT_FOLDER, undefined, BOT_SLUG)
    useAcpStore.getState().prepareChat(CONFIG_ID, BOT_FOLDER, undefined, '', {
      silent: true,
      botSlug: BOT_SLUG,
      botHome: true
    })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[botKey]).toBeDefined())
    const botWarmSession = useAcpStore.getState().preparedSessions[botKey] as string
    const botSession = await useAcpStore
      .getState()
      .startChat(CONFIG_ID, BOT_FOLDER, undefined, '', {
        botSlug: BOT_SLUG,
        botHome: false
      })
    expect(botSession).not.toBe(botWarmSession)
    await waitForDisposed(botWarmSession)
    expect(
      callsOf('acp_dispose_ephemeral_session').filter(
        (call) => (call.args as { sessionId?: string } | undefined)?.sessionId === botWarmSession
      )
    ).toHaveLength(1)

    // Explicit bot permission policy mismatch.
    const permKey = prepareChatKey(CONFIG_ID, BOT_FOLDER, undefined, BOT_SLUG)
    useAcpStore.getState().prepareChat(CONFIG_ID, BOT_FOLDER, undefined, '', {
      silent: true,
      botSlug: BOT_SLUG,
      botHome: true,
      botPermissionBias: 'ask'
    })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[permKey]).toBeDefined())
    const permWarmSession = useAcpStore.getState().preparedSessions[permKey] as string
    const permSession = await useAcpStore
      .getState()
      .startChat(CONFIG_ID, BOT_FOLDER, undefined, '', {
        botSlug: BOT_SLUG,
        botHome: true,
        botPermissionBias: 'full-access'
      })
    expect(permSession).not.toBe(permWarmSession)
    await waitForDisposed(permWarmSession)
  })

  it('never reuses a prepared session whose host permission is unconfirmed or blocked', async () => {
    const key = prepareChatKey(CONFIG_ID, CWD, undefined)
    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, undefined, PROJECT_ID, { silent: true })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[key]).toBe('sess-1'))
    useAcpStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        'sess-1': {
          ...s.sessions['sess-1'],
          permission: {
            desiredTier: 'accept-edits',
            nativeMode: 'build',
            effectiveTier: 'ask',
            hostOverride: null,
            confirmed: false,
            blockedReason: 'host permission not confirmed',
            scope: 'session'
          }
        }
      }
    }))

    const sessionId = await useAcpStore.getState().startChat(CONFIG_ID, CWD, undefined, PROJECT_ID)
    expect(sessionId).not.toBe('sess-1')
    await waitForDisposed('sess-1')
  })

  it('releases one shared-process warm slot without killing the process or sibling slots', async () => {
    const servers = [{ id: 'mcp-1', type: 'stdio' as const, name: 'docs', command: 'docs-mcp' }]
    const keyOne = prepareChatKey(CONFIG_ID, CWD, servers)
    const keyTwo = prepareChatKey(CONFIG_ID, CWD, undefined)
    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, servers, PROJECT_ID, { silent: true })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[keyOne]).toBe('sess-1'))
    useAcpStore.getState().prepareChat(CONFIG_ID, CWD, undefined, PROJECT_ID, { silent: true })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[keyTwo]).toBe('sess-2'))

    // Both warm sessions share the single agent process.
    expect(useAcpStore.getState().sessions['sess-1']?.agentId).toBe('agent-1')
    expect(useAcpStore.getState().sessions['sess-2']?.agentId).toBe('agent-1')
    expect(
      useAcpStore.getState().configToLiveAgent[agentReuseKey(CONFIG_ID, CWD, PROJECT_ID)]
    ).toBe('agent-1')

    useAcpStore.getState().cancelPreparedChat(keyOne)
    await waitForDisposed('sess-1')

    expect(callsOf('acp_kill_agent')).toEqual([])
    expect(useAcpStore.getState().sessions['sess-2']?.status).toBe('active')
    expect(useAcpStore.getState().preparedSessions[keyTwo]).toBe('sess-2')
    expect(
      useAcpStore.getState().configToLiveAgent[agentReuseKey(CONFIG_ID, CWD, PROJECT_ID)]
    ).toBe('agent-1')
  })

  it('protects indexed and active promoted chats when their old prepared mapping is dropped', async () => {
    const key = prepareChatKey(CONFIG_ID, CWD, undefined)
    useAcpStore.setState((s) => ({
      preparedSessions: { ...s.preparedSessions, [key]: 'chat-live' },
      activeSessionId: 'chat-live',
      sessionIndex: [
        {
          id: 'chat-live',
          agentId: 'agent-1',
          agentConfigId: CONFIG_ID,
          title: 'Live chat',
          cwd: CWD,
          projectId: PROJECT_ID,
          createdAt: 1,
          lastActivityAt: 2,
          messageCount: 1,
          status: 'active'
        }
      ],
      sessions: {
        ...s.sessions,
        'chat-live': {
          id: 'chat-live',
          agentId: 'agent-1',
          cwd: CWD,
          projectId: PROJECT_ID,
          status: 'active',
          title: 'Live chat',
          activeTurn: false,
          openTurnId: null,
          modes: null,
          models: null,
          configOptions: [],
          lastError: null,
          createdAt: 1
        }
      },
      messages: { ...s.messages, 'chat-live': [] }
    }))

    useAcpStore.getState().cancelPreparedChat(key)
    await flushTurnEnd()

    expect(useAcpStore.getState().preparedSessions[key]).toBeUndefined()
    expect(useAcpStore.getState().sessions['chat-live']?.status).toBe('active')
    expect(useAcpStore.getState().activeSessionId).toBe('chat-live')
    expect(callsOf('acp_dispose_ephemeral_session')).toEqual([])
    expect(callsOf('acp_close_session')).toEqual([])
    expect(callsOf('acp_kill_agent')).toEqual([])
  })

  it('supersedes the previous bot/quick warm slot when the agent switches', async () => {
    useAcpStore.setState({
      agentConfigs: [
        { id: CONFIG_ID, name: 'Agent A', command: 'agent-a', args: [], env: {} },
        { id: 'cfg-2', name: 'Agent B', command: 'agent-b', args: [], env: {} }
      ]
    })
    const keyA = prepareChatKey(CONFIG_ID, BOT_FOLDER, undefined, BOT_SLUG)
    const keyB = prepareChatKey('cfg-2', BOT_FOLDER, undefined, BOT_SLUG)
    useAcpStore.getState().prepareChat(CONFIG_ID, BOT_FOLDER, undefined, '', {
      silent: true,
      botSlug: BOT_SLUG,
      botHome: true
    })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[keyA]).toBeDefined())
    const botSessionA = useAcpStore.getState().preparedSessions[keyA] as string

    useAcpStore.getState().prepareChat('cfg-2', BOT_FOLDER, undefined, '', {
      silent: true,
      botSlug: BOT_SLUG,
      botHome: true
    })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[keyB]).toBeDefined())
    const botSessionB = useAcpStore.getState().preparedSessions[keyB] as string
    await waitForDisposed(botSessionA)
    expect(botSessionB).not.toBe(botSessionA)
    expect(useAcpStore.getState().preparedSessions[keyA]).toBeUndefined()
  })

  it('keeps bot background prewarm process-only and releases bot resources on delete', async () => {
    const bot: BotView = {
      slug: BOT_SLUG,
      name: 'Arch',
      avatar: null,
      engineBinding: {
        kind: 'acp',
        agentId: CONFIG_ID,
        providerId: null,
        model: null,
        thoughtLevel: null,
        poolId: null,
        accountId: null
      },
      memoryMode: 'trellis',
      includeUserMd: true,
      mcpMode: 'inherit',
      mcpServerIds: [],
      skillMode: 'inherit',
      skillNames: [],
      permissionBias: 'same-as-chat',
      enabled: true,
      extraArgs: ['--bot-flag'],
      templateId: null,
      defaultWorkingDir: null,
      soulBytes: 0,
      memoryLines: 0,
      skills: [],
      folderPath: BOT_FOLDER
    }
    _resetStartupBotPrewarmForTests()
    useBotWorkspaceStore.setState({
      bots: [bot],
      loaded: true,
      busySlug: null,
      busyKind: null,
      draftHomeByBot: {}
    })

    // Background bot prewarm warms the configured agent process, never an
    // empty shell session. Bot flags and process identity are derived by the
    // host from the bot identity on create_session, not by the renderer.
    prewarmBotSilently(bot, 'test.prewarm')
    await vi.waitFor(() => expect(useAcpStore.getState().agentStatus['agent-1']).toBe('connected'))
    expect(callsOf('acp_spawn_agent')).toHaveLength(1)
    expect(callsOf('acp_spawn_agent')[0]?.args?.config).toMatchObject({
      configId: CONFIG_ID,
      args: []
    })
    expect(callsOf('acp_new_session')).toEqual([])
    expect(useAcpStore.getState().preparedSessions).toEqual({})
    expect(useAcpStore.getState().agentConfigs.map((c) => c.id)).toEqual([CONFIG_ID])

    // A claimed ready bot warm slot is released when the bot is deleted.
    const botKey = prepareChatKey(CONFIG_ID, BOT_FOLDER, undefined, BOT_SLUG)
    useAcpStore.getState().prepareChat(CONFIG_ID, BOT_FOLDER, undefined, '', {
      silent: true,
      botSlug: BOT_SLUG,
      botHome: true
    })
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[botKey]).toBeDefined())
    expect(
      callsOf('acp_new_session').some(
        (call) => (call.args as { botSlug?: string } | undefined)?.botSlug === BOT_SLUG
      )
    ).toBe(true)
    const warmSession = useAcpStore.getState().preparedSessions[botKey] as string
    useBotWorkspaceStore.getState().removeBotWorkspace(BOT_SLUG)
    await waitForDisposed(warmSession)
    expect(useAcpStore.getState().preparedSessions[botKey]).toBeUndefined()
    await vi.waitFor(() =>
      expect(
        callsOf('acp_kill_agent').some((call) => call.args?.agentId === 'agent-1'),
        JSON.stringify(callsOf('acp_kill_agent'))
      ).toBe(true)
    )
  })
})
