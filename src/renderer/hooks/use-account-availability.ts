import { useEffect } from 'react'
import { subscribeAntigravityAccountList } from '@/lib/antigravity-account-list'
import { useApiProvidersRevision } from '@/lib/api-provider-events'
import { subscribeClaudeAccountList } from '@/lib/claude-account-list'
import { subscribeCodexAccountList } from '@/lib/codex-account-list'
import { subscribeCommandCodeAccountList } from '@/lib/commandcode-account-list'
import { type AccountAvailabilitySlice, useQuotaStore } from '@/stores/quota-store'

/**
 * Subscribe to the host's unified account availability snapshot in
 * `quota-store` (Item 234). Every selector and routing surface reads this one
 * slice; account-list and API-provider changes refresh it immediately.
 */
export function useAccountAvailability(): AccountAvailabilitySlice {
  const slice = useQuotaStore((state) => state.availability)
  const reload = useQuotaStore((state) => state.reloadAccountAvailability)
  const apiLoaded = useQuotaStore((state) => state.api.loaded)
  const loadApiProviders = useQuotaStore((state) => state.loadApiProviders)
  const providersRevision = useApiProvidersRevision()

  useEffect(() => {
    void providersRevision
    void reload()
  }, [reload, providersRevision])

  useEffect(() => {
    if (!apiLoaded) void loadApiProviders()
  }, [apiLoaded, loadApiProviders])

  useEffect(() => {
    const refresh = (): void => {
      void reload()
    }
    const unsubscribeAntigravity = subscribeAntigravityAccountList(refresh)
    const unsubscribeClaude = subscribeClaudeAccountList(refresh)
    const unsubscribeCodex = subscribeCodexAccountList(refresh)
    const unsubscribeCommandCode = subscribeCommandCodeAccountList(refresh)
    window.addEventListener('focus', refresh)
    const onVisibility = (): void => {
      if (document.visibilityState !== 'hidden') refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      unsubscribeAntigravity()
      unsubscribeClaude()
      unsubscribeCodex()
      unsubscribeCommandCode()
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [reload])

  return slice
}
