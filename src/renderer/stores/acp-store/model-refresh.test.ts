import { beforeEach, describe, expect, it, vi } from 'vitest'

const { toastError, toastWarning } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, warning: toastWarning }
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn()
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))
vi.mock('@/lib/acp-agents-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-agents-persistence')>()
  return {
    ...actual,
    loadAgentConfigs: vi.fn(async () => []),
    saveAgentConfigs: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async (id: string) => actual.getCachedSessionPayload(id) ?? null),
    loadSessionPayloadTail: vi.fn(async () => null)
  }
})
vi.mock('@/lib/acp-mcp-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-mcp-persistence')>()
  return {
    ...actual,
    loadMcpServers: vi.fn(async () => []),
    saveMcpServers: vi.fn(async () => {})
  }
})

const workspaceStateRef = {
  current: {
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
  }
}
vi.mock('@/stores/workspace-store', () => {
  type PaneNodeLike = {
    type: string
    tabs?: Array<{ type: string; id: string; sessionId?: string }>
    children?: PaneNodeLike[]
  }
  const getAllLeafPanes = (root: PaneNodeLike): PaneNodeLike[] =>
    root.type === 'leaf' ? [root] : (root.children ?? []).flatMap(getAllLeafPanes)
  return {
    getAllLeafPanes,
    getAllTreeRoots: (state: { root: PaneNodeLike }) => [state.root],
    findPaneContainingTab: () => null,
    agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
    getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
    useWorkspaceStore: {
      getState: () => ({
        addAgentChatTab: vi.fn(),
        removeTab: vi.fn(),
        remapAgentChatSession: vi.fn(),
        root: workspaceStateRef.current.root
      })
    }
  }
})
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))

const { mockPersistenceApi, mockListCatalog, persistenceState } = vi.hoisted(() => {
  const store = new Map<string, unknown>()
  return {
    persistenceState: { store },
    mockPersistenceApi: {
      read: vi.fn(async (key: string) =>
        store.has(key)
          ? { success: true, data: store.get(key) }
          : { success: false, code: 'KEY_NOT_FOUND', error: 'missing' }
      ),
      write: vi.fn(async (key: string, data: unknown) => {
        store.set(key, data)
        return { success: true }
      }),
      writeDebounced: vi.fn(async (key: string, data: unknown) => {
        store.set(key, data)
        return { success: true }
      }),
      delete: vi.fn(async (key: string) => {
        store.delete(key)
        return { success: true }
      })
    },
    mockListCatalog: vi.fn()
  }
})
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: mockPersistenceApi,
    acpCatalogApi: { ...actual.acpCatalogApi, listCatalog: mockListCatalog }
  }
})

import { PersistenceKeys } from '@shared/types/persistence.types'
import { invoke } from '@tauri-apps/api/core'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import { notifyCommandCodeAccountListChanged } from '@/lib/commandcode-account-list'
import {
  _addEphemeralSessionIdForTesting,
  _resetAcpAuthForTesting,
  _resetCoalesceForTesting,
  _resetEphemeralSessionIdsForTesting,
  _resetHistorySeqWatermarksForTesting,
  _resetInFlightHistoryOpensForTesting,
  _resetInFlightPreparedForTesting,
  _resetLiveSwitchSourcesForTesting,
  _resetSessionIndexLoadGenerationForTesting,
  agentReuseKey,
  isEphemeralAcpSession,
  prepareChatKey,
  useAcpStore
} from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { _resetQuickDraftMarkersForTesting, clearQuickDraftSession } from './quick-draft-marker'
import { FRESH } from './testkit'

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const OLD_ENTRY = {
  models: {
    currentModelId: 'old-model',
    availableModels: [{ modelId: 'old-model', name: 'Old Model' }]
  },
  modes: null,
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: 'old-model',
      options: [{ value: 'old-model', name: 'Old Model' }]
    }
  ],
  updatedAt: 123
}

