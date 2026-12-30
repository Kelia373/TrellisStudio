import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FailurePlan, ModelPool } from '@/lib/model-pools-api'
import { useAcpStore } from '@/stores/acp-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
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
    listProviderCooldowns: (...args: unknown[]) => api.listProviderCooldowns(...args),
    listModelPools: (...args: unknown[]) => api.listModelPools(...args)
  }
})

const getDiffStat = vi.hoisted(() =>
  vi.fn(async () => ({
    added: 3,
    removed: 1,
    files: [{ path: 'src/a.ts', added: 3, removed: 1, status: 'M' }]
  }))
)
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, gitApi: { ...actual.gitApi, getDiffStat } }
})

import {
  _resetPoolRetryStateForTests,
  handlePoolTurnFailure,
  hotSwitchSession
} from './pool-routing-actions'

const pool: ModelPool = {
  id: 'pool_1',
  name: '主力通道',
  entries: [
    {
      id: 's1',
      accountId: 'a',
      agentId: 'opencode',
      modelId: 'm1',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 's2',
      accountId: 'b',
      agentId: 'codex',
      modelId: 'm2',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: true
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

const pickModel = vi.fn(async () => {})
const setConfigOption = vi.fn(async () => {})
const switchAgent = vi.fn(async () => 's2' as string | null)

function seedSession() {
  useAcpStore.setState({
    configToLiveAgent: {},
    sessionIndex: [{ id: 's1', agentConfigId: 'opencode' } as never],
    sessions: {
      s1: {
        id: 's1',
        agentId: 'live-1',
        cwd: '/tmp/worktree',
        projectId: 'p1',
        status: 'active',
        worktreePath: '/tmp/worktree',
        worktreeBranch: 'feat/x',
        botSlug: 'dev',
        lastError: 'boom',
        models: {
          currentModelId: 'm1',
          availableModels: [{ modelId: 'm1', name: 'Model 1' }]
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'm1',
            options: [{ value: 'm1', name: 'Model 1' }]
          },
          {
            id: 'thought_level',
            name: 'Effort',
            type: 'select',
            category: 'thought_level',
            currentValue: 'low',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' }
            ]
          }
        ]
      } as never
    },
    messages: {
      s1: [
        {
          id: 'm1',
          role: 'user',
          blocks: [{ type: 'text', text: 'fix it' }],
          streaming: false,
          timestamp: 1
        },
        {
          id: 'm2',
          role: 'agent',
          blocks: [{ type: 'text', text: 'I checked the files' }],
          streaming: false,
          timestamp: 2
        }
      ] as never
    },
    pickModel: pickModel as never,
    setConfigOption: setConfigOption as never,
    switchAgent: switchAgent as never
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
    cooldowns: {},
    loaded: true,
    loading: false,
    error: null
  })
  useSessionBindingsStore.setState({
    bindings: {
      s1: { accountId: 'a', agentId: 'opencode', modelId: 'm1', poolId: 'pool_1' }
    },
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
}

function planResponse(plan: FailurePlan) {
  api.recordRoutingFailure.mockResolvedValue({
    ok: true,
    data: {
      class: plan.action === 'retrySame' ? 'transient' : 'quota_exhausted',
      plan
    }
  })
}

beforeEach(() => {
  seedSession()
  pickModel.mockClear()
  setConfigOption.mockClear()
  switchAgent.mockClear()
  getDiffStat.mockClear()
  _resetPoolRetryStateForTests()
})

afterEach(() => {
  vi.clearAllMocks()
  globalThis.localStorage?.clear()
})

describe('pool-routing-actions circuit breaker', () => {
  it('auto-switches same body on a quota failure without requireConfirm', async () => {
    planResponse({
      action: 'switch',
      slot: { ...pool.entries[0], thinkingLevel: 'high' },
      cooledAccountKey: 'a'
    })
    const result = await handlePoolTurnFailure('s1', {
      message: 'HTTP 429 Too Many Requests',
      code: 'provider_quota_exceeded'
    })
    expect(result?.plan.action).toBe('switch')
    expect(api.recordRoutingFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: 'pool_1',
        currentAccountKey: 'a',
        code: 'provider_quota_exceeded'
      })
    )
    expect(pickModel).toHaveBeenCalledWith('s1', 'm1')
    expect(setConfigOption).toHaveBeenCalledWith('s1', 'thought_level', 'high')
    const binding = useSessionBindingsStore.getState().bindings.s1
    expect(binding).toMatchObject({ accountId: 'a', modelId: 'm1', thinkingLevel: 'high' })
    expect(useSessionBindingsStore.getState().autoSwitchedAt.s1).toBeTypeOf('number')
  })

  it('holds the switch behind the inline confirm gate when requireConfirm is set', async () => {
    planResponse({
      action: 'confirmSwitch',
      slot: pool.entries[1],
      cooledAccountKey: 'a',
      reason: 'Quota exhausted'
    })
    await handlePoolTurnFailure('s1', { message: 'quota', code: 'provider_quota_exceeded' })
    expect(useSessionBindingsStore.getState().pendingConfirms.s1).toMatchObject({
      sessionId: 's1',
      fromLabel: '主力通道',
      slot: { id: 's2' }
    })
    expect(pickModel).not.toHaveBeenCalled()
    expect(switchAgent).not.toHaveBeenCalled()
  })

  it('publishes the POOL_EXHAUSTED notice when no slot remains', async () => {
    planResponse({ action: 'exhausted', poolId: 'pool_1' })
    await handlePoolTurnFailure('s1', { message: '429' })
    expect(useSessionBindingsStore.getState().exhausted.s1).toMatchObject({
      poolId: 'pool_1'
    })
    expect(useSessionBindingsStore.getState().exhausted.s1?.message).toContain('POOL_EXHAUSTED')
  })

  it('uses switchAgent with a structured breakpoint anchor when the body changes', async () => {
    switchAgent.mockImplementationOnce(async () => {
      useAcpStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          s2: {
            ...state.sessions.s1,
            id: 's2',
            agentId: 'live-2'
          } as never
        }
      }))
      return 's2'
    })
    const result = await hotSwitchSession(
      's1',
      {
        accountId: 'b',
        agentId: 'codex',
        modelId: 'm2',
        thinkingLevel: 'high',
        poolId: 'pool_1'
      },
      { autoSwitched: true }
    )
    expect(result).toMatchObject({ ok: true, sessionId: 's2', switchedBody: true })
    expect(switchAgent).toHaveBeenCalledWith(
      's1',
      'codex',
      expect.objectContaining({
        pendingText: expect.stringContaining('Continuation anchor')
      })
    )
    const pendingText = switchAgent.mock.calls[0]?.[2]?.pendingText as string
    expect(pendingText).toContain('/tmp/worktree')
    expect(pendingText).toContain('feat/x')
    expect(pendingText).toContain('src/a.ts')
    expect(pendingText).toContain('I checked the files')
    expect(pendingText).toContain('boom')
    expect(pickModel).toHaveBeenCalledWith('s2', 'm2')
    expect(useSessionBindingsStore.getState().bindings.s2).toMatchObject({
      accountId: 'b',
      agentId: 'codex',
      modelId: 'm2',
      thinkingLevel: 'high',
      poolId: 'pool_1'
    })
  })
})
