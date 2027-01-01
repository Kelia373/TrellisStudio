/**
 * Item #263 read-model lifecycle: the model-catalog probe is a temporary
 * prepared session owned by the selector, released as soon as the catalog
 * result lands (or the tab/agent changes / unmounts), while the model list
 * stays available from the options cache. Real store + real hook/component;
 * only the Tauri IPC boundary is scripted.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { host } = vi.hoisted(() => ({
  host: {
    invoke: vi.fn(),
    calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
    spawnCounter: 0,
    sessionCounter: 0,
    holdNextSession: null as null | {
      promise: Promise<unknown>
      resolve: (value: unknown) => void
    }
  }
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => host.invoke(command, args)
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() }
}))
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
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
    })
  }
}))

import {
  resetModelCatalogProbesForTests,
  resetPersistedCatalogsForTests,
  useOtherAgentCatalog
} from '@/components/chat/agent-model-selector/use-model-catalog'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import { _resetInFlightPreparedForTesting, prepareChatKey, useAcpStore } from '@/stores/acp-store'
import { _resetComposerSessionsForTesting } from '@/stores/acp-store/composer-options'
import { FRESH, flushTurnEnd } from '@/stores/acp-store/testkit'

const CONFIG_A = {
  id: 'cfg-a',
  name: 'Agent A',
  command: 'agent-a',
  args: [],
  env: {}
}
const CONFIG_B = {
  id: 'cfg-b',
  name: 'Agent B',
  command: 'agent-b',
  args: [],
  env: {}
}

function callsOf(command: string) {
  return host.calls.filter((call) => call.command === command)
}

function sessionWithModels(sessionId: string, agentId: string) {
  return {
    sessionId,
    agentId,
    modes: null,
    models: null,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'm1',
        options: [
          { value: 'm1', name: 'Model 1' },
          { value: 'm2', name: 'Model 2' }
        ]
      }
    ]
  }
}

function installHost(): void {
  host.calls = []
  host.spawnCounter = 0
  host.sessionCounter = 0
  host.holdNextSession = null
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
        const sessionId = `sess-${++host.sessionCounter}`
        const result = sessionWithModels(sessionId, `agent-${host.spawnCounter}`)
        if (host.holdNextSession) {
          const held = host.holdNextSession
          host.holdNextSession = null
          held.promise.catch(() => undefined)
          return held.promise
        }
        return result
      }
      case 'acp_dispose_ephemeral_session':
      case 'acp_close_session':
      case 'acp_kill_agent':
      case 'acp_promote_session':
        return null
      default:
        return null
    }
  })
}

function CatalogProbe({ configId }: { configId: string }) {
  const { catalog } = useOtherAgentCatalog({ cwd: '/work', projectId: 'p1' }, configId, true)
  return (
    <div data-testid="catalog">
      {catalog?.options.map((option) => option.value).join(',') ?? 'loading'}
    </div>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  host.invoke.mockReset()
  _resetAcpTransportForTests(null)
  _resetInFlightPreparedForTesting()
  _resetComposerSessionsForTesting()
  resetPersistedCatalogsForTests()
  resetModelCatalogProbesForTests()
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [CONFIG_A, CONFIG_B]
  })
  installHost()
})

afterEach(() => {
  cleanup()
})

describe('Item #263 model-catalog probe lifecycle', () => {
  it('releases the temporary prepared probe after its catalog lands while keeping the models', async () => {
    render(<CatalogProbe configId={CONFIG_A.id} />)

    await waitFor(() => expect(screen.getByTestId('catalog')).toHaveTextContent('m1,m2'), {
      timeout: 3000
    })
    const key = prepareChatKey(CONFIG_A.id, '/work', undefined)
    await waitFor(
      () => {
        expect(
          callsOf('acp_dispose_ephemeral_session').some(
            (call) => (call.args as { sessionId?: string } | undefined)?.sessionId === 'sess-1'
          )
        ).toBe(true)
      },
      { timeout: 3000 }
    )
    await flushTurnEnd()
    expect(useAcpStore.getState().preparedSessions[key]).toBeUndefined()
    expect(useAcpStore.getState().sessions['sess-1']).toBeUndefined()
    // The catalog stays readable from the options cache after the probe is gone.
    expect(
      useAcpStore.getState().agentOptionsCache[CONFIG_A.id]?.configOptions[0]?.options?.length
    ).toBe(2)
    expect(screen.getByTestId('catalog')).toHaveTextContent('m1,m2')
  })

  it('cancels an in-flight probe when the agent tab changes and reaps the late session', async () => {
    let resolveHeld!: (value: unknown) => void
    const heldPromise = new Promise<unknown>((resolve) => {
      resolveHeld = resolve
    })
    host.holdNextSession = { promise: heldPromise, resolve: resolveHeld }

    const { rerender } = render(<CatalogProbe configId={CONFIG_A.id} />)
    await waitFor(() => expect(callsOf('acp_new_session')).toHaveLength(1), { timeout: 3000 })

    // Switching the tab before the probe landed releases its in-flight owner.
    rerender(<CatalogProbe configId={CONFIG_B.id} />)
    await waitFor(() => expect(callsOf('acp_new_session')).toHaveLength(2), { timeout: 3000 })
    await waitFor(() => expect(screen.getByTestId('catalog')).toHaveTextContent('m1,m2'), {
      timeout: 3000
    })

    // The first probe's session lands late: it is reaped, never published.
    resolveHeld(sessionWithModels('sess-stale-a', 'agent-1'))
    await waitFor(
      () => {
        expect(
          callsOf('acp_dispose_ephemeral_session').some(
            (call) =>
              (call.args as { sessionId?: string } | undefined)?.sessionId === 'sess-stale-a'
          )
        ).toBe(true)
      },
      { timeout: 3000 }
    )
    await flushTurnEnd()
    expect(useAcpStore.getState().sessions['sess-stale-a']).toBeUndefined()
    expect(
      useAcpStore.getState().preparedSessions[prepareChatKey(CONFIG_A.id, '/work', undefined)]
    ).toBeUndefined()
  })

  it('releases an owned in-flight probe on unmount', async () => {
    let resolveHeld!: (value: unknown) => void
    const heldPromise = new Promise<unknown>((resolve) => {
      resolveHeld = resolve
    })
    host.holdNextSession = { promise: heldPromise, resolve: resolveHeld }

    const { unmount } = render(<CatalogProbe configId={CONFIG_A.id} />)
    await waitFor(() => expect(callsOf('acp_new_session')).toHaveLength(1), { timeout: 3000 })
    unmount()
    resolveHeld(sessionWithModels('sess-unmount', 'agent-1'))
    await waitFor(
      () => {
        expect(
          callsOf('acp_dispose_ephemeral_session').some(
            (call) =>
              (call.args as { sessionId?: string } | undefined)?.sessionId === 'sess-unmount'
          )
        ).toBe(true)
      },
      { timeout: 3000 }
    )
    expect(useAcpStore.getState().sessions['sess-unmount']).toBeUndefined()
  })
})
