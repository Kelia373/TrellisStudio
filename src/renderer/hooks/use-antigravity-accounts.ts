import type {
  AntigravityAccountsSnapshot,
  AntigravityAccountUsage
} from '@shared/types/antigravity-accounts.types'
import { useCallback, useEffect } from 'react'
import type { AccountListChange } from '@/lib/account-list-change'
import { subscribeAntigravityAccountList } from '@/lib/antigravity-account-list'
import { useQuotaStore } from '@/stores/quota-store'

export const ANTIGRAVITY_USAGE_POLL_MS = 5 * 60 * 1000

export interface AntigravityAccountsState {
  snapshot: AntigravityAccountsSnapshot | null
  /** Latest usage read per Account id. */
  usage: Record<string, AntigravityAccountUsage>
  loading: boolean
  /** Why the Account list could not be read. */
  error: string | null
  refreshingUsage: boolean
  checkingAccountIds: ReadonlySet<string>
  reload: () => Promise<void>
  refreshUsage: (force?: boolean) => Promise<void>
  checkUsage: (accountId: string) => Promise<void>
}

/**
 * The Antigravity Account list and usage, backed by the shared quota store.
 * Every mounted surface (Rail popover, settings page, chat pickers) reads the
 * same cache; the unified startup scheduler owns periodic probing.
 */
export function useAntigravityAccounts(
  options: { enabled?: boolean; usage?: boolean } = {}
): AntigravityAccountsState {
  const enabled = options.enabled ?? true
  const withUsage = options.usage ?? false
  const slice = useQuotaStore((s) => s.antigravity)
  const reload = useQuotaStore((s) => s.reloadAntigravity)
  const refreshUsage = useQuotaStore((s) => s.refreshAntigravityUsage)
  const checkUsage = useQuotaStore((s) => s.checkAntigravityUsage)

  useEffect(() => {
    if (!enabled) return
    let active = true
    void reload()
    const unsubscribe = subscribeAntigravityAccountList((_change?: AccountListChange) => {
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

  const reloadSafe = useCallback(() => reload(), [reload])
  return {
    snapshot: slice.snapshot,
    usage: slice.usage,
    loading: slice.loading,
    error: slice.error,
    refreshingUsage: slice.refreshing,
    checkingAccountIds: slice.checkingAccountIds,
    reload: reloadSafe,
    refreshUsage,
    checkUsage
  }
}