const NEW_ENTRY = {
  sessionId: 'sess-refresh',
  cwd: '/work',
  models: {
    currentModelId: 'new-default',
    availableModels: [
      { modelId: 'new-default', name: 'New Default' },
      { modelId: 'picked', name: 'Picked' }
    ]
  },
  modes: null,
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: 'new-default',
      options: [
        { value: 'new-default', name: 'New Default' },
        { value: 'picked', name: 'Picked' }
      ]
    }
  ]
}

async function seedConfig(
  configId = 'cfg-1',
  cwd = '/work',
  projectId = 'p1',
  agentId = 'agent-9'
) {
  await useAcpStore.getState().saveAgentConfig({
    id: configId,
    name: configId,
    command: 'x',
    args: [],
    env: {}
  })
  useAcpStore.setState((s) => ({
    agents: { ...s.agents, [agentId]: { id: agentId, capabilities: null } },
    agentStatus: { ...s.agentStatus, [agentId]: 'connected' },
    configToLiveAgent: {
      ...s.configToLiveAgent,
      ...(agentId ? { [agentReuseKey(configId, cwd, projectId)]: agentId } : {})
    },
    agentOptionsCache: { ...s.agentOptionsCache, [configId]: OLD_ENTRY }
  }))
}

describe('Command Code / model refresh store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(invoke).mockReset()
    persistenceState.store.clear()
    _resetAcpTransportForTests(null)
    _resetInFlightHistoryOpensForTesting()
    _resetAcpAuthForTesting()
    _resetInFlightPreparedForTesting()
    _resetCoalesceForTesting()
    _resetEphemeralSessionIdsForTesting()
    _resetQuickDraftMarkersForTesting()
    _resetSessionIndexLoadGenerationForTesting()
    _resetHistorySeqWatermarksForTesting()
    _resetLiveSwitchSourcesForTesting()
    useAcpStore.setState({ ...FRESH, refreshingAgentModels: {} })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('quick prepare creates a hidden durable quick draft and startQuickChat claims it without a second session', async () => {
    await seedConfig('acp-registry:command-code-acp', 'quick-chat', '', 'agent-q')
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        return {
          sessionId: 'quick-draft',
          cwd: '/home/me/.troupe/quick-chats/folder-1',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore
      .getState()
      .prepareChat('acp-registry:command-code-acp', 'quick-chat', undefined, '', {
        silent: true,
        quick: true
      })
    const key = prepareChatKey('acp-registry:command-code-acp', 'quick-chat', undefined)
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[key]).toBe('quick-draft'))

    const newSessionCalls = () =>
      vi.mocked(invoke).mock.calls.filter(([command]) => command === 'acp_new_session')
    expect(newSessionCalls()).toHaveLength(1)
    expect(newSessionCalls()[0]?.[1]).toEqual(
      expect.objectContaining({
        agentId: 'agent-q',
        kind: 'quick',
        mcpServers: [],
        commandId: expect.any(String)
      })
    )
    expect(isEphemeralAcpSession('quick-draft')).toBe(true)
    expect(useAcpStore.getState().sessions['quick-draft']).toMatchObject({
      kind: 'quick',
      agentId: 'agent-q',
      projectId: '__unassigned__'
    })
    expect(
      useAcpStore.getState().sessionIndex.find((entry) => entry.id === 'quick-draft')
    ).toBeUndefined()

    // A host index refresh carrying the unconsumed draft must not publish it.
    await useAcpStore.getState().applySessionIndexSnapshot([
      {
        id: 'quick-draft',
        agentId: 'agent-q',
        agentConfigId: 'acp-registry:command-code-acp',
        title: 'Untitled Chat',
        cwd: '/home/me/.troupe/quick-chats/folder-1',
        projectId: '__unassigned__',
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 0,
        status: 'active',
        kind: 'quick'
      }
    ])
    expect(
      useAcpStore.getState().sessionIndex.find((entry) => entry.id === 'quick-draft')
    ).toBeUndefined()

    const claimed = await useAcpStore.getState().startQuickChat('acp-registry:command-code-acp')
    expect(claimed).toBe('quick-draft')
    expect(newSessionCalls()).toHaveLength(1)
    expect(isEphemeralAcpSession('quick-draft')).toBe(false)
    expect(useAcpStore.getState().preparedSessions[key]).toBeUndefined()
    expect(useAcpStore.getState().sessionIndex[0]).toMatchObject({
      id: 'quick-draft',
      agentId: 'agent-q',
      agentConfigId: 'acp-registry:command-code-acp',
      projectId: '__unassigned__',
      kind: 'quick'
    })
    expect(
      vi.mocked(invoke).mock.calls.filter(([command]) => command === 'acp_send_prompt')
    ).toHaveLength(0)
  })

  it('applySessionIndexSnapshot hides every ephemeral draft from the sidebar', async () => {
    _addEphemeralSessionIdForTesting('hidden-draft')
    const entry = (id: string) => ({
      id,
      agentId: 'a1',
      title: 'Untitled Chat',
      cwd: '/work',
      projectId: 'p1',
      createdAt: 1,
      lastActivityAt: 1,
      messageCount: 0,
      status: 'active' as const
    })
    await useAcpStore.getState().applySessionIndexSnapshot([entry('hidden-draft'), entry('shown')])
    expect(useAcpStore.getState().sessionIndex.map((item) => item.id)).toEqual(['shown'])
  })

  it('refreshAgentModels fetches a fresh real model list and updates the prepared draft', async () => {
    await seedConfig()
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') return NEW_ENTRY
      return undefined
    })
    const ok = await useAcpStore.getState().refreshAgentModels({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1'
    })
    expect(ok).toBe(true)
    const key = prepareChatKey('cfg-1', '/work', undefined)
    expect(useAcpStore.getState().preparedSessions[key]).toBe('sess-refresh')
    expect(useAcpStore.getState().agentOptionsCache['cfg-1']?.models?.availableModels).toEqual([
      { modelId: 'new-default', name: 'New Default' },
      { modelId: 'picked', name: 'Picked' }
    ])
    expect(useAcpStore.getState().refreshingAgentModels['cfg-1']).toBeUndefined()
    expect(
      vi.mocked(invoke).mock.calls.filter(([command]) => command === 'acp_new_session')
    ).toHaveLength(1)
  })

  it('refreshAgentModels dedupes concurrent requests for one agent', async () => {
    await seedConfig()
    const gate = deferred<typeof NEW_ENTRY>()
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') return gate.promise
      return undefined
    })
    const store = useAcpStore.getState()
    const first = store.refreshAgentModels({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    await vi.waitFor(() => expect(useAcpStore.getState().refreshingAgentModels['cfg-1']).toBe(true))
    const second = useAcpStore
      .getState()
      .refreshAgentModels({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    expect(second).toBe(first)
    expect(
      vi.mocked(invoke).mock.calls.filter(([command]) => command === 'acp_new_session')
    ).toHaveLength(1)
    gate.resolve(NEW_ENTRY)
    await expect(first).resolves.toBe(true)
    expect(useAcpStore.getState().refreshingAgentModels['cfg-1']).toBeUndefined()
  })

  it('refreshAgentModels keeps the old cached list on failure', async () => {
    await seedConfig()
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') throw new Error('session/new failed')
      return undefined
    })
    const ok = await useAcpStore.getState().refreshAgentModels({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1'
    })
    expect(ok).toBe(false)
    expect(useAcpStore.getState().agentOptionsCache['cfg-1']).toEqual(OLD_ENTRY)
    expect(useAcpStore.getState().refreshingAgentModels['cfg-1']).toBeUndefined()
  })

  it('refreshAgentModels discards a late result after a Command Code account switch', async () => {
    await seedConfig('acp-registry:command-code-acp')
    const gate = deferred<typeof NEW_ENTRY>()
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') return gate.promise
      return undefined
    })
    const pending = useAcpStore.getState().refreshAgentModels({
      configId: 'acp-registry:command-code-acp',
      cwd: '/work',
      projectId: 'p1'
    })
    await vi.waitFor(() =>
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'acp_new_session')).toBe(
        true
      )
    )
    notifyCommandCodeAccountListChanged()
    gate.resolve(NEW_ENTRY)
    await expect(pending).resolves.toBe(false)
    expect(useAcpStore.getState().agentOptionsCache['acp-registry:command-code-acp']).toEqual(
      OLD_ENTRY
    )
    expect(
      useAcpStore.getState().refreshingAgentModels['acp-registry:command-code-acp']
    ).toBeUndefined()
  })

  it('refreshAgentModels discards a late result when the caller aborts on agent switch', async () => {
    await seedConfig()
    const gate = deferred<typeof NEW_ENTRY>()
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') return gate.promise
      return undefined
    })
    const controller = new AbortController()
    const pending = useAcpStore.getState().refreshAgentModels({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1',
      signal: controller.signal
    })
    await vi.waitFor(() =>
      expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'acp_new_session')).toBe(
        true
      )
    )
    controller.abort()
    gate.resolve(NEW_ENTRY)
    await expect(pending).resolves.toBe(false)
    expect(useAcpStore.getState().agentOptionsCache['cfg-1']).toEqual(OLD_ENTRY)
    expect(
      useAcpStore.getState().preparedSessions[prepareChatKey('cfg-1', '/work', undefined)]
    ).toBeUndefined()
    expect(useAcpStore.getState().refreshingAgentModels['cfg-1']).toBeUndefined()
  })

  it('refreshAgentModels in a live chat updates the model list but keeps the chosen model', async () => {
    await seedConfig()
    const liveAgent = 'agent-9'
    const oldSession = {
      id: 'live-1',
      agentId: liveAgent,
      cwd: '/work',
      projectId: 'p1',
      status: 'active' as const,
      title: null,
      activeTurn: false,
      openTurnId: null,
      modes: null,
      models: {
        currentModelId: 'picked',
        availableModels: [
          { modelId: 'picked', name: 'Picked' },
          { modelId: 'old-model', name: 'Old Model' }
        ]
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: 'picked',
          options: [
            { value: 'picked', name: 'Picked' },
            { value: 'old-model', name: 'Old Model' }
          ]
        }
      ],
      lastError: null,
      createdAt: 1,
      replaying: null
    }
    useAcpStore.setState((s) => ({
      sessions: { ...s.sessions, 'live-1': oldSession },
      messages: { ...s.messages, 'live-1': [] }
    }))
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') return NEW_ENTRY
      return undefined
    })
    const ok = await useAcpStore.getState().refreshAgentModels({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1',
      sessionId: 'live-1'
    })
    expect(ok).toBe(true)
    const live = useAcpStore.getState().sessions['live-1']
    expect(live.models?.currentModelId).toBe('picked')
    expect(live.models?.availableModels).toEqual([
      { modelId: 'new-default', name: 'New Default' },
      { modelId: 'picked', name: 'Picked' }
    ])
    expect(live.configOptions[0]?.currentValue).toBe('picked')
    await vi.waitFor(() => expect(useAcpStore.getState().sessions['sess-refresh']).toBeUndefined())
    expect(
      useAcpStore.getState().preparedSessions[prepareChatKey('cfg-1', '/work', undefined)]
    ).toBeUndefined()
  })

  it('quick draft stays hidden after a simulated hard restart while real empty and sent chats remain', async () => {
    const configId = 'acp-registry:command-code-acp'
    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        return {
          sessionId: 'quick-orphan',
          cwd: '/home/me/.troupe/quick-chats/folder-1',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const key = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() =>
      expect(useAcpStore.getState().preparedSessions[key]).toBe('quick-orphan')
    )
    expect(
      persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-orphan'))
    ).toBe(true)

    // Hard restart: in-memory ephemeral ids and the marker cache are both lost.
    useAcpStore.setState({ ...FRESH, refreshingAgentModels: {} })
    _resetEphemeralSessionIdsForTesting()
    _resetQuickDraftMarkersForTesting()
    const boundEntry = (id: string, kind: 'quick' | 'project', messageCount: number) => ({
      id,
      agentId: kind === 'quick' ? 'agent-q' : 'agent-p',
      agentConfigId: configId,
      title: 'Untitled Chat',
      cwd: kind === 'quick' ? '/home/me/.troupe/quick-chats/folder-1' : '/work',
      projectId: kind === 'quick' ? '__unassigned__' : 'p1',
      createdAt: 1,
      lastActivityAt: 1,
      messageCount,
      status: 'active' as const,
      ...(kind === 'quick' ? { kind: 'quick' as const } : {})
    })
    await useAcpStore
      .getState()
      .applySessionIndexSnapshot([
        boundEntry('quick-orphan', 'quick', 0),
        boundEntry('real-empty', 'quick', 0),
        boundEntry('sent-quick', 'quick', 3),
        boundEntry('project-empty', 'project', 0)
      ])
    expect(useAcpStore.getState().sessionIndex.map((entry) => entry.id)).toEqual([
      'real-empty',
      'sent-quick',
      'project-empty'
    ])
  })

  it('first send claims the quick draft once, clears its marker, and sent history survives restart', async () => {
    const configId = 'acp-registry:command-code-acp'
    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    let newSessionCalls = 0
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        newSessionCalls += 1
        return {
          sessionId: 'quick-draft',
          cwd: '/home/me/.troupe/quick-chats/folder-1',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const key = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() => expect(useAcpStore.getState().preparedSessions[key]).toBe('quick-draft'))
    const claimed = await useAcpStore.getState().startQuickChat(configId)
    expect(claimed).toBe('quick-draft')
    expect(newSessionCalls).toBe(1)
    expect(
      persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-draft'))
    ).toBe(false)

    useAcpStore.setState({ ...FRESH, refreshingAgentModels: {} })
    _resetEphemeralSessionIdsForTesting()
    _resetQuickDraftMarkersForTesting()
    await useAcpStore.getState().applySessionIndexSnapshot([
      {
        id: 'quick-draft',
        agentId: 'agent-q',
        agentConfigId: configId,
        title: 'Quick chat sent',
        cwd: '/home/me/.troupe/quick-chats/folder-1',
        projectId: '__unassigned__',
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 1,
        status: 'active',
        kind: 'quick'
      }
    ])
    expect(useAcpStore.getState().sessionIndex.map((entry) => entry.id)).toEqual(['quick-draft'])
  })

  it('quick refresh replaces the durable draft marker and keeps the new draft hidden after restart', async () => {
    const configId = 'acp-registry:command-code-acp'
    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    let newSessionCalls = 0
    vi.mocked(invoke).mockImplementation(async (command: string, payload: unknown) => {
      if (command === 'acp_spawn_agent') {
        return { agentId: 'agent-q2', capabilities: null, authMethods: [] }
      }
      if (command === 'acp_new_session') {
        newSessionCalls += 1
        return {
          sessionId: `quick-draft-${newSessionCalls}`,
          cwd: '/home/me/.troupe/quick-chats/folder-1',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      void payload
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const key = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() =>
      expect(useAcpStore.getState().preparedSessions[key]).toBe('quick-draft-1')
    )
    expect(
      persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-draft-1'))
    ).toBe(true)

    const ok = await useAcpStore.getState().refreshAgentModels({
      configId,
      cwd: 'quick-chat',
      projectId: '',
      quick: true
    })
    expect(ok).toBe(true)
    expect(useAcpStore.getState().preparedSessions[key]).toBe('quick-draft-2')
    expect(newSessionCalls).toBe(2)
    await vi.waitFor(() =>
      expect(
        persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-draft-1'))
      ).toBe(false)
    )
    expect(
      persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-draft-2'))
    ).toBe(true)

    useAcpStore.setState({ ...FRESH, refreshingAgentModels: {} })
    _resetEphemeralSessionIdsForTesting()
    _resetQuickDraftMarkersForTesting()
    await useAcpStore.getState().applySessionIndexSnapshot([
      {
        id: 'quick-draft-2',
        agentId: 'agent-q2',
        agentConfigId: configId,
        title: 'Untitled Chat',
        cwd: '/home/me/.troupe/quick-chats/folder-2',
        projectId: '__unassigned__',
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 0,
        status: 'active',
        kind: 'quick'
      }
    ])
    expect(useAcpStore.getState().sessionIndex).toEqual([])
  })

  it('cancelling a quick draft clears its durable marker after deletion', async () => {
    const configId = 'acp-registry:command-code-acp'
    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        return {
          sessionId: 'quick-cancel',
          cwd: '/home/me/.troupe/quick-chats/folder-cancel',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const key = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() =>
      expect(useAcpStore.getState().preparedSessions[key]).toBe('quick-cancel')
    )
    expect(
      persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-cancel'))
    ).toBe(true)
    useAcpStore.getState().cancelPreparedChat(key)
    await vi.waitFor(() =>
      expect(
        persistenceState.store.has(PersistenceKeys.chatDraft('__unassigned__', 'quick-cancel'))
      ).toBe(false)
    )
    useAcpStore.setState({ ...FRESH, refreshingAgentModels: {} })
    _resetEphemeralSessionIdsForTesting()
    _resetQuickDraftMarkersForTesting()
    await useAcpStore.getState().applySessionIndexSnapshot([
      {
        id: 'real-empty-after-cancel',
        agentId: 'agent-q',
        agentConfigId: configId,
        title: 'Untitled Chat',
        cwd: '/home/me/.troupe/quick-chats/folder-real',
        projectId: '__unassigned__',
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 0,
        status: 'active',
        kind: 'quick'
      }
    ])
    expect(useAcpStore.getState().sessionIndex.map((entry) => entry.id)).toEqual([
      'real-empty-after-cancel'
    ])
  })

  it('a residual marker on a sent quick chat never hides it, including an unknown message count', async () => {
    const configId = 'acp-registry:command-code-acp'
    persistenceState.store.set(
      PersistenceKeys.chatDraft('__unassigned__', 'sent-with-marker'),
      '\u0000trellis:quick-draft'
    )
    persistenceState.store.set(
      PersistenceKeys.chatDraft('__unassigned__', 'unknown-count-with-marker'),
      '\u0000trellis:quick-draft'
    )
    persistenceState.store.set(
      PersistenceKeys.chatDraft('__unassigned__', 'zero-with-marker'),
      '\u0000trellis:quick-draft'
    )
    _resetQuickDraftMarkersForTesting()
    const sent = {
      id: 'sent-with-marker',
      agentId: 'agent-q',
      agentConfigId: configId,
      title: 'Sent chat',
      cwd: '/home/me/.troupe/quick-chats/folder-sent',
      projectId: '__unassigned__',
      createdAt: 1,
      lastActivityAt: 1,
      messageCount: 3,
      status: 'active' as const,
      kind: 'quick' as const
    }
    const unknownCount = {
      ...sent,
      id: 'unknown-count-with-marker',
      title: 'Unknown count chat',
      messageCount: undefined
    } as unknown as typeof sent
    const draft = { ...sent, id: 'zero-with-marker', title: 'Untitled Chat', messageCount: 0 }
    await useAcpStore.getState().applySessionIndexSnapshot([sent, unknownCount, draft])
    expect(useAcpStore.getState().sessionIndex.map((entry) => entry.id)).toEqual([
      'sent-with-marker',
      'unknown-count-with-marker'
    ])
  })

  it('same-key user text is never overwritten by mark or deleted by clear', async () => {
    const configId = 'acp-registry:command-code-acp'
    const key = PersistenceKeys.chatDraft('__unassigned__', 'shared-key')
    persistenceState.store.set(key, 'my unsent text')
    mockPersistenceApi.delete.mockClear()
    await expect(clearQuickDraftSession('shared-key')).resolves.toBe(true)
    expect(persistenceState.store.get(key)).toBe('my unsent text')
    expect(mockPersistenceApi.delete).not.toHaveBeenCalledWith(key)

    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        return {
          sessionId: 'shared-key',
          cwd: '/home/me/.troupe/quick-chats/folder-shared',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const preparedKey = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() => expect(useAcpStore.getState().sessions['shared-key']).toBeUndefined())
    expect(useAcpStore.getState().preparedSessions[preparedKey]).toBeUndefined()
    expect(persistenceState.store.get(key)).toBe('my unsent text')
  })

  it('a failed marker write does not publish an unprotected persistent quick draft', async () => {
    const configId = 'acp-registry:command-code-acp'
    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    const markerKey = PersistenceKeys.chatDraft('__unassigned__', 'quick-write-fail')
    const writeBase = mockPersistenceApi.write.getMockImplementation()
    mockPersistenceApi.write.mockImplementation(async (key: string, data: unknown) => {
      if (key === markerKey) return { success: false, error: 'disk full' }
      return writeBase!(key, data)
    })
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        return {
          sessionId: 'quick-write-fail',
          cwd: '/home/me/.troupe/quick-chats/folder-fail',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const preparedKey = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() =>
      expect(useAcpStore.getState().sessions['quick-write-fail']).toBeUndefined()
    )
    expect(useAcpStore.getState().preparedSessions[preparedKey]).toBeUndefined()
    expect(persistenceState.store.has(markerKey)).toBe(false)
  })

  it('a marker write exception is contained and publishes no quick draft', async () => {
    const configId = 'acp-registry:command-code-acp'
    await seedConfig(configId, 'quick-chat', '', 'agent-q')
    const markerKey = PersistenceKeys.chatDraft('__unassigned__', 'quick-write-throw')
    const writeBase = mockPersistenceApi.write.getMockImplementation()
    mockPersistenceApi.write.mockImplementation(async (key: string, data: unknown) => {
      if (key === markerKey) throw new Error('storage offline')
      return writeBase!(key, data)
    })
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'acp_new_session') {
        return {
          sessionId: 'quick-write-throw',
          cwd: '/home/me/.troupe/quick-chats/folder-throw',
          models: {
            currentModelId: 'cc-model',
            availableModels: [{ modelId: 'cc-model', name: 'Command Code Model' }]
          },
          configOptions: [],
          modes: null
        }
      }
      return undefined
    })
    useAcpStore.getState().prepareChat(configId, 'quick-chat', undefined, '', {
      silent: true,
      quick: true
    })
    const preparedKey = prepareChatKey(configId, 'quick-chat', undefined)
    await vi.waitFor(() =>
      expect(useAcpStore.getState().sessions['quick-write-throw']).toBeUndefined()
    )
    expect(useAcpStore.getState().preparedSessions[preparedKey]).toBeUndefined()
    expect(persistenceState.store.has(markerKey)).toBe(false)
  })

  it('write/delete exceptions are contained and leave no hidden sent history or user text', async () => {
    const key = PersistenceKeys.chatDraft('__unassigned__', 'delete-throw')
    persistenceState.store.set(key, 'user text while delete throws')
    const deleteBase = mockPersistenceApi.delete.getMockImplementation()
    mockPersistenceApi.delete.mockImplementation(async (deleteKey: string) => {
      if (deleteKey === key) throw new Error('storage offline')
      return deleteBase!(deleteKey)
    })
    await expect(clearQuickDraftSession('delete-throw')).resolves.toBe(true)
    expect(persistenceState.store.get(key)).toBe('user text while delete throws')

    const markerKey = PersistenceKeys.chatDraft('__unassigned__', 'delete-fail-marker')
    persistenceState.store.set(markerKey, '\u0000trellis:quick-draft')
    mockPersistenceApi.delete.mockImplementation(async (deleteKey: string) => {
      if (deleteKey === markerKey) return { success: false, error: 'offline' }
      return deleteBase!(deleteKey)
    })
    await expect(clearQuickDraftSession('delete-fail-marker')).resolves.toBe(false)
    expect(persistenceState.store.get(markerKey)).toBe('\u0000trellis:quick-draft')
    await useAcpStore.getState().applySessionIndexSnapshot([
      {
        id: 'delete-fail-marker',
        agentId: 'agent-q',
        agentConfigId: 'acp-registry:command-code-acp',
        title: 'Sent chat',
        cwd: '/home/me/.troupe/quick-chats/folder-fail',
        projectId: '__unassigned__',
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 2,
        status: 'active',
        kind: 'quick'
      }
    ])
    expect(useAcpStore.getState().sessionIndex.map((entry) => entry.id)).toEqual([
      'delete-fail-marker'
    ])
  })
})
