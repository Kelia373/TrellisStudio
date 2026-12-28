import type { AntigravityAccountUsage } from '@shared/types/antigravity-accounts.types'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, state } = vi.hoisted(() => {
  const state = {
    signedIn: false,
    percent: 20,
    defaultAccountId: 'default'
  }
  const api = {
    list: vi.fn(),
    usage: vi.fn(),
    checkUsage: vi.fn()
  }
  return { api, state }
})

vi.mock('@/lib/antigravity-accounts-api', () => ({ antigravityAccountsApi: api }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => undefined) }))

import { notifyAntigravityAccountListChanged } from '@/lib/antigravity-account-list'
import { useAntigravityAccounts } from './use-antigravity-accounts'

const usageFor = (accountId: string, percent: number): AntigravityAccountUsage => ({
  accountId,
  status: 'ok',
  planType: 'Google AI Pro',
  windows: [
    {
      kind: 'model',
      label: 'Gemini 3 Pro',
      modelId: 'gemini-3-pro',
      percent,
      resetsAt: null
    }
  ],
  checkedAt: Date.now(),
  message: null
})

beforeEach(() => {
  vi.clearAllMocks()
  state.signedIn = false
  state.percent = 20
  state.defaultAccountId = 'default'
  api.list.mockImplementation(async () => ({
    accounts: [
      { id: 'default', name: 'Work', builtin: true, signedIn: true },
      { id: 'work', name: 'Side', builtin: false, signedIn: state.signedIn }
    ],
    defaultAccountId: state.defaultAccountId,
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  }))
  api.usage.mockImplementation(async () => [usageFor(state.defaultAccountId, state.percent)])
})

afterEach(() => {
  cleanup()
})

describe('useAntigravityAccounts r5 sign-in sync', () => {
  it('reloads identity and usage on every mounted surface after a sign-in callback', async () => {
    const first = renderHook(() => useAntigravityAccounts({ usage: true }))
    const second = renderHook(() => useAntigravityAccounts({ usage: true }))
    await waitFor(() => expect(first.result.current.loading).toBe(false))
    await waitFor(() => expect(second.result.current.loading).toBe(false))
    await waitFor(() => expect(first.result.current.usage.default?.windows[0]?.percent).toBe(20))
    expect(
      first.result.current.snapshot?.accounts.find((account) => account.id === 'work')?.signedIn
    ).toBe(false)

    state.signedIn = true
    state.percent = 82
    state.defaultAccountId = 'work'
    api.usage.mockImplementation(async () => [usageFor('work', state.percent)])

    await act(async () => {
      ;(
        notifyAntigravityAccountListChanged as (change?: {
          reason?: string
          accountId?: string
        }) => void
      )({ reason: 'sign-in', accountId: 'work' })
    })

    for (const hook of [first, second]) {
      await waitFor(() =>
        expect(
          hook.result.current.snapshot?.accounts.find((account) => account.id === 'work')?.signedIn
        ).toBe(true)
      )
      await waitFor(() => expect(hook.result.current.usage.work?.windows[0]?.percent).toBe(82))
    }
    await waitFor(() => expect(api.usage).toHaveBeenLastCalledWith(true))
  })
})
