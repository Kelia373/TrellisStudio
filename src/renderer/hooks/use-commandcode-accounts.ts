import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage,
  CommandCodeAccountView
} from '@shared/types/commandcode-accounts.types'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { AccountListChange } from '@/lib/account-list-change'
import { subscribeCommandCodeAccountList } from '@/lib/commandcode-account-list'
import {
  getCommandCodeSignInSnapshot,
  startCommandCodeSignIn,
  subscribeCommandCodeSignIn
} from '@/lib/commandcode-account-sign-in'
import { commandCodeAccountsApi } from '@/lib/commandcode-accounts-api'
import { useQuotaStore } from '@/stores/quota-store'

/** The host caches usage; the CLI API is alpha, so poll no faster. */
export const COMMANDCODE_USAGE_POLL_MS = 5 * 60 * 1000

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
  /** Open the CLI login console for `accountId` (OAuth), or sign in with an explicit API key. */
  startLogin: (accountId: string, apiKey?: string) => Promise<void>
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

/**
 * The Command Code Accounts and usage from the shared quota store. Every
 * surface reads the same cache; the unified startup scheduler owns periodic
 * probing.
 */
export function useCommandCodeAccounts(
  options: { enabled?: boolean; usage?: boolean } = {}
): CommandCodeAccountsState {
  const enabled = options.enabled ?? true
  const withUsage = options.usage ?? false
  const slice = useQuotaStore((s) => s.commandcode)
  const reload = useQuotaStore((s) => s.reloadCommandCode)
  const refreshUsage = useQuotaStore((s) => s.refreshCommandCodeUsage)
  const activeSignIn = useSyncExternalStore(
    subscribeCommandCodeSignIn,
    getCommandCodeSignInSnapshot,
    getCommandCodeSignInSnapshot
  )
  const signingInId = activeSignIn?.kind === 'oauth' ? activeSignIn.accountId : null

  useEffect(() => {
    if (!enabled) return
    let active = true
    void reload()
    const unsubscribe = subscribeCommandCodeAccountList((_change?: AccountListChange) => {
      void reload().then(() => {
        if (active && withUsage) return refreshUsage(true)
      })
    })
    if (withUsage) void refreshUsage(false)
    return () => {
      active = false
      unsubscribe()
    }
  }, [enabled, withUsage, reload, refreshUsage])

  const startLogin = useCallback(async (accountId: string, apiKey?: string) => {
    await startCommandCodeSignIn(accountId, apiKey)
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

  return {
    snapshot: slice.snapshot,
    loading: slice.loading,
    error: slice.error,
    signingInId,
    usage: slice.usage,
    refreshingUsage: slice.refreshing,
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
