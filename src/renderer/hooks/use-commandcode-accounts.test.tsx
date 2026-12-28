import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage
} from '@shared/types/commandcode-accounts.types'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { state, transport } = vi.hoisted(() => {
  const state = { defaultAccountId: 'default' }
  const transport = {
    listCommandCodeAccounts: vi.fn(),
    listCommandCodeUsage: vi.fn(),
    setDefaultCommandCodeAccount: vi.fn()
  }
  return { state, transport }
})

vi.mock('@/lib/acp-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/acp-transport')>()),
  getAcpTransport: () => transport
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => undefined) }))

import { useCommandCodeAccounts } from './use-commandcode-accounts'

const usageForAccount = (
  accountId: string,
  percent: number,
  checkedAt = 1797740000000
): CommandCodeAccountUsage => ({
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
  checkedAt,
  message: null
})

const usageAt = (percent: number, accountId = 'default'): CommandCodeAccountUsage =>
  usageForAccount(accountId, percent)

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

beforeEach(() => {
  state.defaultAccountId = 'default'
  transport.listCommandCodeAccounts.mockReset()
  transport.listCommandCodeUsage.mockReset()
  transport.setDefaultCommandCodeAccount.mockReset()
  transport.listCommandCodeAccounts.mockImplementation(
    async (): Promise<CommandCodeAccountsSnapshot> => ({
      accounts: [
        { id: 'default', name: 'Personal', builtin: true, signedIn: true },
        { id: 'work', name: 'Work', builtin: false, signedIn: true }
      ],
      defaultAccountId: state.defaultAccountId,
      projectAccounts: {},
      chatAccounts: {},
      autoSwitch: false
    })
  )
  transport.listCommandCodeUsage.mockImplementation(
    async (): Promise<CommandCodeAccountUsage[]> => [
      usageForAccount(state.defaultAccountId, state.defaultAccountId === 'default' ? 35 : 82, 1000)
    ]
  )
  transport.setDefaultCommandCodeAccount.mockImplementation(
    async (accountId: string): Promise<void> => {
      state.defaultAccountId = accountId
    }
  )
})

afterEach(() => {
  cleanup()
})

