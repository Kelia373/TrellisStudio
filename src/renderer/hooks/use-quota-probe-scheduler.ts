import { useEffect } from 'react'
import { useAppSettingsLoaded, useQuotaProbeInterval } from '@/stores/app-settings-store'
import { useQuotaStore } from '@/stores/quota-store'
import { type QuotaProbeInterval, quotaProbeIntervalMs } from '@/types/settings'

/**
 * One unified quota probe pass across every activated OAuth and API account.
 * Account lists are refreshed first so the probe set matches signed-in/enabled
 * accounts, then usage/quota cache is read with the shared store updated.
 */
export async function probeAllActivatedQuotas(force = true): Promise<void> {
  const store = useQuotaStore.getState()
  await Promise.allSettled([
    (async () => {
      await store.reloadAntigravity()
      const state = useQuotaStore.getState()
      const targets = (state.antigravity.snapshot?.accounts ?? []).filter(
        (account) =>
          account.signedIn !== false && state.antigravity.usage[account.id]?.status !== 'signed_out'
      )
      await Promise.allSettled(targets.map((account) => state.checkAntigravityUsage(account.id)))
      await useQuotaStore.getState().refreshAntigravityUsage(force)
    })(),
    (async () => {
      await store.reloadClaude()
      await useQuotaStore.getState().refreshClaudeUsage(force)
    })(),
    (async () => {
      await store.reloadCodex()
      await useQuotaStore.getState().refreshCodexUsage(force)
    })(),
    (async () => {
      await store.reloadCommandCode()
      await useQuotaStore.getState().refreshCommandCodeUsage(force)
    })(),
    useQuotaStore.getState().probeApiAccounts()
  ])
}

/**
 * Software-lifetime quota probe scheduler. Mount once at the app root; it runs
 * the first synchronous probe as soon as settings are loaded and then follows
 * the persisted `quotaProbeInterval` (default every 5 minutes; manual disables
 * the timer while startup still performs the initial probe).
 */
export function useQuotaProbeScheduler(
  sectionId?: string,
  initialProbe: typeof probeAllActivatedQuotas = probeAllActivatedQuotas
): void {
  const loaded = useAppSettingsLoaded()
  const interval = useQuotaProbeInterval()

  useEffect(() => {
    // Tests or embedded callers can scope a scheduler instance with a unique
    // sectionId; the app root passes none.
    const key = sectionId ?? 'app'
    const scope = probeScopes
    let entry = scope.get(key)
    if (!entry) {
      entry = { probed: false }
      scope.set(key, entry)
    }
    if (!loaded) return
    if (!entry.probed) {
      entry.probed = true
      void initialProbe(false)
    }
    const ms = quotaProbeIntervalMs(interval as QuotaProbeInterval)
    if (ms === null) return
    const timer = setInterval(() => {
      void initialProbe(true)
    }, ms)
    return () => clearInterval(timer)
  }, [loaded, interval, initialProbe, sectionId])

  useEffect(
    () => () => {
      if (sectionId) probeScopes.delete(sectionId)
    },
    [sectionId]
  )
}

const probeScopes = new Map<string, { probed: boolean }>()

/** Test helper: allow a fresh startup probe in the same module instance. */
export function resetQuotaProbeSchedulerForTests(): void {
  probeScopes.clear()
}
