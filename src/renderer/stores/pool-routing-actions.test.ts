import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FailurePlan, ModelPool } from '@/lib/model-pools-api'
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
  cancelPoolRetry,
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

const pickModel = vi.fn(async (sessionId: string, modelId: string) => {
  useAcpStore.setState((state) => {
    const session = state.sessions[sessionId]
    if (!session) return {}
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...session,
          models: session.models ? { ...session.models, currentModelId: modelId } : session.models,
          configOptions: session.configOptions.map((option) =>
            option.category === 'model' ? { ...option, currentValue: modelId } : option
          )
        }
      }
    }
  })
})
const setConfigOption = vi.fn(async (sessionId: string, configId: string, valueId: unknown) => {
  useAcpStore.setState((state) => {
    const session = state.sessions[sessionId]
    if (!session) return {}
    return {
      sessions: {
        ...state.sessions,
        [sessionId]: {
          ...session,
          configOptions: session.configOptions.map((option) =>
            option.id === configId ? { ...option, currentValue: valueId } : option
          )
        }
      }
    }
  })
})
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
    // The target model already equals the live model, so no model option
    // change is issued; only the thinking level moves.
    expect(setConfigOption).not.toHaveBeenCalledWith('s1', 'model', expect.anything())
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

  it('retries transient failures with the original blocks/attachments and stops on cancel', async () => {
    vi.useFakeTimers()
    try {
      const sendPromptBlocks = vi.fn(async () => {})
      const blocks = [
        { type: 'text', text: 'look at this' },
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
      ]
      useAcpStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          s1: { ...state.sessions.s1, latestPromptTurnId: 'turn-1' }
        },
        messages: {
          s1: [
            {
              id: 'turn:turn-1',
              role: 'user',
              blocks,
              streaming: false,
              timestamp: 1
            }
          ]
        },
        sendPromptBlocks: sendPromptBlocks as never
      }))
      planResponse({ action: 'retrySame', backoffMs: 750, reason: 'temporary' })
      await handlePoolTurnFailure('s1', { message: 'HTTP 503', turnId: 'turn-1' })
      expect(api.recordRoutingFailure).toHaveBeenCalledWith(
        expect.objectContaining({ turnId: 'turn-1' })
      )
      expect(sendPromptBlocks).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(750)
      expect(sendPromptBlocks).toHaveBeenCalledWith(
        's1',
        blocks,
        expect.objectContaining({ displayBlocks: blocks, routingTurnId: 'turn-1' })
      )

      // A pending retry is cancelled immediately and never fires afterwards.
      sendPromptBlocks.mockClear()
      _resetPoolRetryStateForTests()
      useAcpStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          s1: { ...state.sessions.s1, latestPromptTurnId: 'turn-2' }
        }
      }))
      planResponse({ action: 'retrySame', backoffMs: 750, reason: 'temporary' })
      await handlePoolTurnFailure('s1', { message: 'HTTP 503', turnId: 'turn-2' })
      cancelPoolRetry('s1')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(sendPromptBlocks).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not switch or retry locally when the host routing service is unavailable', async () => {
    api.recordRoutingFailure.mockResolvedValue({ ok: false, message: 'host offline' })
    const result = await handlePoolTurnFailure('s1', { message: 'HTTP 429 quota' })
    expect(result).toBeNull()
    expect(pickModel).not.toHaveBeenCalled()
    expect(useSessionBindingsStore.getState().bindings.s1).toMatchObject({
      accountId: 'a',
      modelId: 'm1'
    })
  })

  it('uses switchAgent with a structured breakpoint anchor when the body changes', async () => {
    switchAgent.mockImplementationOnce(async (_sessionId, _agentId, pending) => {
      useAcpStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          s2: {
            ...state.sessions.s1,
            id: 's2',
            agentId: 'live-2',
            models: {
              currentModelId: 'm2',
              availableModels: [
                { modelId: 'm1', name: 'Model 1' },
                { modelId: 'm2', name: 'Model 2' }
              ]
            },
            configOptions: state.sessions.s1!.configOptions.map((option) =>
              option.category === 'model'
                ? { ...option, currentValue: 'm2' }
                : option.category === 'thought_level'
                  ? { ...option, currentValue: 'high' }
                  : option
            )
          } as never
        }
      }))
      if (pending?.binding) {
        useSessionBindingsStore.getState().applyHostBinding('s2', pending.binding)
      }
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
    const pending = switchAgent.mock.calls[0]?.[2] as {
      pendingText?: string
      accountKey?: string
      modelId?: string
      thinkingLevel?: string
      binding?: { accountId?: string }
    }
    expect(pending.pendingText).toContain('/tmp/worktree')
    expect(pending.pendingText).toContain('feat/x')
    expect(pending.pendingText).toContain('src/a.ts')
    expect(pending.pendingText).toContain('I checked the files')
    expect(pending.pendingText).toContain('boom')
    expect(pending.accountKey).toBe('b')
    expect(pending.modelId).toBe('m2')
    expect(pending.thinkingLevel).toBe('high')
    expect(pending.binding?.accountId).toBe('b')
    // Cross-body strict application and the host binding mirror live inside
    // `switchAgent`; this orchestrator must not reconcile or write a second
    // binding itself.
    expect(pickModel).not.toHaveBeenCalled()
    expect(api.setSessionActiveBinding).not.toHaveBeenCalled()
    expect(useSessionBindingsStore.getState().bindings.s2).toMatchObject({
      accountId: 'b',
      agentId: 'codex',
      modelId: 'm2',
      thinkingLevel: 'high',
      poolId: 'pool_1'
    })
  })

  it('canonicalizes a legacy agent:command-code-acp slot for automatic 429 switch', async () => {
    useQuotaStore.setState({
      availability: {
        loaded: true,
        loading: false,
        error: null,
        snapshot: {
          generatedAt: 1,
          accounts: [
            {
              accountKey: 'commandcode:a',
              accountId: 'a',
              provider: 'commandcode',
              agentId: 'command-code-acp',
              displayName: 'Account A',
              status: 'signed_in',
              isDefault: true,
              canCreateSession: true,
              canRoute: true,
              models: [],
              legacyAccountKeys: ['agent:acp-registry:command-code-acp', 'agent:command-code-acp']
            }
          ],
          currentAccounts: {}
        }
      }
    } as never)
    switchAgent.mockImplementationOnce(async (_sessionId, _agentId, pending) => {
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
      if (pending?.binding) {
        useSessionBindingsStore.getState().applyHostBinding('s2', pending.binding)
      }
      return 's2'
    })
    planResponse({
      action: 'switch',
      slot: {
        id: 'legacy-slot',
        accountId: 'agent:command-code-acp',
        agentId: 'codex',
        modelId: 'm1',
        enabled: true,
        requireConfirm: false
      },
      cooledAccountKey: 'a'
    })
    const result = await handlePoolTurnFailure('s1', { message: 'HTTP 429' })
    expect(result?.plan.action).toBe('switch')
    const pending = switchAgent.mock.calls[0]?.[2] as {
      accountKey?: string
      binding?: { accountId?: string }
    }
    expect(pending.accountKey).toBe('commandcode:a')
    expect(pending.binding?.accountId).toBe('commandcode:a')
    expect(useSessionBindingsStore.getState().bindings.s2?.accountId).toBe('commandcode:a')
  })
})
