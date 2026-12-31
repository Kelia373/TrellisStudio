import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelPool } from '@/lib/model-pools-api'
import { useAcpStore } from '@/stores/acp-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'

const api = vi.hoisted(() => ({
  recordRoutingFailure: vi.fn(),
  setSessionActiveBinding: vi.fn(async (_id: string, binding: unknown) => ({
    ok: true,
    data: binding
  })),
  getSessionActiveBinding: vi.fn(async () => ({ ok: true, data: null })),
  pauseProviderCooldown: vi.fn(),
  resumeProviderCooldown: vi.fn(),
  resumePoolCooldown: vi.fn(),
  listProviderCooldowns: vi.fn(async () => ({ ok: true, data: [] })),
  listModelPools: vi.fn(async () => ({ ok: true, data: [] }))
}))

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    recordRoutingFailure: (...args: unknown[]) => api.recordRoutingFailure(...args),
    setSessionActiveBinding: (...args: unknown[]) => api.setSessionActiveBinding(...args),
    getSessionActiveBinding: (...args: unknown[]) => api.getSessionActiveBinding(...args),
    pauseProviderCooldown: (...args: unknown[]) => api.pauseProviderCooldown(...args),
    resumeProviderCooldown: (...args: unknown[]) => api.resumeProviderCooldown(...args),
    resumePoolCooldown: (...args: unknown[]) => api.resumePoolCooldown(...args),
    listProviderCooldowns: (...args: unknown[]) => api.listProviderCooldowns(...args),
    listModelPools: (...args: unknown[]) => api.listModelPools(...args)
  }
})

import {
  _resetPoolRetryStateForTests,
  clearPoolCooldownsAndRetry,
  confirmPendingPoolSwitch,
  togglePoolAccountPaused
} from './pool-routing-actions'

