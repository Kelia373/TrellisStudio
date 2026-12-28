import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async () => null),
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

vi.mock('@/stores/workspace-store', () => {
  type PaneNodeLike = {
    type: string
    tabs?: Array<{ type: string; id: string; sessionId?: string }>
    children?: PaneNodeLike[]
  }
  const getAllLeafPanes = (root: PaneNodeLike): PaneNodeLike[] =>
    root.type === 'leaf' ? [root] : (root.children ?? []).flatMap(getAllLeafPanes)
  const findPaneContainingTab = (root: PaneNodeLike, tabId: string): PaneNodeLike | null => {
    for (const leaf of getAllLeafPanes(root)) {
      if ((leaf.tabs ?? []).some((t) => t.id === tabId)) return leaf
    }
    return null
  }
  return {
    getAllLeafPanes,
    getAllTreeRoots: (state: { root: PaneNodeLike }) => [state.root],
    findPaneContainingTab,
    agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
    getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
    useWorkspaceStore: {
      subscribe: () => () => {},
      getState: () => ({
        addAgentChatTab: vi.fn(),
        removeTab: vi.fn(),
        remapAgentChatSession: vi.fn(),
        root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
      })
    }
  }
})

vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))

const { mockPersistenceApi, mockListCatalog } = vi.hoisted(() => ({
  mockPersistenceApi: {
    read: vi.fn(),
    write: vi.fn(),
    writeDebounced: vi.fn(),
    delete: vi.fn(),
    watchShared: vi.fn()
  },
  mockListCatalog: vi.fn()
}))

// Only the persistence layer is mocked. `acp-agents-persistence` stays real so
// its `{ success: false, error }` → thrown Error contract is exercised.
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: mockPersistenceApi,
    acpCatalogApi: { ...actual.acpCatalogApi, listCatalog: mockListCatalog }
  }
})

import { invoke } from '@tauri-apps/api/core'
import { useResolvedSupportedAcpAgents } from '@/hooks/use-resolved-supported-acp-agents'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import { logFrontendError } from '@/lib/log-api'
import {
  _resetAcpAuthForTesting,
  _resetCoalesceForTesting,
  _resetEphemeralSessionIdsForTesting,
  _resetHistorySeqWatermarksForTesting,
  _resetInFlightHistoryOpensForTesting,
  _resetInFlightPreparedForTesting,
  _resetLiveSwitchSourcesForTesting,
  _resetSessionIndexLoadGenerationForTesting,
  agentReuseKey,
  prepareChatKey,
  useAcpStore
} from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { _resetDefiniteSpawnRejectionsForTesting } from './shared-state'
import { rememberedAuthMethods } from './slices/agent'
import { FRESH } from './testkit'

function cloneConfig(config: StoredAgentConfig): StoredAgentConfig {
  return {
    ...config,
    args: [...(config.args ?? [])],
    env: { ...(config.env ?? {}) }
  }
}

function cloneList(list: readonly StoredAgentConfig[]): StoredAgentConfig[] {
  return list.map(cloneConfig)
}

function config(id: string, name = id, command = 'agent'): StoredAgentConfig {
  return {
    id,
    configId: id,
    name,
    command,
    args: ['acp'],
    env: {}
  }
}

function renamed(base: StoredAgentConfig, name: string): StoredAgentConfig {
  return { ...cloneConfig(base), name }
}

interface PendingWrite {
  key: string
  value: unknown
  settled: boolean
  succeed: () => void
  fail: (error?: string) => void
}

let disk: StoredAgentConfig[] = []
let pendingWrites: PendingWrite[] = []
let writeLog: Array<{ key: string; value: unknown }> = []

function recordWrite(key: string, value: unknown): void {
  writeLog.push({
    key,
    value: Array.isArray(value) ? cloneList(value as StoredAgentConfig[]) : value
  })
}

function applyDiskWrite(key: string, value: unknown): void {
  if (key === PersistenceKeys.acpAgents && Array.isArray(value)) {
    disk = cloneList(value as StoredAgentConfig[])
  }
}

