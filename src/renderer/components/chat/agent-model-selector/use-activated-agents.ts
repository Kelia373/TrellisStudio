import { useEffect, useMemo, useState } from 'react'
import { useAntigravityAccounts } from '@/hooks/use-antigravity-accounts'
import { useClaudeAccounts } from '@/hooks/use-claude-accounts'
import { useCodexAccounts } from '@/hooks/use-codex-accounts'
import { useCommandCodeAccounts } from '@/hooks/use-commandcode-accounts'
import { canonicalAgentId, sameAgentId } from '@/lib/agents/agent-aliases'
import {
  apiProviderEffectiveAgentId,
  providerForAgentConfigId
} from '@/lib/agents/provider-agent-sync'
import { registryConfigId } from '@/lib/agents/registry-config-id'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import { useApiProvidersRevision } from '@/lib/api-provider-events'
import type { ApiProviderView } from '@/lib/api-providers'
import { listApiProviders } from '@/lib/api-providers'

/**
 * The agents activated by an account in Settings → Accounts.
 *
 * OAuth providers activate their ACP agent when at least one account is
 * signed in; saved API accounts activate the agent body they bind to. Until
 * at least one source has resolved, `loaded` stays false and callers keep
 * their existing catalogue (fail-open only for unknown, never for a resolved
 * inactive provider).
 */
export interface ActivatedAgents {
  loaded: boolean
  /** Canonical agent ids activated by signed-in OAuth accounts. */
  oauthActiveAgentIds: ReadonlySet<string>
  /** Canonical agent ids activated by saved API accounts. */
  apiActiveAgentIds: ReadonlySet<string>
}

function signedIn(snapshot: unknown): { loaded: boolean; active: boolean } {
  if (!snapshot || typeof snapshot !== 'object') return { loaded: false, active: false }
  const accounts = (snapshot as { accounts?: unknown }).accounts
  if (!Array.isArray(accounts)) return { loaded: false, active: false }
  return {
    loaded: true,
    active: accounts.some(
      (account) =>
        account !== null &&
        typeof account === 'object' &&
        (account as { signedIn?: unknown }).signedIn === true
    )
  }
}

export function useActivatedAgents(): ActivatedAgents {
  const claude = useClaudeAccounts({ usage: false })
  const codex = useCodexAccounts({ usage: false })
  const antigravity = useAntigravityAccounts({ usage: false })
  const commandCode = useCommandCodeAccounts({ usage: false })
  const providersRevision = useApiProvidersRevision()
  const [apiProviders, setApiProviders] = useState<{
    loaded: boolean
    providers: ApiProviderView[]
  }>({ loaded: false, providers: [] })

  useEffect(() => {
    // Re-read providers whenever an API account is saved/probed/deleted.
    void providersRevision
    let cancelled = false
    const refresh = (): void => {
      void listApiProviders()
        .then((outcome) => {
          if (cancelled) return
          if (outcome.ok && Array.isArray(outcome.data)) {
            setApiProviders({ loaded: true, providers: outcome.data })
          }
        })
        .catch(() => {
          // Unknown/offline account stores do not activate an agent by guess.
        })
    }
    refresh()
    const onFocus = (): void => refresh()
    const onVisibility = (): void => {
      if (document.visibilityState !== 'hidden') refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      cancelled = true
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [providersRevision])

  const oauth = useMemo(() => {
    const sources = [
      ['claude-acp', signedIn(claude.snapshot)],
      ['codex-acp', signedIn(codex.snapshot)],
      ['antigravity-acp', signedIn(antigravity.snapshot)],
      ['command-code-acp', signedIn(commandCode.snapshot)]
    ] as const
    const active = new Set<string>()
    let loaded = false
    for (const [agentId, state] of sources) {
      if (state.loaded) loaded = true
      if (state.active) active.add(canonicalAgentId(agentId))
    }
    return { loaded, active }
  }, [claude.snapshot, codex.snapshot, antigravity.snapshot, commandCode.snapshot])

  const api = useMemo(() => {
    const active = new Set<string>()
    for (const provider of apiProviders.providers) {
      if (provider.enabled === false) continue
      active.add(canonicalAgentId(apiProviderEffectiveAgentId(provider)))
    }
    return { loaded: apiProviders.loaded, active }
  }, [apiProviders])

  return useMemo(
    () => ({
      loaded: oauth.loaded || api.loaded,
      oauthActiveAgentIds: oauth.active,
      apiActiveAgentIds: api.active
    }),
    [oauth, api]
  )
}

function entryMatchesAgentId(entry: SupportedAcpAgentEntry, agentId: string): boolean {
  const candidates = [entry.id, entry.configId, entry.config?.id, entry.config?.templateId].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  )
  const canonical = canonicalAgentId(agentId)
  const registryId = registryConfigId(agentId)
  return candidates.some(
    (candidate) =>
      candidate === agentId ||
      candidate === canonical ||
      candidate === registryId ||
      sameAgentId(candidate, agentId)
  )
}

/**
 * Filter the selector's candidate entries to agents that have an activated
 * account. Custom user-added ACP agents stay available; a current chat's
 * existing agent is always kept as its own fallback so an old conversation
 * still renders its model. When no account source has resolved, returns the
 * catalogue unchanged (unknown is not a confirmed inactive account) unless
 * `strict` is set — model selector entry points pass strict so the first frame
 * never flashes an inactive agent before account resolution settles.
 */
export function filterActivatedAgentEntries(
  entries: readonly SupportedAcpAgentEntry[],
  activation: ActivatedAgents,
  currentConfigId: string | null,
  options?: { strict?: boolean }
): SupportedAcpAgentEntry[] {
  if (!activation.loaded && !options?.strict) return [...entries]
  return entries.filter((entry) => {
    if (
      currentConfigId &&
      (entry.configId === currentConfigId ||
        entry.config?.id === currentConfigId ||
        sameAgentId(entry.configId, currentConfigId) ||
        (entry.config != null && sameAgentId(entry.config.id, currentConfigId)))
    ) {
      return true
    }
    for (const agentId of activation.apiActiveAgentIds) {
      if (entryMatchesAgentId(entry, agentId)) return true
    }
    const provider =
      providerForAgentConfigId(entry.id) ??
      providerForAgentConfigId(entry.configId) ??
      providerForAgentConfigId(entry.config?.id ?? null) ??
      providerForAgentConfigId(entry.config?.templateId ?? null)
    if (provider) {
      const providerId =
        provider === 'antigravity'
          ? 'antigravity-acp'
          : provider === 'claude'
            ? 'claude-acp'
            : provider === 'codex'
              ? 'codex-acp'
              : 'command-code-acp'
      return activation.oauthActiveAgentIds.has(canonicalAgentId(providerId))
    }
    if (entry.source === 'custom' && entry.config != null) return true
    return false
  })
}
