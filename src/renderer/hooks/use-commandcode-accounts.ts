import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage,
  CommandCodeAccountView
} from '@shared/types/commandcode-accounts.types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { commandCodeAccountsApi } from '@/lib/commandcode-accounts-api'

/** How often the group re-reads the accounts while `cmdc login` runs. */
const SIGN_IN_POLL_MS = 2000
/** Give up waiting for the browser after five minutes. */
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000
/** The host caches usage; the CLI API is alpha, so poll no faster. */
const USAGE_POLL_MS = 5 * 60 * 1000

export interface CommandCodeAccountsState {
  snapshot: CommandCodeAccountsSnapshot | null
  loading: boolean
  /** Why the Account list could not be read. */
  error: string | null
  /** The Account whose `cmdc login` the group is waiting for. */
  signingInId: string | null
  /** The selected Account's usage, keyed by Account id. */
  usage: Record<string, CommandCodeAccountUsage>
  refreshingUsage: boolean
  reload: () => Promise<void>
  refreshUsage: (force?: boolean) => Promise<void>
  /** Open the CLI login console for `accountId`, then poll it. */
  startLogin: (accountId: string) => Promise<void>
  /** Add a signed-out Account; call `startLogin` next. */
  add: (name: string) => Promise<CommandCodeAccountView>
  /** Trellis's display name for one Account. */
  rename: (accountId: string, name: string) => Promise<void>
  /** Choose the Account the CLI runs on. */
  setDefault: (accountId: string) => Promise<void>
  remove: (accountId: string) => Promise<void>
  /** Sign one Account out. */
  logout: (accountId: string) => Promise<void>
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * The Command Code Accounts, read on mount. `enabled: false` reads nothing (a
 * group that stays mounted but hidden).
 */
export function useCommandCodeAccounts(
  options: { enabled?: boolean; usage?: boolean } = {}
): CommandCodeAccountsState {
  const enabled = options.enabled ?? true
  const withUsage = options.usage ?? false
  const [snapshot, setSnapshot] = useState<CommandCodeAccountsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [signingInId, setSigningInId] = useState<string | null>(null)
  const [usage, setUsage] = useState<Record<string, CommandCodeAccountUsage>>({})
  const [refreshingUsage, setRefreshingUsage] = useState(false)
  const mounted = useRef(true)

  const reload = useCallback(async () => {
    try {
      const next = await commandCodeAccountsApi.list()
      if (!mounted.current) return
      setSnapshot(next)
      setError(null)
    } catch (err) {
      if (mounted.current) setError(message(err))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  const refreshUsage = useCallback(async (force = false) => {
    setRefreshingUsage(true)
    try {
      const reads = await commandCodeAccountsApi.usage(force)
      if (!mounted.current) return
      setUsage(Object.fromEntries(reads.map((read) => [read.accountId, read])))
    } catch {
      // The facade logs the failure. The row keeps the last good read.
    } finally {
      if (mounted.current) setRefreshingUsage(false)
    }
  }, [])

  const startLogin = useCallback(async (accountId: string) => {
    await commandCodeAccountsApi.startLogin(accountId)
    if (mounted.current) setSigningInId(accountId)
  }, [])

  const add = useCallback(
    async (name: string) => {
      const account = await commandCodeAccountsApi.add(name)
      await reload()
      return account
    },
    [reload]
  )

  const rename = useCallback(
    async (accountId: string, name: string) => {
      await commandCodeAccountsApi.rename(accountId, name)
      await reload()
    },
    [reload]
  )

  const setDefault = useCallback(
    async (accountId: string) => {
      await commandCodeAccountsApi.setDefault(accountId)
      await reload()
    },
    [reload]
  )

  const remove = useCallback(
    async (accountId: string) => {
      await commandCodeAccountsApi.remove(accountId)
      await reload()
    },
    [reload]
  )

  const logout = useCallback(
    async (accountId: string) => {
      await commandCodeAccountsApi.logout(accountId)
      await reload()
    },
    [reload]
  )

  useEffect(() => {
    mounted.current = true
    if (!enabled) {
      return () => {
        mounted.current = false
      }
    }
    void reload()
    let timer: ReturnType<typeof setInterval> | undefined
    if (withUsage) {
      void refreshUsage(false)
      timer = setInterval(() => void refreshUsage(false), USAGE_POLL_MS)
    }
    return () => {
      mounted.current = false
      if (timer) clearInterval(timer)
    }
  }, [reload, refreshUsage, withUsage, enabled])

  // While the CLI login runs, read the accounts until that one is signed in or
  // the wait times out.
  useEffect(() => {
    if (!signingInId) return
    const timer = setInterval(() => void reload(), SIGN_IN_POLL_MS)
    const deadline = setTimeout(() => setSigningInId(null), SIGN_IN_TIMEOUT_MS)
    return () => {
      clearInterval(timer)
      clearTimeout(deadline)
    }
  }, [signingInId, reload])

  useEffect(() => {
    if (
      signingInId &&
      snapshot?.accounts.some((account) => account.id === signingInId && account.signedIn === true)
    ) {
      setSigningInId(null)
    }
  }, [signingInId, snapshot])

  return {
    snapshot,
    loading,
    error,
    signingInId,
    usage,
    refreshingUsage,
    reload,
    refreshUsage,
    startLogin,
    add,
    rename,
    setDefault,
    remove,
    logout
  }
}
