import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'

const { api, state } = vi.hoisted(() => {
  const state = {
    claudeSignedIn: true,
    codexSignedIn: true,
    commandCodeSignedIn: true,
    providers: [
      {
        id: 'apip-minimax',
        name: 'MiniMaxPlan',
        kind: 'anthropic',
        baseUrl: 'https://api.minimax.cn/anthropic',
        models: ['DeepSeek-Flash'],
        enabled: true,
        hasApiKey: true,
        effectiveAgentId: 'opencode'
      },
      {
        id: 'apip-deepseek',
        name: 'DeepSeek',
        kind: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com/v1',
        models: ['deepseek-chat'],
        enabled: true,
        hasApiKey: true,
        effectiveAgentId: 'opencode'
      }
    ]
  }
  const api = {
    antigravityList: vi.fn(),
    antigravityUsage: vi.fn(),
    antigravityCheck: vi.fn(),
    claudeList: vi.fn(),
    claudeUsage: vi.fn(),
    codexList: vi.fn(),
    codexUsage: vi.fn(),
    commandList: vi.fn(),
    commandUsage: vi.fn(),
    listApiProviders: vi.fn(),
    fetchApiProviderQuota: vi.fn()
  }
  return { api, state }
})

vi.mock('@/lib/antigravity-accounts-api', () => ({
  antigravityAccountsApi: {
    list: (...args: unknown[]) => api.antigravityList(...args),
    usage: (...args: unknown[]) => api.antigravityUsage(...args),
    checkUsage: (...args: unknown[]) => api.antigravityCheck(...args)
  }
}))
vi.mock('@/lib/claude-accounts-api', () => ({
  claudeAccountsApi: {
    list: (...args: unknown[]) => api.claudeList(...args),
    usage: (...args: unknown[]) => api.claudeUsage(...args)
  }
}))
vi.mock('@/lib/codex-accounts-api', () => ({
  codexAccountsApi: {
    list: (...args: unknown[]) => api.codexList(...args),
    usage: (...args: unknown[]) => api.codexUsage(...args)
  }
}))
vi.mock('@/lib/commandcode-accounts-api', () => ({
  commandCodeAccountsApi: {
    list: (...args: unknown[]) => api.commandList(...args),
    usage: (...args: unknown[]) => api.commandUsage(...args)
  }
}))
vi.mock('@/lib/antigravity-account-sign-in', () => ({
  antigravityLaunchConfig: async () => ({ configId: 'acp-registry:antigravity-acp' })
}))
vi.mock('@/lib/agents/provider-agent-sync', () => ({
  syncProviderAgentConfig: vi.fn(async () => undefined)
}))
vi.mock('@/lib/api-providers', () => ({
  listApiProviders: (...args: unknown[]) => api.listApiProviders(...args),
  fetchApiProviderQuota: (...args: unknown[]) => api.fetchApiProviderQuota(...args)
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => undefined) }))

import {
  probeAllActivatedQuotas,
  resetQuotaProbeSchedulerForTests,
  useQuotaProbeScheduler
} from '@/hooks/use-quota-probe-scheduler'
import { useQuotaStore } from '@/stores/quota-store'

beforeEach(() => {
  vi.clearAllMocks()
  useQuotaStore.getState().resetForTests()
  resetQuotaProbeSchedulerForTests()
  state.claudeSignedIn = true
  state.codexSignedIn = true
  state.commandCodeSignedIn = true
  api.antigravityList.mockResolvedValue({
    accounts: [{ id: 'ag-1', name: 'Work', builtin: true, signedIn: true }],
    defaultAccountId: 'ag-1',
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  })
  api.antigravityCheck.mockResolvedValue({
    accountId: 'ag-1',
    status: 'ok',
    planType: 'Pro',
    windows: [{ modelId: 'gemini', label: 'Gemini', percent: 42, resetsAt: null }],
    checkedAt: 1000,
    message: null
  })
  api.antigravityUsage.mockResolvedValue([
    {
      accountId: 'ag-1',
      status: 'ok',
      planType: 'Pro',
      windows: [{ modelId: 'gemini', label: 'Gemini', percent: 42, resetsAt: null }],
      checkedAt: 1000,
      message: null
    }
  ])
  api.claudeList.mockResolvedValue({
    accounts: [{ id: 'c-1', name: 'Claude', builtin: true, signedIn: state.claudeSignedIn }],
    defaultAccountId: 'c-1',
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  })
  api.claudeUsage.mockResolvedValue([
    {
      accountId: 'c-1',
      status: 'ok',
      subscriptionType: 'max',
      windows: [{ kind: 'session', group: null, scope: null, percent: 20, resetsAt: null }],
      checkedAt: 1000,
      message: null
    }
  ])
  api.codexList.mockResolvedValue({
    accounts: [{ id: 'x-1', name: 'Codex', builtin: true, signedIn: state.codexSignedIn }],
    defaultAccountId: 'x-1',
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  })
  api.codexUsage.mockResolvedValue([
    {
      accountId: 'x-1',
      status: 'ok',
      planType: 'plus',
      windows: [{ kind: 'primary', percent: 10, resetsAt: null, windowDurationMins: 300 }],
      checkedAt: 1000,
      message: null
    }
  ])
  api.commandList.mockResolvedValue({
    accounts: [
      {
        id: 'cmd-1',
        name: 'Command Code',
        builtin: true,
        signedIn: state.commandCodeSignedIn
      }
    ],
    defaultAccountId: 'cmd-1',
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  })
  api.commandUsage.mockResolvedValue([
    {
      accountId: 'cmd-1',
      status: 'ok',
      planType: 'goat',
      windows: [{ kind: 'credits', percent: 30, resetsAt: null, windowDurationMins: null }],
      checkedAt: 1000,
      message: null
    }
  ])
  api.listApiProviders.mockResolvedValue({ ok: true, data: state.providers })
  api.fetchApiProviderQuota.mockImplementation(async (providerId: string) => ({
    ok: true,
    data:
      providerId === 'apip-minimax'
        ? {
            status: 'ok',
            planName: 'Coding Plan',
            windows: [
              {
                id: '5h',
                label: '5-hour',
                percent: 35,
                resetsAt: new Date(Date.now() + 60_000).toISOString()
              }
            ],
            checkedAt: Date.now()
          }
        : {
            status: 'ok',
            balance: { amount: 18.5, currency: 'CNY' },
            checkedAt: Date.now()
          }
  }))
  useAppSettingsStore.setState({
    settings: { ...DEFAULT_APP_SETTINGS, quotaProbeInterval: '5m' },
    isLoaded: true
  })
})

