import type {
  ClaudeAccountsSnapshot,
  ClaudeAccountUsage
} from '@shared/types/claude-accounts.types'
import { useEffect } from 'react'
import type { AccountListChange } from '@/lib/account-list-change'
import { subscribeClaudeAccountList } from '@/lib/claude-account-list'
import { useQuotaStore } from '@/stores/quota-store'

/** The host caches usage for 5 minutes, so polling faster gains nothing. */
export const CLAUDE_USAGE_POLL_MS = 5 * 60 * 1000

export interface ClaudeAccountsState {
  snapshot: ClaudeAccountsSnapshot | null
  /** Latest usage read per Account id. */
  usage: Record<string, ClaudeAccountUsage>
  loading: boolean
  /** Why the Account list could not be read. */
  error: string | null
  refreshingUsage: boolean
  reload: () => Promise<void>
  refreshUsage: (force?: boolean) => Promise<void>
}

/** Read the Account list again in every mounted {@link useClaudeAccounts}. */
export function reloadClaudeAccounts(): void {
  void useQuotaStore.getState().reloadClaude()
}

/**
 * The Claude Account list and usage from the shared quota store. Every surface
 * reads the same cache; the unified startup scheduler owns periodic probing.
 */
export function useClaudeAccounts(
  options: { usage?: boolean; enabled?: boolean } = {}
): ClaudeAccountsState {
  const withUsage = options.usage ?? true
  const enabled = options.enabled ?? true
  const slice = useQuotaStore((s) => s.claude)
  const reload = useQuotaStore((s) => s.reloadClaude)
  const refreshUsage = useQuotaStore((s) => s.refreshClaudeUsage)

  useEffect(() => {
    if (!enabled) return
    let active = true
    void reload()
    const unsubscribe = subscribeClaudeAccountList((_change?: AccountListChange) => {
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