const pool: ModelPool = {
  id: 'pool_1',
  name: '主力通道',
  entries: [
    {
      id: 's1',
      accountId: 'provider:alpha',
      agentId: 'opencode',
      modelId: 'deepseek',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 's2',
      accountId: 'provider:beta',
      agentId: 'opencode',
      modelId: 'deepseek',
      enabled: true,
      requireConfirm: true
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

const pickModel = vi.fn(async () => {})
const setConfigOption = vi.fn(async () => {})
const sendPromptBlocks = vi.fn(async () => {})

function seed() {
  useAcpStore.setState({
    configToLiveAgent: {},
    sessionIndex: [{ id: 's1', agentConfigId: 'opencode' } as never],
    sessions: {
      s1: {
        id: 's1',
        agentId: 'live-1',
        cwd: 'C:/bots/dev',
        projectId: '__unassigned__',
        status: 'active',
        botSlug: 'dev',
        botHome: true,
        models: {
          currentModelId: 'deepseek',
          availableModels: [{ modelId: 'deepseek', name: 'DeepSeek' }]
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'deepseek',
            options: [{ value: 'deepseek', name: 'DeepSeek' }]
          }
        ],
        lastError: null
      } as never
    },
    messages: { s1: [] },
    pickModel: pickModel as never,
    setConfigOption: setConfigOption as never,
    sendPromptBlocks: sendPromptBlocks as never
  })
  useModelPoolsStore.setState({
    pools: [
      {
        id: 'auto',
        name: '自动路由',
        entries: [],
        retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 },
        builtIn: true
      },
      pool
    ],
    cooldowns: {
      'provider:alpha': {
        accountKey: 'provider:alpha',
        status: 'cooldown',
        untilTs: Date.now() + 60_000,
        updatedAt: 1
      },
      'provider:beta': {
        accountKey: 'provider:beta',
        status: 'paused',
        reason: 'manual',
        updatedAt: 1
      }
    },
    loaded: true,
    loading: false,
    error: null
  })
  useSessionBindingsStore.setState({
    bindings: {
      s1: {
        accountId: 'provider:alpha',
        agentId: 'opencode',
        modelId: 'deepseek',
        poolId: 'pool_1'
      }
    },
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
  useQuotaStore.setState({
    availability: {
      snapshot: {
        generatedAt: 1,
        accounts: [
          {
            accountKey: 'provider:alpha',
            accountId: 'alpha',
            provider: 'api',
            agentId: 'opencode',
            displayName: 'Alpha',
            status: 'signed_in',
            isDefault: false,
            canCreateSession: true,
            canRoute: true,
            models: ['deepseek'],
            legacyAccountKeys: []
          }
        ],
        currentAccounts: {}
      },
      loaded: true,
      loading: false,
      error: null
    }
  } as never)
}

beforeEach(() => {
  seed()
  vi.clearAllMocks()
  _resetPoolRetryStateForTests()
  api.resumeProviderCooldown.mockImplementation(async (accountKey: string) => ({
    ok: true,
    data: { accountKey, status: 'active', updatedAt: 2 }
  }))
  api.resumePoolCooldown.mockImplementation(async (accountKey: string) => ({
    ok: true,
    data: { accountKey, status: 'active', updatedAt: 2 }
  }))
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('Item #239 pool cooldown boundaries', () => {
  it('pool recovery resumes automatic cooldowns only and never a manually paused account', async () => {
    // The host just paused alpha manually after this stale snapshot: the
    // dedicated resume-cooldown call leaves it paused.
    api.resumePoolCooldown.mockImplementationOnce(async (accountKey: string) => ({
      ok: true,
      data: { accountKey, status: 'paused', reason: 'manual', updatedAt: 3 }
    }))
    const ok = await clearPoolCooldownsAndRetry('s1')
    expect(ok).toBe(false)
    expect(api.resumePoolCooldown).toHaveBeenCalledTimes(1)
    expect(api.resumePoolCooldown).toHaveBeenCalledWith('provider:alpha')
    expect(api.resumePoolCooldown).not.toHaveBeenCalledWith('provider:beta')
    expect(api.resumeProviderCooldown).not.toHaveBeenCalled()
    expect(useModelPoolsStore.getState().cooldowns['provider:alpha']?.status).toBe('paused')
    expect(useModelPoolsStore.getState().cooldowns['provider:beta']?.status).toBe('paused')
  })

  it('revalidates the target account before confirming a gated switch', async () => {
    useQuotaStore.setState({
      availability: {
        snapshot: {
          generatedAt: 1,
          accounts: [
            {
              accountKey: 'provider:beta',
              accountId: 'beta',
              provider: 'api',
              agentId: 'opencode',
              displayName: 'Beta',
              status: 'signed_out',
              isDefault: false,
              canCreateSession: false,
              canRoute: false,
              models: ['deepseek'],
              unavailableReason: 'Beta is signed out',
              legacyAccountKeys: []
            }
          ],
          currentAccounts: {}
        },
        loaded: true,
        loading: false,
        error: null
      }
    } as never)
    useSessionBindingsStore.setState({
      pendingConfirms: {
        s1: {
          sessionId: 's1',
          fromLabel: '主力通道',
          slot: pool.entries[1],
          reason: 'quota'
        }
      }
    })
    const ok = await confirmPendingPoolSwitch('s1')
    expect(ok).toBe(false)
    expect(useSessionBindingsStore.getState().pendingConfirms.s1).toBeUndefined()
    expect(useSessionBindingsStore.getState().exhausted.s1?.message).toContain('目标账号已不可用')
    expect(pickModel).not.toHaveBeenCalled()
    expect(useSessionBindingsStore.getState().bindings.s1).toMatchObject({
      accountId: 'provider:alpha',
      modelId: 'deepseek'
    })
  })

  it('returns a real failure from toggle pause/resume so the UI cannot claim success', async () => {
    api.pauseProviderCooldown.mockResolvedValue({ ok: false, message: 'host refused' })
    const ok = await togglePoolAccountPaused('provider:alpha', true)
    expect(ok).toBe(false)
    expect(useModelPoolsStore.getState().cooldowns['provider:alpha']?.status).toBe('cooldown')
  })
})