afterEach(() => {
  vi.useRealTimers()
  useQuotaStore.getState().resetForTests()
  resetQuotaProbeSchedulerForTests()
})

describe('unified quota probe scheduler', () => {
  it('probes every activated OAuth and API account and fills the shared store', async () => {
    await probeAllActivatedQuotas(false)
    const quota = useQuotaStore.getState()
    expect(api.antigravityCheck).toHaveBeenCalledWith('ag-1', expect.any(Object))
    expect(api.antigravityUsage).toHaveBeenCalledWith(false)
    expect(api.claudeUsage).toHaveBeenCalledWith(false)
    expect(api.codexUsage).toHaveBeenCalledWith(false)
    expect(api.commandUsage).toHaveBeenCalledWith(false)
    expect(api.listApiProviders).toHaveBeenCalled()
    expect(api.fetchApiProviderQuota).toHaveBeenCalledWith('apip-minimax')
    expect(api.fetchApiProviderQuota).toHaveBeenCalledWith('apip-deepseek')
    expect(quota.antigravity.usage['ag-1']?.windows[0]?.percent).toBe(42)
    expect(quota.claude.usage['c-1']?.windows[0]?.percent).toBe(20)
    expect(quota.codex.usage['x-1']?.windows[0]?.percent).toBe(10)
    expect(quota.commandcode.usage['cmd-1']?.windows[0]?.percent).toBe(30)
    expect(quota.api.quotas['apip-minimax']?.status).toBe('ok')
    expect(quota.api.quotas['apip-deepseek']?.balance?.amount).toBe(18.5)
  })

  it('runs the startup probe once and follows the persisted cadence live', async () => {
    vi.useFakeTimers()
    const probe = vi.fn(async () => undefined)
    const { rerender } = renderHook(
      ({ scope }: { scope: string }) => useQuotaProbeScheduler(scope, probe),
      { initialProps: { scope: 'sched-live' } }
    )
    expect(probe).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenLastCalledWith(false)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000)
    })
    expect(probe).toHaveBeenCalledTimes(2)
    expect(probe).toHaveBeenLastCalledWith(true)

    act(() => {
      useAppSettingsStore.setState({
        settings: { ...DEFAULT_APP_SETTINGS, quotaProbeInterval: 'manual' },
        isLoaded: true
      })
    })
    rerender({ scope: 'sched-live' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60_000)
    })
    expect(probe).toHaveBeenCalledTimes(2)

    act(() => {
      useAppSettingsStore.setState({
        settings: { ...DEFAULT_APP_SETTINGS, quotaProbeInterval: '15m' },
        isLoaded: true
      })
    })
    rerender({ scope: 'sched-live' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15 * 60_000)
    })
    expect(probe).toHaveBeenCalledTimes(3)
    expect(probe).toHaveBeenLastCalledWith(true)
  })

  it('waits until settings are loaded before the startup probe', async () => {
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS, quotaProbeInterval: '5m' },
      isLoaded: false
    })
    const probe = vi.fn(async () => undefined)
    const { rerender } = renderHook(
      ({ scope }: { scope: string }) => useQuotaProbeScheduler(scope, probe),
      { initialProps: { scope: 'sched-load' } }
    )
    expect(probe).not.toHaveBeenCalled()
    act(() => {
      useAppSettingsStore.setState({
        settings: { ...DEFAULT_APP_SETTINGS, quotaProbeInterval: '5m' },
        isLoaded: true
      })
    })
    rerender({ scope: 'sched-load' })
    await waitFor(() => expect(probe).toHaveBeenCalledWith(false))
  })
})
