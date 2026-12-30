import { useCallback, useMemo, useState } from 'react'
import { useShallow } from 'zustand/shallow'
import { useAntigravityAccounts } from '@/hooks/use-antigravity-accounts'
import { useClaudeAccounts } from '@/hooks/use-claude-accounts'
import { useCodexAccounts } from '@/hooks/use-codex-accounts'
import { useCommandCodeAccounts } from '@/hooks/use-commandcode-accounts'
import { cachedLastSelectedAgentId } from '@/lib/agents/last-selected-agent'
import { isApiProviderSchedulable } from '@/lib/api-provider-compat'
import { logFrontendError } from '@/lib/log-api'
import { useWorkspaceRouteStore } from '@/lib/workspace-route'
import { type AcpState, useAcpStore } from '@/stores/acp-store'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { useQuotaStore } from '@/stores/quota-store'
import { findPaneById, useWorkspaceStore } from '@/stores/workspace-store'
import {
  buildAntigravitySummary,
  buildApiProviderSummary,
  buildClaudeSummary,
  buildCodexSummary,
  buildCommandCodeSummary,
  overallQuotaTrigger,
  type ProviderQuotaSummary,
  type QuotaDensity,
  type QuotaDisplayMode,
  type QuotaProviderId,
  type QuotaTriggerSummary,
  quotaProviderForAgentId,
  quotaTriggerForProvider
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

export type QuotaOverviewStatus = 'loading' | 'ready' | 'empty' | 'error'

export interface QuotaOverviewState {
  providers: ProviderQuotaSummary[]
  /**
   * The home list state: ready lists only bound providers; empty, loading and
   * error stand in when no bound provider can be listed.
   */
  status: QuotaOverviewStatus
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
 * The agent config a session runs now: an armed switch target wins, then the
 * live agent's config, the launch placeholder's config and finally the saved
 * history index entry.
 */
export function quotaSessionAgentConfigId(
  state: Pick<AcpState, 'sessions' | 'configToLiveAgent' | 'sessionIndex'>,
  sessionId: string
): string | null {
  const session = state.sessions?.[sessionId]
  const switchingTo = session?.switching?.toConfigId
  if (switchingTo) return switchingTo
  if (session?.agentId) {
    for (const [key, id] of Object.entries(state.configToLiveAgent ?? {})) {
      if (id === session.agentId) return key.split('\0')[0] || null
    }
  }
  if (session?.launchConfigId) return session.launchConfigId
  return state.sessionIndex?.find((entry) => entry.id === sessionId)?.agentConfigId ?? null
}

/**
 * The agent the visible conversation/composer is bound to: an open chat tab
 * (or quick chat), its armed switch target, or the agent selected in the
 * quick/new-chat draft. Null outside a conversation context.
 */
function useQuotaConversationAgentConfigId(): string | null {
  const quick = useQuickChatStore((s) => s.view)
  const onWorkspaceRoute = useWorkspaceRouteStore((s) => s.onWorkspaceRoute)
  const paneContext = useWorkspaceStore(
    useShallow((s) => {
      const pane = findPaneById(s.root, s.activePaneId)
      if (pane?.type !== 'leaf') return { kind: 'none' as const, sessionId: null }
      if (s.agentLauncherPaneId === s.activePaneId || pane.tabs.length === 0) {
        return { kind: 'draft' as const, sessionId: null }
      }
      const tab = pane.tabs.find((item) => item.id === pane.activeTabId)
      return tab?.type === 'agent-chat'
        ? { kind: 'session' as const, sessionId: tab.sessionId }
        : { kind: 'none' as const, sessionId: null }
    })
  )

  let activeSessionId: string | null = null
  let draft = false
  if (quick.mode === 'chat') {
    activeSessionId = quick.sessionId
  } else if (quick.mode === 'launcher') {
    draft = true
  } else if (onWorkspaceRoute) {
    if (paneContext.kind === 'session') activeSessionId = paneContext.sessionId
    else if (paneContext.kind === 'draft') draft = true
  }

  const sessionConfigId = useAcpStore((s) =>
    activeSessionId ? quotaSessionAgentConfigId(s, activeSessionId) : null
  )
  const draftConfigId = useAcpStore((s) => s.selectedAgentConfigId ?? null)
  if (activeSessionId) {
    if (sessionConfigId) return sessionConfigId
    // A quick chat that has just opened may not have its session record yet:
    // the quick draft's selected agent is the best current hint.
    return quick.mode === 'chat' ? (draftConfigId ?? cachedLastSelectedAgentId()) : null
  }
  if (draft) return draftConfigId ?? cachedLastSelectedAgentId()
  return null
}

/**
 * Aggregates Claude Code, Codex, Antigravity and Command Code account quota
 * reads for the Rail footer trigger and its two-level popover. The trigger
 * follows the active chat's provider when it has quota data and otherwise
 * falls back to the tightest active provider. The host caches usage reads for
 * 5 minutes, so mounting alongside the Rail stays cheap.
 */
export function useQuotaOverview(): QuotaOverviewState {
  const claude = useClaudeAccounts({ usage: true })
  const codex = useCodexAccounts({ usage: true })
  const antigravity = useAntigravityAccounts({ usage: true })
  const commandcode = useCommandCodeAccounts({ usage: true })
  const apiProviders = useQuotaStore((s) => s.api.providers)
  const apiQuotas = useQuotaStore((s) => s.api.quotas)
  const apiLoading = useQuotaStore((s) => s.api.loading)
  const apiError = useQuotaStore((s) => s.api.error)
  const apiRefreshing = useQuotaStore((s) => s.api.refreshing)
  const probeApiAccounts = useQuotaStore((s) => s.probeApiAccounts)
  const refreshApiQuota = useQuotaStore((s) => s.refreshApiQuota)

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

  const refreshAntigravity = useCallback(
    async (force = true) => {
      // Align with AntigravityProviderSettings: a fresh check must run per
      // signed-in account (the host's cached usage snapshot alone stays stale).
      const accounts = antigravity.snapshot?.accounts ?? []
      const targets = accounts.filter(
        (account) =>
          account.signedIn !== false && antigravity.usage[account.id]?.status !== 'signed_out'
      )
      let failure: unknown
      if (targets.length > 0 && typeof antigravity.checkUsage === 'function') {
        const results = await Promise.allSettled(
          targets.map((account) => antigravity.checkUsage(account.id))
        )
        failure = results.find((result) => result.status === 'rejected')?.reason
      }
      // Refresh the account snapshot and usage list after the checks land.
      await antigravity.reload()
      await antigravity.refreshUsage(force)
      if (failure !== undefined) throw failure
    },
    [
      antigravity.snapshot,
      antigravity.usage,
      antigravity.checkUsage,
      antigravity.reload,
      antigravity.refreshUsage
    ]
  )

  const refreshAll = useCallback(
    async (force = true) => {
      void logFrontendError({
        level: 'info',
        source: 'RailQuotaPopover',
        message: `[quota] refresh all providers (force=${String(force)})`
      })
      const results = await Promise.allSettled([
        refreshAntigravity(force),
        claude.reload(),
        codex.reload(),
        commandcode.reload(),
        claude.refreshUsage(force),
        codex.refreshUsage(force),
        commandcode.refreshUsage(force),
        probeApiAccounts(force)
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
    [
      refreshAntigravity,
      claude.reload,
      claude.refreshUsage,
      codex.reload,
      codex.refreshUsage,
      commandcode.reload,
      commandcode.refreshUsage,
      probeApiAccounts
    ]
  )

  const refreshProvider = useCallback(
    async (id: QuotaProviderId, force = true) => {
      void logFrontendError({
        level: 'info',
        source: 'RailQuotaPopover',
        message: `[quota] refresh provider=${id} (force=${String(force)})`
      })
      try {
        if (id === 'antigravity') await refreshAntigravity(force)
        else if (id === 'claude') await claude.refreshUsage(force)
        else if (id === 'codex') await codex.refreshUsage(force)
        else if (id === 'commandcode') await commandcode.refreshUsage(force)
        else if (id.startsWith('api:')) await refreshApiQuota(id.slice(4))
      } catch (err) {
        void logFrontendError({
          level: 'warn',
          source: 'RailQuotaPopover',
          message: `[quota] provider=${id} refresh failed: ${err instanceof Error ? err.message : String(err)}`
        })
      }
    },
    [
      refreshAntigravity,
      claude.refreshUsage,
      codex.refreshUsage,
      commandcode.refreshUsage,
      refreshApiQuota
    ]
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
      }),
      ...apiProviders.filter(isApiProviderSchedulable).map((provider) =>
        buildApiProviderSummary(provider, apiQuotas[provider.id], {
          loading: apiLoading,
          refreshing: apiRefreshing,
          error: apiError
        })
      )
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
      commandcode.error,
      apiProviders,
      apiQuotas,
      apiLoading,
      apiRefreshing,
      apiError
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

  const status = useMemo<QuotaOverviewStatus>(() => {
    if (active.length > 0) return 'ready'
    const sources = [
      { loading: antigravity.loading, error: antigravity.error, snapshot: antigravity.snapshot },
      { loading: claude.loading, error: claude.error, snapshot: claude.snapshot },
      { loading: codex.loading, error: codex.error, snapshot: codex.snapshot },
      {
        loading: commandcode.loading,
        error: commandcode.error,
        snapshot: commandcode.snapshot
      }
    ]
    if (sources.some((source) => source.loading)) return 'loading'
    if (sources.some((source) => source.error !== null || source.snapshot === null)) return 'error'
    return 'empty'
  }, [
    active,
    antigravity.loading,
    antigravity.error,
    antigravity.snapshot,
    claude.loading,
    claude.error,
    claude.snapshot,
    codex.loading,
    codex.error,
    codex.snapshot,
    commandcode.loading,
    commandcode.error,
    commandcode.snapshot
  ])

  const conversationAgentConfigId = useQuotaConversationAgentConfigId()
  const conversationProviderId = useMemo(
    () => quotaProviderForAgentId(conversationAgentConfigId),
    [conversationAgentConfigId]
  )
  const trigger = useMemo(() => {
    const focused = conversationProviderId
      ? (active.find((provider) => provider.id === conversationProviderId) ?? null)
      : null
    return quotaTriggerForProvider(focused, displayMode) ?? overallQuotaTrigger(active, displayMode)
  }, [active, conversationProviderId, displayMode])
  const refreshing =
    antigravity.refreshingUsage ||
    (antigravity.checkingAccountIds?.size ?? 0) > 0 ||
    claude.refreshingUsage ||
    codex.refreshingUsage ||
    commandcode.refreshingUsage ||
    apiRefreshing

  return {
    providers: active,
    status,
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