function installManualWrites(): void {
  mockPersistenceApi.write.mockImplementation(
    (
      key: string,
      value: unknown
    ): Promise<{ success: true } | { success: false; error: string }> => {
      recordWrite(key, value)
      let settle!: (result: { success: true } | { success: false; error: string }) => void
      const promise = new Promise<{ success: true } | { success: false; error: string }>(
        (resolve) => {
          settle = resolve
        }
      )
      const entry: PendingWrite = {
        key,
        value,
        settled: false,
        succeed: () => {
          if (entry.settled) return
          entry.settled = true
          applyDiskWrite(key, value)
          settle({ success: true })
        },
        fail: (error = 'disk full') => {
          if (entry.settled) return
          entry.settled = true
          settle({ success: false, error })
        }
      }
      pendingWrites.push(entry)
      return promise
    }
  )
}

function installWritePlan(outcomes: Array<'success' | 'fail'>, error = 'disk full'): void {
  let next = 0
  mockPersistenceApi.write.mockImplementation(
    async (
      key: string,
      value: unknown
    ): Promise<{ success: true } | { success: false; error: string }> => {
      recordWrite(key, value)
      const outcome = outcomes[next] ?? 'success'
      next += 1
      if (outcome === 'fail') return { success: false, error }
      applyDiskWrite(key, value)
      return { success: true }
    }
  )
}

function trackOperation<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined)
  return promise
}

function saveConfig(configToSave: StoredAgentConfig): Promise<void> {
  return trackOperation(useAcpStore.getState().saveAgentConfig(configToSave))
}

function deleteConfig(id: string): Promise<void> {
  return trackOperation(useAcpStore.getState().deleteAgentConfig(id))
}

function agentWrites(): Array<{ key: string; value: StoredAgentConfig[] }> {
  return writeLog
    .filter((entry) => entry.key === PersistenceKeys.acpAgents)
    .map((entry) => ({ key: entry.key, value: entry.value as StoredAgentConfig[] }))
}

function ids(list: readonly StoredAgentConfig[]): string[] {
  return list.map((entry) => entry.id)
}

async function flush(ms = 0): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function settleAllPending(): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    const unsettled = pendingWrites.filter((write) => !write.settled)
    for (const write of unsettled) write.succeed()
    await flush()
    if (unsettled.length === 0 && pendingWrites.every((write) => write.settled)) break
  }
}

