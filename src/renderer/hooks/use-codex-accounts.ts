import type { CodexAccountsSnapshot, CodexAccountUsage } from '@shared/types/codex-accounts.types'
import { useEffect } from 'react'
import type { AccountListChange } from '@/lib/account-list-change'
import { subscribeCodexAccountList } from '@/lib/codex-account-list'
import { useQuotaStore } from '@/stores/quota-store'

/** The host caches usage for 5 minutes, so polling faster gains nothing. */
export const CODEX_USAGE_POLL_MS = 5 * 60 * 1000

export interface CodexAccountsState {
  snapshot: CodexAccountsSnapshot | null
  /** Latest usage read per Account id. */
  usage: Record<string, CodexAccountUsage>
  loading: boolean
  /** Why the Account list could not be read. */
  error: string | null
  refreshingUsage: boolean
  reload: () => Promise<void>
  refreshUsage: (force?: boolean) => Promise<void>
}

/**
 * The Codex Account list and usage from the shared quota store. Every surface
 * reads the same cache; the unified startup scheduler owns periodic probing.
 */
export function useCodexAccounts(
  options: { enabled?: boolean; usage?: boolean } = {}
): CodexAccountsState {
  const enabled = options.enabled ?? true
  const withUsage = options.usage ?? false
  const slice = useQuotaStore((s) => s.codex)
  const reload = useQuotaStore((s) => s.reloadCodex)
  const refreshUsage = useQuotaStore((s) => s.refreshCodexUsage)

  useEffect(() => {
    if (!enabled) return
    let active = true
    void reload()
    const unsubscribe = subscribeCodexAccountList((_change?: AccountListChange) => {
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

  return {
    snapshot: slice.snapshot,
    usage: slice.usage,
    loading: slice.loading,
    error: slice.error,
    refreshingUsage: slice.refreshing,
    reload,
    refreshUsage
  }
}
