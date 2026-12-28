import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage
} from '@shared/types/commandcode-accounts.types'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { transport, state } = vi.hoisted(() => {
  const state = {
    signedIn: { default: true, work: false } as Record<string, boolean>,
    defaultAccountId: 'default',
    percent: 35
  }
  const transport = {
    listCommandCodeAccounts: vi.fn(),
    listCommandCodeUsage: vi.fn(),
    startCommandCodeLogin: vi.fn()
  }
  return { state, transport }
})

vi.mock('@/lib/acp-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp-transport')>()),
  getAcpTransport: () => transport
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => undefined) }))
vi.mock('@/lib/local-desktop-host', () => ({
  LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE:
    'API-key sign-in is available only in the local Windows desktop app.',
  isLocalWindowsTauriHost: () => true
}))

import { useCommandCodeAccounts } from './use-commandcode-accounts'

const usageFor = (accountId: string, percent: number): CommandCodeAccountUsage => ({
  accountId,
  status: 'ok',
  planType: 'goat',
  windows: [
    {
      kind: 'credits',
      percent,
      resetsAt: '2026-01-01T00:00:00Z',
      windowDurationMins: null
    }
  ],
  checkedAt: 1797740000000,
  message: null
})

const snapshot = (): CommandCodeAccountsSnapshot => ({
  accounts: [
    { id: 'default', name: 'Work', builtin: true, signedIn: state.signedIn.default ?? false },
    { id: 'work', name: 'Side', builtin: false, signedIn: state.signedIn.work ?? false }
  ],
  defaultAccountId: state.defaultAccountId,
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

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

const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000

beforeEach(() => {
  vi.clearAllMocks()
  state.signedIn = { default: true, work: false }
  state.defaultAccountId = 'default'
  state.percent = 35
  transport.listCommandCodeAccounts.mockImplementation(async () => snapshot())
  transport.listCommandCodeUsage.mockImplementation(async () => [
    usageFor(state.defaultAccountId, state.percent)
  ])
  transport.startCommandCodeLogin.mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useCommandCodeAccounts r5 sign-in binding', () => {
  it('keeps one entry, times out a stuck start, ignores its late reply, and lets a retry finish', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    state.signedIn.default = false
    const firstStart = deferred<void>()
    const secondStart = deferred<void>()
    transport.startCommandCodeLogin
      .mockReturnValueOnce(firstStart.promise)
      .mockReturnValueOnce(secondStart.promise)

    const { result } = renderHook(() => useCommandCodeAccounts({ usage: true }))
    await waitFor(() => expect(result.current.loading).toBe(false))

    let first!: Promise<void>
    act(() => {
      first = result.current.startLogin('work')
    })
    expect(transport.startCommandCodeLogin).toHaveBeenCalledTimes(1)
    expect(transport.startCommandCodeLogin).toHaveBeenCalledWith('work')
    expect(result.current.signingInId).toBe('work')

    // A second click must not pop a second login entry while this one runs.
    await act(async () => {
      await result.current.startLogin('default')
    })
    expect(transport.startCommandCodeLogin).toHaveBeenCalledTimes(1)

    // The wait starts with the request, not only after the host accepts it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SIGN_IN_TIMEOUT_MS)
    })
    expect(result.current.signingInId).toBeNull()

    // Retry is allowed after the timeout, with a fresh request token.
    let second!: Promise<void>
    act(() => {
      second = result.current.startLogin('default')
    })
    expect(transport.startCommandCodeLogin).toHaveBeenCalledTimes(2)
    expect(transport.startCommandCodeLogin).toHaveBeenLastCalledWith('default')
    expect(result.current.signingInId).toBe('default')

    // The timed-out request answers late; it must not hijack the retry.
    await act(async () => {
      firstStart.resolve(undefined)
      await first
    })
    expect(result.current.signingInId).toBe('default')

    await act(async () => {
      secondStart.resolve(undefined)
      await second
    })
    expect(result.current.signingInId).toBe('default')

    state.signedIn.default = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    await waitFor(() => expect(result.current.signingInId).toBeNull())
    await waitFor(() =>
      expect(
        result.current.snapshot?.accounts.find((account) => account.id === 'default')?.signedIn
      ).toBe(true)
    )
  })

  it('refreshes identity and usage on every mounted surface after the callback lands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const quota = renderHook(() => useCommandCodeAccounts({ usage: true }))
    const settings = renderHook(() => useCommandCodeAccounts())
    await waitFor(() => expect(quota.result.current.loading).toBe(false))
    await waitFor(() => expect(settings.result.current.loading).toBe(false))
    await waitFor(() => expect(quota.result.current.usage.default?.windows[0]?.percent).toBe(35))

    await act(async () => {
      await settings.result.current.startLogin('work')
    })
    expect(settings.result.current.signingInId).toBe('work')

    // The browser callback landed: the host snapshot now reports this account
    // signed in and its plan usage changed.
    state.signedIn.work = true
    state.percent = 82
    state.defaultAccountId = 'work'
    transport.listCommandCodeUsage.mockImplementation(async () => [usageFor('work', state.percent)])

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    await waitFor(() => expect(settings.result.current.signingInId).toBeNull())
    await waitFor(() =>
      expect(
        settings.result.current.snapshot?.accounts.find((account) => account.id === 'work')
          ?.signedIn
      ).toBe(true)
    )
    await waitFor(() =>
      expect(
        quota.result.current.snapshot?.accounts.find((account) => account.id === 'work')?.signedIn
      ).toBe(true)
    )
    await waitFor(() => expect(quota.result.current.usage.work?.windows[0]?.percent).toBe(82))
    await waitFor(() => expect(transport.listCommandCodeUsage).toHaveBeenLastCalledWith(true))
  })

  it('uses only the API-key branch for an explicit key and refreshes every surface', async () => {
    const quota = renderHook(() => useCommandCodeAccounts({ usage: true }))
    const settings = renderHook(() => useCommandCodeAccounts())
    await waitFor(() => expect(quota.result.current.loading).toBe(false))
    await waitFor(() => expect(settings.result.current.loading).toBe(false))

    state.signedIn.work = true
    state.defaultAccountId = 'work'
    state.percent = 70
    transport.listCommandCodeUsage.mockImplementation(async () => [usageFor('work', state.percent)])

    await act(async () => {
      await settings.result.current.startLogin('work', '  sekret-key  ')
    })
    expect(transport.startCommandCodeLogin).toHaveBeenCalledTimes(1)
    expect(transport.startCommandCodeLogin).toHaveBeenCalledWith('work', 'sekret-key')
    expect(settings.result.current.signingInId).toBeNull()
    await waitFor(() =>
      expect(
        settings.result.current.snapshot?.accounts.find((account) => account.id === 'work')
          ?.signedIn
      ).toBe(true)
    )
    await waitFor(() =>
      expect(
        quota.result.current.snapshot?.accounts.find((account) => account.id === 'work')?.signedIn
      ).toBe(true)
    )
    await waitFor(() => expect(quota.result.current.usage.work?.windows[0]?.percent).toBe(70))
    await waitFor(() => expect(transport.listCommandCodeUsage).toHaveBeenLastCalledWith(true))

    await expect(settings.result.current.startLogin('work', '   ')).rejects.toThrow(
      'Enter a Command Code API key.'
    )
    expect(transport.startCommandCodeLogin).toHaveBeenCalledTimes(1)
  })

  it('clears a failed start so the row can retry, and ignores its late success', async () => {
    const failed = deferred<void>()
    transport.startCommandCodeLogin
      .mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useCommandCodeAccounts())
    await waitFor(() => expect(result.current.loading).toBe(false))

    let pending!: Promise<void>
    act(() => {
      pending = result.current.startLogin('work').catch((error: unknown) => error)
    })
    expect(result.current.signingInId).toBe('work')
    await act(async () => {
      failed.reject(new Error('login window failed'))
      await pending
    })
    expect(result.current.signingInId).toBeNull()

    await act(async () => {
      await result.current.startLogin('work')
    })
    expect(result.current.signingInId).toBe('work')
    expect(transport.startCommandCodeLogin).toHaveBeenCalledTimes(2)
  })
})