describe('ACP config persistence write coordination', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(invoke as ReturnType<typeof vi.fn>).mockReset()
    _resetAcpTransportForTests(null)
    _resetDefiniteSpawnRejectionsForTesting()
    _resetAcpAuthForTesting()
    _resetCoalesceForTesting()
    _resetEphemeralSessionIdsForTesting()
    _resetHistorySeqWatermarksForTesting()
    _resetInFlightHistoryOpensForTesting()
    _resetInFlightPreparedForTesting()
    _resetLiveSwitchSourcesForTesting()
    _resetSessionIndexLoadGenerationForTesting()
    useAcpStore.setState(FRESH)
    useProjectStore.setState({ projects: [], activeProjectId: '' })
    rememberedAuthMethods.clear()

    disk = []
    pendingWrites = []
    writeLog = []
    mockPersistenceApi.read.mockReset()
    mockPersistenceApi.write.mockReset()
    mockPersistenceApi.writeDebounced.mockReset()
    mockPersistenceApi.delete.mockReset()
    mockPersistenceApi.watchShared.mockReset()
    mockListCatalog.mockReset()
    mockListCatalog.mockResolvedValue({ success: false, error: 'catalog unavailable' })
    mockPersistenceApi.read.mockImplementation(async (key: string) => {
      if (key === PersistenceKeys.acpAgents) {
        return { success: true, data: cloneList(disk) }
      }
      return { success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' }
    })
    mockPersistenceApi.writeDebounced.mockResolvedValue({ success: true })
    mockPersistenceApi.delete.mockResolvedValue({ success: true })
    mockPersistenceApi.watchShared.mockReturnValue(() => {})
    installManualWrites()
  })

  afterEach(async () => {
    await settleAllPending()
  })

  it('reproduces the old failure-rollback overwrite with the real store and actual failure contract', async () => {
    const original = config('a', 'Original')
    disk = [cloneConfig(original)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(original)] })
    installWritePlan(['fail', 'success'])

    const first = saveConfig(renamed(original, 'Edit 1'))
    const second = saveConfig(renamed(original, 'Edit 2'))
    const settled = await Promise.allSettled([first, second])

    expect(settled[0].status).toBe('rejected')
    if (settled[0].status === 'rejected') {
      expect(settled[0].reason).toBeInstanceOf(Error)
      expect((settled[0].reason as Error).message).toContain('disk full')
    }
    expect(settled[1].status).toBe('fulfilled')
    expect(useAcpStore.getState().agentConfigs).toEqual([renamed(original, 'Edit 2')])
    expect(disk).toEqual([renamed(original, 'Edit 2')])
  })

  it('serializes same-id saves: an earlier failure keeps the newer edit and next write excludes the failed change', async () => {
    const original = config('a', 'Original')
    const failedEdit: StoredAgentConfig = {
      ...renamed(original, 'Edit 1'),
      command: 'failed-agent',
      env: { FAILED_FLAG: 'x' }
    }
    const newestEdit = renamed(original, 'Edit 2')
    disk = [cloneConfig(original)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(original)] })

    const first = saveConfig(failedEdit)
    const second = saveConfig(newestEdit)

    expect(useAcpStore.getState().agentConfigs).toEqual([newestEdit])
    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value).toEqual([failedEdit])
    expect(useAcpStore.getState().agentConfigs.find((entry) => entry.id === 'a')?.command).toBe(
      'agent'
    )

    pendingWrites[0].fail('disk full')
    await flush()
    expect(pendingWrites).toHaveLength(2)
    expect(agentWrites()[1].value).toEqual([newestEdit])
    expect(agentWrites()[1].value[0].command).toBe('agent')
    expect(agentWrites()[1].value[0].env).toEqual({})
    expect(useAcpStore.getState().agentConfigs).toEqual([newestEdit])

    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(first).rejects.toThrow('disk full')
    await expect(second).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([newestEdit])
    expect(disk).toEqual([newestEdit])
  })

  it('rolls back only a failed newer save and keeps the earlier committed save', async () => {
    const original = config('a', 'Original')
    disk = [cloneConfig(original)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(original)] })

    const first = saveConfig(renamed(original, 'Edit 1'))
    const second = saveConfig(renamed(original, 'Edit 2'))

    pendingWrites[0].succeed()
    await flush()
    expect(disk).toEqual([renamed(original, 'Edit 1')])
    expect(pendingWrites).toHaveLength(2)

    pendingWrites[1].fail('disk full')
    await settleAllPending()
    await expect(first).resolves.toBeUndefined()
    await expect(second).rejects.toThrow('disk full')
    expect(useAcpStore.getState().agentConfigs).toEqual([renamed(original, 'Edit 1')])
    expect(disk).toEqual([renamed(original, 'Edit 1')])
  })

  it('different-id failure keeps other pending edits and never carries the failed config into the next write', async () => {
    const base = config('base', 'Base')
    const failed = config('b', 'Failed B')
    const other = config('c', 'Other C')
    disk = [cloneConfig(base)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })

    const first = saveConfig(failed)
    const second = saveConfig(other)

    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value).toEqual([base, failed])
    pendingWrites[0].fail('disk full')
    await flush()
    expect(agentWrites()).toHaveLength(2)
    expect(ids(agentWrites()[1].value)).toEqual(['base', 'c'])
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual(['base', 'c'])

    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(first).rejects.toThrow('disk full')
    await expect(second).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([base, other])
    expect(disk).toEqual([base, other])
  })

  it('different-id second failure keeps the committed first id and rolls back only the failed id', async () => {
    const base = config('base', 'Base')
    const firstConfig = config('b', 'B')
    const secondConfig = config('c', 'C')
    disk = [cloneConfig(base)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })

    const first = saveConfig(firstConfig)
    const second = saveConfig(secondConfig)

    pendingWrites[0].succeed()
    await flush()
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual(['base', 'b', 'c'])
    pendingWrites[1].fail('disk full')
    await settleAllPending()
    await expect(first).resolves.toBeUndefined()
    await expect(second).rejects.toThrow('disk full')
    expect(useAcpStore.getState().agentConfigs).toEqual([base, firstConfig])
    expect(disk).toEqual([base, firstConfig])
  })

  it('survives consecutive failures then retries a clean write', async () => {
    const base = config('base', 'Base')
    disk = [cloneConfig(base)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })

    const first = saveConfig(config('b', 'B'))
    pendingWrites[0].fail('first failed')
    await flush()
    const second = saveConfig(config('c', 'C'))
    pendingWrites[1].fail('second failed')
    await flush()

    await expect(first).rejects.toThrow('first failed')
    await expect(second).rejects.toThrow('second failed')
    expect(useAcpStore.getState().agentConfigs).toEqual([base])
    expect(disk).toEqual([base])

    const retry = saveConfig(config('d', 'D'))
    expect(agentWrites()).toHaveLength(3)
    expect(agentWrites()[2].value.map((entry) => entry.id)).toEqual(['base', 'd'])
    pendingWrites[2].succeed()
    await settleAllPending()
    await expect(retry).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual(['base', 'd'])
    expect(disk.map((entry) => entry.id)).toEqual(['base', 'd'])
  })

  it('overlapping delete after a failed save still deletes and does not lose other ids', async () => {
    const a = config('a', 'A')
    const b = config('b', 'B')
    disk = [cloneConfig(a), cloneConfig(b)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a), cloneConfig(b)] })

    const save = saveConfig(renamed(a, 'A edited'))
    const remove = deleteConfig('b')
    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value).toEqual([renamed(a, 'A edited'), b])

    pendingWrites[0].fail('disk full')
    await flush()
    expect(agentWrites()).toHaveLength(2)
    expect(agentWrites()[1].value).toEqual([a])
    expect(useAcpStore.getState().agentConfigs).toEqual([a])

    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(save).rejects.toThrow('disk full')
    await expect(remove).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([a])
    expect(disk).toEqual([a])
  })

  it('a failed delete restores the deleted config and preserves a later pending save', async () => {
    const a = config('a', 'A')
    const b = config('b', 'B')
    const bNew = config('b', 'B new')
    disk = [cloneConfig(a), cloneConfig(b)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a), cloneConfig(b)] })

    const remove = deleteConfig('a')
    const save = saveConfig(bNew)
    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value).toEqual([b])

    pendingWrites[0].fail('delete failed')
    await flush()
    expect(agentWrites()).toHaveLength(2)
    expect(agentWrites()[1].value).toEqual([a, bNew])
    expect(useAcpStore.getState().agentConfigs).toEqual([a, bNew])

    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(remove).rejects.toThrow('delete failed')
    await expect(save).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([a, bNew])
    expect(disk).toEqual([a, bNew])
  })

  it('a successful delete stays deleted when a later save fails, and a failed recreate does not resurrect it', async () => {
    const a = config('a', 'A')
    const b = config('b', 'B')
    const bNew = config('b', 'B new')
    disk = [cloneConfig(a), cloneConfig(b)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a), cloneConfig(b)] })

    const remove = deleteConfig('a')
    const save = saveConfig(bNew)
    pendingWrites[0].succeed()
    await flush()
    expect(agentWrites()[1].value).toEqual([bNew])
    pendingWrites[1].fail('save failed')
    await settleAllPending()
    await expect(remove).resolves.toBeUndefined()
    await expect(save).rejects.toThrow('save failed')
    expect(useAcpStore.getState().agentConfigs).toEqual([b])
    expect(disk).toEqual([b])
  })

  it('overlapping delete and recreate of the same id: failed delete still applies recreate; successful delete + failed recreate stays deleted', async () => {
    const a = config('a', 'A')
    const aNew = config('a', 'A new')
    disk = [cloneConfig(a)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a)] })

    const remove = deleteConfig('a')
    const recreate = saveConfig(aNew)
    pendingWrites[0].fail('delete failed')
    await flush()
    expect(agentWrites()[1].value).toEqual([aNew])
    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(remove).rejects.toThrow('delete failed')
    await expect(recreate).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([aNew])
    expect(disk).toEqual([aNew])

    writeLog = []
    disk = [cloneConfig(a)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a)] })
    pendingWrites = []
    installManualWrites()
    const remove2 = deleteConfig('a')
    const recreate2 = saveConfig(aNew)
    pendingWrites[0].succeed()
    await flush()
    expect(agentWrites()[1].value).toEqual([aNew])
    pendingWrites[1].fail('recreate failed')
    await settleAllPending()
    await expect(remove2).resolves.toBeUndefined()
    await expect(recreate2).rejects.toThrow('recreate failed')
    expect(useAcpStore.getState().agentConfigs).toEqual([])
    expect(disk).toEqual([])
  })

  it('invalidates options cache only after a successful identity change and not on failure', async () => {
    const a = config('a', 'A')
    const cache = {
      a: {
        models: null,
        modes: null,
        configOptions: [],
        updatedAt: 1
      }
    }
    useAcpStore.setState({ agentConfigs: [cloneConfig(a)], agentOptionsCache: cache })

    const nameOnly = saveConfig(renamed(a, 'A renamed'))
    pendingWrites[0].succeed()
    await settleAllPending()
    await expect(nameOnly).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentOptionsCache.a).toBeDefined()

    const failedIdentity: StoredAgentConfig = { ...cloneConfig(a), command: 'other-agent' }
    const failed = saveConfig(failedIdentity)
    pendingWrites[1].fail('disk full')
    await settleAllPending()
    await expect(failed).rejects.toThrow('disk full')
    expect(useAcpStore.getState().agentOptionsCache.a).toBeDefined()

    const changedIdentity: StoredAgentConfig = { ...cloneConfig(a), args: ['acp', '--new'] }
    const ok = saveConfig(changedIdentity)
    pendingWrites[2].succeed()
    await settleAllPending()
    await expect(ok).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentOptionsCache.a).toBeUndefined()
  })

  it('delete failure restores config and keeps cache/prepared/live state; delete success cleans all of it', async () => {
    const a = config('a', 'A')
    const key = prepareChatKey('a', '/work', undefined)
    const reuseKey = agentReuseKey('a', '/work')
    rememberedAuthMethods.set('a', 'oauth')
    ;(invoke as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    useAcpStore.setState({
      agentConfigs: [cloneConfig(a)],
      agentOptionsCache: { a: { models: null, modes: null, configOptions: [], updatedAt: 1 } },
      preparedSessions: { [key]: 'sess-a' },
      configToLiveAgent: { [reuseKey]: 'agent-a' },
      agents: { 'agent-a': { id: 'agent-a', capabilities: null } },
      agentStatus: { 'agent-a': 'connected' }
    })

    const failed = deleteConfig('a')
    pendingWrites[0].fail('disk full')
    await settleAllPending()
    await expect(failed).rejects.toThrow('disk full')
    expect(useAcpStore.getState().agentConfigs).toEqual([a])
    expect(useAcpStore.getState().agentOptionsCache.a).toBeDefined()
    expect(useAcpStore.getState().preparedSessions[key]).toBe('sess-a')
    expect(useAcpStore.getState().configToLiveAgent[reuseKey]).toBe('agent-a')
    expect(rememberedAuthMethods.get('a')).toBe('oauth')
    expect(invoke).not.toHaveBeenCalledWith('acp_kill_agent', { agentId: 'agent-a' })

    const ok = deleteConfig('a')
    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(ok).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([])
    expect(useAcpStore.getState().agentOptionsCache.a).toBeUndefined()
    expect(useAcpStore.getState().preparedSessions[key]).toBeUndefined()
    expect(useAcpStore.getState().configToLiveAgent[reuseKey]).toBeUndefined()
    expect(rememberedAuthMethods.get('a')).toBeUndefined()
    expect(invoke).toHaveBeenCalledWith('acp_kill_agent', { agentId: 'agent-a' })
  })

  it('concurrent prewarmAgent calls for the same config still spawn only once', async () => {
    const a = config('a', 'A')
    useAcpStore.setState({ agentConfigs: [cloneConfig(a)] })
    ;(invoke as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      agentId: 'agent-warm',
      capabilities: {},
      authMethods: []
    })
    await Promise.all([
      useAcpStore.getState().prewarmAgent('a', '/work'),
      useAcpStore.getState().prewarmAgent('a', '/work')
    ])
    const spawns = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call) => call[0] === 'acp_spawn_agent'
    )
    expect(spawns).toHaveLength(1)
  })

  it('loadAgentConfigs legacy cleanup writes through the queue without clobbering a concurrent save or resurrecting dropped ids', async () => {
    const legacy: StoredAgentConfig = {
      id: 'custom-legacy',
      configId: 'custom-legacy',
      name: 'Legacy',
      command: 'cmdc',
      args: ['acp'],
      env: {}
    }
    const other = config('other', 'Other')
    const added = config('added', 'Added while cleanup pending')
    disk = [cloneConfig(legacy), cloneConfig(other)]

    const load = useAcpStore.getState().loadAgentConfigs()
    await flush()
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual(['other'])
    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value.map((entry) => entry.id)).toEqual(['other'])

    const save = saveConfig(added)
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual(['other', 'added'])
    expect(pendingWrites).toHaveLength(1)

    pendingWrites[0].succeed()
    await flush()
    expect(agentWrites()[1].value.map((entry) => entry.id)).toEqual(['other', 'added'])
    pendingWrites[1].succeed()
    await settleAllPending()
    await load
    await save
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual(['other', 'added'])
    expect(disk.map((entry) => entry.id)).toEqual(['other', 'added'])
  })

  it('loadAgentConfigs legacy cleanup failure rolls back the failed cleanup and does not carry it into the next write', async () => {
    const legacy: StoredAgentConfig = {
      id: 'custom-legacy',
      configId: 'custom-legacy',
      name: 'Legacy',
      command: 'cmdc',
      args: ['acp'],
      env: {}
    }
    const other = config('other', 'Other')
    const added = config('added', 'Added while cleanup pending')
    disk = [cloneConfig(legacy), cloneConfig(other)]

    const load = useAcpStore.getState().loadAgentConfigs()
    await flush()
    expect(pendingWrites).toHaveLength(1)
    const save = saveConfig(added)
    pendingWrites[0].fail('disk full')
    await flush()
    expect(agentWrites()[1].value.map((entry) => entry.id)).toEqual([
      'custom-legacy',
      'other',
      'added'
    ])
    pendingWrites[1].succeed()
    await settleAllPending()
    await load
    await save
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual([
      'custom-legacy',
      'other',
      'added'
    ])
    expect(disk.map((entry) => entry.id)).toEqual(['custom-legacy', 'other', 'added'])
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'acp.loadAgentConfigs',
        message: expect.stringContaining('Command Code')
      })
    )
  })

  it('loadAgentConfigs Codex migration writeback is queued, preserves later saves, and drops failed migration changes on error', async () => {
    const retired: StoredAgentConfig = {
      id: 'acp-registry:codex-acp',
      configId: 'acp-registry:codex-acp',
      name: 'Codex',
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
      env: {}
    }
    const other = config('other', 'Other')
    const added = config('added', 'Added during migration')
    disk = [cloneConfig(retired), cloneConfig(other)]

    const load = useAcpStore.getState().loadAgentConfigs()
    await flush()
    await flush()
    expect(pendingWrites).toHaveLength(1)
    const firstPayload = agentWrites()[0].value
    expect(firstPayload[0].args).not.toContain('@zed-industries/codex-acp')
    expect(firstPayload[0].args).toContain('@agentclientprotocol/codex-acp@1.12.0')

    const save = saveConfig(added)
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'added'
    ])
    pendingWrites[0].succeed()
    await flush()
    expect(agentWrites()[1].value.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'added'
    ])
    pendingWrites[1].succeed()
    await settleAllPending()
    await load
    await save
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'added'
    ])
    expect(disk[0].args).toContain('@agentclientprotocol/codex-acp@1.12.0')
    expect(disk.map((entry) => entry.id)).toEqual(['acp-registry:codex-acp', 'other', 'added'])

    // Failure path: failed migration args must not be carried into the next write.
    writeLog = []
    pendingWrites = []
    installManualWrites()
    disk = [cloneConfig(retired), cloneConfig(other)]
    useAcpStore.setState({ agentConfigs: [] })
    const failedLoad = useAcpStore.getState().loadAgentConfigs()
    await flush()
    await flush()
    expect(pendingWrites).toHaveLength(1)
    const save2 = saveConfig(added)
    pendingWrites[0].fail('disk full')
    await flush()
    expect(agentWrites()[1].value.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'added'
    ])
    expect(agentWrites()[1].value[0].args).toContain('@zed-industries/codex-acp')
    pendingWrites[1].succeed()
    await settleAllPending()
    await failedLoad
    await save2
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'added'
    ])
    expect(useAcpStore.getState().agentConfigs[0].args).toContain('@zed-industries/codex-acp')
    expect(disk.map((entry) => entry.id)).toEqual(['acp-registry:codex-acp', 'other', 'added'])
    expect(disk[0].args).toContain('@zed-industries/codex-acp')
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'acp.loadAgentConfigs',
        message: expect.stringContaining('Codex')
      })
    )
  })

  it('overlapping save then delete of the same id orders correctly across success and failure', async () => {
    const a = config('a', 'A')
    const edited = renamed(a, 'A edited')
    disk = [cloneConfig(a)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a)] })

    const save = saveConfig(edited)
    const remove = deleteConfig('a')
    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value).toEqual([edited])
    pendingWrites[0].fail('save failed')
    await flush()
    expect(agentWrites()[1].value).toEqual([])
    expect(useAcpStore.getState().agentConfigs).toEqual([])
    pendingWrites[1].succeed()
    await settleAllPending()
    await expect(save).rejects.toThrow('save failed')
    await expect(remove).resolves.toBeUndefined()
    expect(useAcpStore.getState().agentConfigs).toEqual([])
    expect(disk).toEqual([])

    writeLog = []
    pendingWrites = []
    installManualWrites()
    disk = [cloneConfig(a)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(a)] })
    const save2 = saveConfig(edited)
    const remove2 = deleteConfig('a')
    pendingWrites[0].succeed()
    await flush()
    expect(agentWrites()[1].value).toEqual([])
    pendingWrites[1].fail('delete failed')
    await settleAllPending()
    await expect(save2).resolves.toBeUndefined()
    await expect(remove2).rejects.toThrow('delete failed')
    expect(useAcpStore.getState().agentConfigs).toEqual([edited])
    expect(disk).toEqual([edited])
  })

  it('loadAgentConfigs Codex migration fresh re-read keeps an id another device persisted during migration', async () => {
    const retired: StoredAgentConfig = {
      id: 'acp-registry:codex-acp',
      configId: 'acp-registry:codex-acp',
      name: 'Codex',
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
      env: {}
    }
    const other = config('other', 'Other')
    const remote = config('remote', 'Remote Added')
    let acpReads = 0
    mockPersistenceApi.read.mockImplementation(async (key: string) => {
      if (key === PersistenceKeys.acpAgents) {
        acpReads += 1
        return {
          success: true,
          data: cloneList(acpReads === 1 ? [retired, other] : [retired, other, remote])
        }
      }
      return { success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' }
    })
    disk = [cloneConfig(retired), cloneConfig(other)]
    useAcpStore.setState({ agentConfigs: [] })

    const load = useAcpStore.getState().loadAgentConfigs()
    await flush()
    await flush()
    expect(pendingWrites).toHaveLength(1)
    expect(agentWrites()[0].value.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'remote'
    ])
    expect(agentWrites()[0].value[0].args).toContain('@agentclientprotocol/codex-acp@1.12.0')
    pendingWrites[0].succeed()
    await settleAllPending()
    await load
    expect(useAcpStore.getState().agentConfigs.map((entry) => entry.id)).toEqual([
      'acp-registry:codex-acp',
      'other',
      'remote'
    ])
    expect(disk.map((entry) => entry.id)).toEqual(['acp-registry:codex-acp', 'other', 'remote'])
  })

  it('same-stack loadAgentConfigs then save keeps the successful new value when the stale read resolves late', async () => {
    const old = config('a', 'Old')
    const fresh = config('a', 'New')
    disk = [cloneConfig(old)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(old)] })
    let acpReads = 0
    let releaseRead: (() => void) | null = null
    mockPersistenceApi.read.mockImplementation((key: string) => {
      if (key === PersistenceKeys.acpAgents) {
        acpReads += 1
        if (acpReads === 1) {
          const snapshot = cloneList(disk)
          return new Promise((resolve) => {
            releaseRead = () => resolve({ success: true, data: snapshot })
          })
        }
        return Promise.resolve({ success: true, data: cloneList(disk) })
      }
      return Promise.resolve({ success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' })
    })

    const load = useAcpStore.getState().loadAgentConfigs()
    const save = saveConfig(fresh)
    expect(pendingWrites).toHaveLength(1)

    await flush()
    pendingWrites[0].succeed()
    await flush()
    expect(releaseRead).not.toBeNull()
    releaseRead?.()
    await flush()
    await load
    await save

    expect(useAcpStore.getState().agentConfigs).toEqual([
      { ...cloneConfig(fresh), allowTerminal: false, icon: undefined }
    ])
    expect(disk).toEqual([fresh])
  })

  it('post-commit cache invalidation throwing does not shift or swallow the next queued write', async () => {
    const a = config('a', 'A')
    const changedA: StoredAgentConfig = { ...cloneConfig(a), args: ['acp', '--changed'] }
    const b = config('b', 'B')
    disk = [cloneConfig(a)]
    useAcpStore.setState({
      agentConfigs: [cloneConfig(a)],
      agentOptionsCache: {
        a: { models: null, modes: null, configOptions: [], updatedAt: 1 }
      }
    })
    let threw = false
    const unsubscribe = useAcpStore.subscribe((state, previous) => {
      if (!threw && state.agentOptionsCache !== previous.agentOptionsCache) {
        threw = true
        throw new Error('subscriber boom')
      }
    })
    try {
      const first = saveConfig(changedA)
      const second = saveConfig(b)
      expect(pendingWrites).toHaveLength(1)

      pendingWrites[0].succeed()
      await flush()
      expect(threw).toBe(true)
      expect(pendingWrites).toHaveLength(2)
      expect(agentWrites()[1].value.map((entry) => entry.id)).toEqual(['a', 'b'])

      pendingWrites[1].succeed()
      await settleAllPending()
      await expect(first).resolves.toBeUndefined()
      await expect(second).resolves.toBeUndefined()
      expect(useAcpStore.getState().agentConfigs).toEqual([changedA, b])
      expect(disk).toEqual([changedA, b])
      expect(useAcpStore.getState().agentOptionsCache.a).toBeUndefined()
    } finally {
      unsubscribe()
    }
  })

  it('keeps real useAcpStore and real useResolvedSupportedAcpAgents hook state in step across failed and successful writes', async () => {
    const original: StoredAgentConfig = {
      id: 'acp-registry:alpha',
      configId: 'acp-registry:alpha',
      templateId: 'alpha',
      name: 'Alpha Old',
      command: 'npx',
      args: ['-y', 'alpha@1.0.0'],
      env: {}
    }
    const renamedHook: StoredAgentConfig = { ...cloneConfig(original), name: 'Alpha Renamed' }
    disk = [cloneConfig(original)]
    useAcpStore.setState({ agentConfigs: [cloneConfig(original)] })
    mockListCatalog.mockResolvedValue({
      success: true,
      data: {
        host: {
          os: 'windows',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: true, node: true, bun: true, python3: true }
        },
        agents: [
          {
            id: 'alpha',
            name: 'Alpha',
            version: '1.0.0',
            description: 'Alpha agent',
            source: 'bundled',
            distribution: { npx: { package: 'alpha@1.0.0' } },
            runtimeRequirements: ['npx'],
            status: 'ready',
            platformTargets: []
          }
        ]
      }
    })

    const { result } = renderHook(() => {
      const configs = useAcpStore((s) => s.agentConfigs)
      const entries = useResolvedSupportedAcpAgents(configs)
      return { configs, entries }
    })
    await waitFor(() => {
      expect(result.current.entries.some((entry) => entry.id === 'alpha')).toBe(true)
    })
    expect(result.current.entries.find((entry) => entry.id === 'alpha')?.config?.name).toBe(
      'Alpha Old'
    )

    let failed!: Promise<void>
    await act(async () => {
      failed = saveConfig(renamedHook)
    })
    await waitFor(() => {
      expect(result.current.entries.find((entry) => entry.id === 'alpha')?.config?.name).toBe(
        'Alpha Renamed'
      )
    })
    await act(async () => {
      pendingWrites[0].fail('disk full')
      await flush()
    })
    await expect(failed).rejects.toThrow('disk full')
    await waitFor(() => {
      expect(result.current.configs).toEqual([original])
      expect(result.current.entries.find((entry) => entry.id === 'alpha')?.config?.name).toBe(
        'Alpha Old'
      )
    })

    let ok!: Promise<void>
    await act(async () => {
      ok = saveConfig(renamedHook)
    })
    await waitFor(() => {
      expect(result.current.entries.find((entry) => entry.id === 'alpha')?.config?.name).toBe(
        'Alpha Renamed'
      )
    })
    await act(async () => {
      pendingWrites[1].succeed()
      await flush()
    })
    await expect(ok).resolves.toBeUndefined()
    await waitFor(() => {
      expect(result.current.configs).toEqual([renamedHook])
      expect(result.current.entries.find((entry) => entry.id === 'alpha')?.config?.name).toBe(
        'Alpha Renamed'
      )
    })
  })
})
