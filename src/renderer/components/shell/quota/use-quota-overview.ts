import { useCallback, useMemo, useState } from 'react'
import { useAntigravityAccounts } from '@/hooks/use-antigravity-accounts'
import { useClaudeAccounts } from '@/hooks/use-claude-accounts'
import { useCodexAccounts } from '@/hooks/use-codex-accounts'
import { useCommandCodeAccounts } from '@/hooks/use-commandcode-accounts'
import { logFrontendError } from '@/lib/log-api'
import {
  buildAntigravitySummary,
  buildClaudeSummary,
  buildCodexSummary,
  buildCommandCodeSummary,
  overallQuotaTrigger,
  type ProviderQuotaSummary,
  type QuotaDensity,
  type QuotaDisplayMode,
  type QuotaProviderId,
  type QuotaTriggerSummary
} from './quota-summary'

const STORAGE_MODE_KEY = 'troupe.quota.displayMode'
const STORAGE_DENSITY_KEY = 'troupe.quota.density'

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw && (allowed as readonly string[]).includes(raw)) return raw as T
  } catch {
    // Ignore storage access errors in private/restricted contexts.
  }
  return fallback
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Best-effort preference persistence.
  }
}

export interface QuotaOverviewState {
  providers: ProviderQuotaSummary[]
  trigger: QuotaTriggerSummary
  refreshing: boolean
  displayMode: QuotaDisplayMode
  density: QuotaDensity
  toggleDisplayMode: () => void
  setDensity: (next: QuotaDensity) => void
  refreshAll: (force?: boolean) => Promise<void>
  refreshProvider: (id: QuotaProviderId, force?: boolean) => Promise<void>
}

/**
 * Aggregates Claude Code, Codex and Antigravity account quota reads for the
 * Rail footer trigger and its two-level popover. The host caches usage reads
 * for 5 minutes, so mounting alongside the Rail stays cheap.
 */
export function useQuotaOverview(): QuotaOverviewState {
  const claude = useClaudeAccounts({ usage: true })
  const codex = useCodexAccounts({ usage: true })
  const antigravity = useAntigravityAccounts({ usage: true })
  const commandcode = useCommandCodeAccounts({ usage: true })

  const [displayMode, setDisplayMode] = useState<QuotaDisplayMode>(() =>
    readStored(STORAGE_MODE_KEY, ['remaining', 'used'] as const, 'remaining')
  )
  const [density, setDensityState] = useState<QuotaDensity>(() =>
    readStored(STORAGE_DENSITY_KEY, ['detailed', 'compact'] as const, 'detailed')
  )

  const toggleDisplayMode = useCallback(() => {
    setDisplayMode((prev) => {
      const next = prev === 'remaining' ? 'used' : 'remaining'
      writeStored(STORAGE_MODE_KEY, next)
      return next
    })
  }, [])

  const setDensity = useCallback((next: QuotaDensity) => {
    setDensityState(next)
    writeStored(STORAGE_DENSITY_KEY, next)
  }, [])

  const refreshAll = useCallback(
    async (force = true) => {
      void logFrontendError({
        level: 'info',
        source: 'RailQuotaPopover',
        message: `[quota] refresh all providers (force=${String(force)})`
      })
      const results = await Promise.allSettled([
        antigravity.refreshUsage(force),
        claude.refreshUsage(force),
        codex.refreshUsage(force),
        commandcode.refreshUsage(force)
      ])
      const failures = results.filter((r) => r.status === 'rejected').length
      if (failures > 0) {
        void logFrontendError({
          level: 'warn',
          source: 'RailQuotaPopover',
          message: `[quota] ${failures} provider usage refresh(es) failed`
        })
      }
    },
    [antigravity.refreshUsage, claude.refreshUsage, codex.refreshUsage, commandcode.refreshUsage]
  )

  const refreshProvider = useCallback(
    async (id: QuotaProviderId, force = true) => {
      void logFrontendError({
        level: 'info',
        source: 'RailQuotaPopover',
        message: `[quota] refresh provider=${id} (force=${String(force)})`
      })
      try {
        if (id === 'antigravity') await antigravity.refreshUsage(force)
        else if (id === 'claude') await claude.refreshUsage(force)
        else if (id === 'codex') await codex.refreshUsage(force)
        else await commandcode.refreshUsage(force)
      } catch (err) {
        void logFrontendError({
          level: 'warn',
          source: 'RailQuotaPopover',
          message: `[quota] provider=${id} refresh failed: ${err instanceof Error ? err.message : String(err)}`
        })
      }
    },
    [antigravity.refreshUsage, claude.refreshUsage, codex.refreshUsage, commandcode.refreshUsage]
  )

  const providers = useMemo<ProviderQuotaSummary[]>(
    () => [
      buildAntigravitySummary(antigravity.snapshot, antigravity.usage, {
        loading: antigravity.loading,
        refreshing: antigravity.refreshingUsage,
        error: antigravity.error
      }),
      buildClaudeSummary(claude.snapshot, claude.usage, {
        loading: claude.loading,
        refreshing: claude.refreshingUsage,
        error: claude.error
      }),
      buildCodexSummary(codex.snapshot, codex.usage, {
        loading: codex.loading,
        refreshing: codex.refreshingUsage,
        error: codex.error
      }),
      buildCommandCodeSummary(commandcode.snapshot, commandcode.usage, {
        loading: commandcode.loading,
        refreshing: commandcode.refreshingUsage,
        error: commandcode.error
      })
    ],
    [
      antigravity.snapshot,
      antigravity.usage,
      antigravity.loading,
      antigravity.refreshingUsage,
      antigravity.error,
      claude.snapshot,
      claude.usage,
      claude.loading,
      claude.refreshingUsage,
      claude.error,
      codex.snapshot,
      codex.usage,
      codex.loading,
      codex.refreshingUsage,
      codex.error,
      commandcode.snapshot,
      commandcode.usage,
      commandcode.loading,
      commandcode.refreshingUsage,
      commandcode.error
    ]
  )

  // A provider is listed only while one of its accounts is confirmed signed in.
  // "Not signed out" is not enough: an account the host could not confirm (or
  // a provider with no accounts at all) has nothing to query, and the user does
  // not want a signed-out provider occupying a row.
  const active = useMemo(
    () =>
      providers.filter((provider) => {
        const accounts = provider.activeAccount
          ? [provider.activeAccount, ...provider.savedAccounts]
          : provider.savedAccounts
        return accounts.some((account) => account.activated)
      }),
    [providers]
  )

  const trigger = useMemo(() => overallQuotaTrigger(active, displayMode), [active, displayMode])
  const refreshing =
    antigravity.refreshingUsage ||
    claude.refreshingUsage ||
    codex.refreshingUsage ||
    commandcode.refreshingUsage

  return {
    providers: active,
    trigger,
    refreshing,
    displayMode,
    density,
    toggleDisplayMode,
    setDensity,
    refreshAll,
    refreshProvider
  }
}