describe('useCommandCodeAccounts', () => {
  it('replaces a previous good usage read when refresh fails', async () => {
    transport.listCommandCodeUsage.mockResolvedValueOnce([usageAt(50)])

    const { result } = renderHook(() => useCommandCodeAccounts({ usage: true }))

    await waitFor(() => expect(result.current.usage.default?.status).toBe('ok'))
    expect(result.current.usage.default?.windows[0]?.percent).toBe(50)

    transport.listCommandCodeUsage.mockRejectedValueOnce(new Error('network down'))
    await act(async () => {
      await result.current.refreshUsage(true)
    })

    expect(transport.listCommandCodeUsage).toHaveBeenLastCalledWith(true)
    expect(result.current.usage.default).toMatchObject({
      accountId: 'default',
      status: 'error',
      planType: null,
      windows: [],
      message: 'network down'
    })
    expect(result.current.usage.default?.checkedAt).toBeGreaterThan(0)
  })

  it('ignores an older success that arrives after a newer success', async () => {
    transport.listCommandCodeUsage.mockResolvedValueOnce([usageAt(50)])
    const { result } = renderHook(() => useCommandCodeAccounts({ usage: true }))
    await waitFor(() => expect(result.current.usage.default?.windows[0]?.percent).toBe(50))

    const oldRead = deferred<CommandCodeAccountUsage[]>()
    const newRead = deferred<CommandCodeAccountUsage[]>()
    transport.listCommandCodeUsage
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise)
    let oldRefresh!: Promise<void>
    let newRefresh!: Promise<void>
    act(() => {
      oldRefresh = result.current.refreshUsage(true)
    })
    act(() => {
      newRefresh = result.current.refreshUsage(true)
    })

    await act(async () => {
      newRead.resolve([usageAt(80)])
      await newRefresh
    })
    await act(async () => {
      oldRead.resolve([usageAt(50)])
      await oldRefresh
    })

    expect(result.current.usage.default?.windows[0]?.percent).toBe(80)
    expect(result.current.refreshingUsage).toBe(false)
  })

  it('ignores an older failure that arrives after a newer success', async () => {
    transport.listCommandCodeUsage.mockResolvedValueOnce([usageAt(50)])
    const { result } = renderHook(() => useCommandCodeAccounts({ usage: true }))
    await waitFor(() => expect(result.current.usage.default?.windows[0]?.percent).toBe(50))

    const oldRead = deferred<CommandCodeAccountUsage[]>()
    const newRead = deferred<CommandCodeAccountUsage[]>()
    transport.listCommandCodeUsage
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise)
    let oldRefresh!: Promise<void>
    let newRefresh!: Promise<void>
    act(() => {
      oldRefresh = result.current.refreshUsage(true)
    })
    act(() => {
      newRefresh = result.current.refreshUsage(true)
    })

    await act(async () => {
      newRead.resolve([usageAt(80)])
      await newRefresh
    })
    await act(async () => {
      oldRead.reject(new Error('stale failure'))
      await oldRefresh
    })

    expect(result.current.usage.default?.status).toBe('ok')
    expect(result.current.usage.default?.windows[0]?.percent).toBe(80)
    expect(result.current.refreshingUsage).toBe(false)
  })

  it('ignores an older success that arrives after a newer failure', async () => {
    transport.listCommandCodeUsage.mockResolvedValueOnce([usageAt(50)])
    const { result } = renderHook(() => useCommandCodeAccounts({ usage: true }))
    await waitFor(() => expect(result.current.usage.default?.windows[0]?.percent).toBe(50))

    const oldRead = deferred<CommandCodeAccountUsage[]>()
    const newRead = deferred<CommandCodeAccountUsage[]>()
    transport.listCommandCodeUsage
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise)
    let oldRefresh!: Promise<void>
    let newRefresh!: Promise<void>
    act(() => {
      oldRefresh = result.current.refreshUsage(true)
    })
    act(() => {
      newRefresh = result.current.refreshUsage(true)
    })

    await act(async () => {
      newRead.reject(new Error('new failure'))
      await newRefresh
    })
    await act(async () => {
      oldRead.resolve([usageAt(50)])
      await oldRefresh
    })

    expect(result.current.usage.default).toMatchObject({
      accountId: 'default',
      status: 'error',
      message: 'new failure'
    })
    expect(result.current.refreshingUsage).toBe(false)
  })

  it('does not clear a newer loading state when an older request finishes first', async () => {
    transport.listCommandCodeUsage.mockResolvedValueOnce([usageAt(50)])
    const { result } = renderHook(() => useCommandCodeAccounts({ usage: true }))
    await waitFor(() => expect(result.current.usage.default?.windows[0]?.percent).toBe(50))

    const oldRead = deferred<CommandCodeAccountUsage[]>()
    const newRead = deferred<CommandCodeAccountUsage[]>()
    transport.listCommandCodeUsage
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise)
    let oldRefresh!: Promise<void>
    let newRefresh!: Promise<void>
    act(() => {
      oldRefresh = result.current.refreshUsage(true)
    })
    act(() => {
      newRefresh = result.current.refreshUsage(true)
    })

    await act(async () => {
      oldRead.resolve([usageAt(40)])
      await oldRefresh
    })
    expect(result.current.refreshingUsage).toBe(true)
    expect(result.current.usage.default?.windows[0]?.percent).toBe(50)

    await act(async () => {
      newRead.resolve([usageAt(90)])
      await newRefresh
    })
    expect(result.current.usage.default?.windows[0]?.percent).toBe(90)
    expect(result.current.refreshingUsage).toBe(false)
  })

  it('refreshes a mounted quota reader after another surface switches the default account', async () => {
    const quota = renderHook(() => useCommandCodeAccounts({ usage: true }))
    const settings = renderHook(() => useCommandCodeAccounts())

    await waitFor(() => expect(quota.result.current.snapshot?.defaultAccountId).toBe('default'))
    await waitFor(() => expect(quota.result.current.usage.default?.windows[0]?.percent).toBe(35))
    await waitFor(() => expect(settings.result.current.snapshot?.defaultAccountId).toBe('default'))

    await act(async () => {
      await settings.result.current.setDefault('work')
    })

    await waitFor(() => expect(quota.result.current.snapshot?.defaultAccountId).toBe('work'))
    await waitFor(() => expect(quota.result.current.usage.work?.windows[0]?.percent).toBe(82))
    expect(quota.result.current.usage.default).toBeUndefined()
    expect(settings.result.current.snapshot?.defaultAccountId).toBe('work')
    expect(transport.setDefaultCommandCodeAccount).toHaveBeenCalledWith('work')
    expect(transport.listCommandCodeUsage.mock.calls.length).toBeGreaterThan(1)
  })

  it('keeps the new default when an old account request rejects after the switch, without a refresh loop', async () => {
    const quota = renderHook(() => useCommandCodeAccounts({ usage: true }))
    const settings = renderHook(() => useCommandCodeAccounts())
    await waitFor(() => expect(quota.result.current.usage.default?.windows[0]?.percent).toBe(35))
    await waitFor(() => expect(settings.result.current.snapshot?.defaultAccountId).toBe('default'))

    const oldRead = deferred<CommandCodeAccountUsage[]>()
    const newRead = deferred<CommandCodeAccountUsage[]>()
    transport.listCommandCodeUsage
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise)
    let oldRefresh!: Promise<void>
    act(() => {
      oldRefresh = quota.result.current.refreshUsage(true)
    })

    await act(async () => {
      await settings.result.current.setDefault('work')
    })
    await waitFor(() =>
      expect(transport.listCommandCodeUsage.mock.calls.length).toBeGreaterThanOrEqual(3)
    )
    expect(quota.result.current.refreshingUsage).toBe(true)

    await act(async () => {
      newRead.resolve([usageAt(82, 'work')])
    })
    await waitFor(() => expect(quota.result.current.snapshot?.defaultAccountId).toBe('work'))
    await waitFor(() => expect(quota.result.current.usage.work?.windows[0]?.percent).toBe(82))

    await act(async () => {
      oldRead.reject(new Error('old default failed'))
      await oldRefresh
    })

    expect(quota.result.current.usage.default).toBeUndefined()
    expect(quota.result.current.usage.work).toMatchObject({ status: 'ok', accountId: 'work' })
    expect(quota.result.current.refreshingUsage).toBe(false)

    const usageCalls = transport.listCommandCodeUsage.mock.calls.length
    const listCalls = transport.listCommandCodeAccounts.mock.calls.length
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(transport.listCommandCodeUsage.mock.calls.length).toBe(usageCalls)
    expect(transport.listCommandCodeAccounts.mock.calls.length).toBe(listCalls)
    expect(usageCalls).toBeLessThanOrEqual(3)
    expect(listCalls).toBeLessThanOrEqual(5)
  })

  it('attributes a new default error to the new default and ignores an older late success', async () => {
    const quota = renderHook(() => useCommandCodeAccounts({ usage: true }))
    const settings = renderHook(() => useCommandCodeAccounts())
    await waitFor(() => expect(quota.result.current.usage.default?.windows[0]?.percent).toBe(35))
    await waitFor(() => expect(settings.result.current.snapshot?.defaultAccountId).toBe('default'))

    const oldRead = deferred<CommandCodeAccountUsage[]>()
    const newRead = deferred<CommandCodeAccountUsage[]>()
    transport.listCommandCodeUsage
      .mockReturnValueOnce(oldRead.promise)
      .mockReturnValueOnce(newRead.promise)
    let oldRefresh!: Promise<void>
    act(() => {
      oldRefresh = quota.result.current.refreshUsage(true)
    })

    await act(async () => {
      await settings.result.current.setDefault('work')
    })
    await waitFor(() =>
      expect(transport.listCommandCodeUsage.mock.calls.length).toBeGreaterThanOrEqual(3)
    )

    await act(async () => {
      newRead.reject(new Error('work failed'))
    })
    await waitFor(() => expect(quota.result.current.usage.work?.status).toBe('error'))
    expect(quota.result.current.usage.work).toMatchObject({
      accountId: 'work',
      message: 'work failed'
    })

    await act(async () => {
      oldRead.resolve([usageAt(35, 'default')])
      await oldRefresh
    })

    expect(quota.result.current.usage.default).toBeUndefined()
    expect(quota.result.current.usage.work).toMatchObject({
      accountId: 'work',
      status: 'error',
      message: 'work failed'
    })
    expect(quota.result.current.refreshingUsage).toBe(false)
  })
})
