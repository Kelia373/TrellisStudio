import { useMemo } from 'react'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import {
  type AccountAvailabilitySnapshot,
  accountsForAgent,
  accountsForProvider,
  isAccountUsable
} from '@/lib/account-availability'
import { canonicalAgentId, sameAgentId } from '@/lib/agents/agent-aliases'
import { providerForAgentConfigId } from '@/lib/agents/provider-agent-sync'
import { registryConfigId } from '@/lib/agents/registry-config-id'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

/**
 * The agents activated by an account in Settings → Accounts.
 *
 * Every value here is a projection of the host's unified account availability
 * snapshot (Item 234): an OAuth provider activates its ACP agent only when it
 * has at least one signed-in account, and an API account activates its bound
 * agent body only when it is enabled AND has an API key. No component probes
 * account APIs on its own.
 */
export interface ActivatedAgents {
  loaded: boolean
  /** Canonical agent ids activated by signed-in OAuth accounts. */
  oauthActiveAgentIds: ReadonlySet<string>
  /** Canonical agent ids activated by saved API accounts. */
  apiActiveAgentIds: ReadonlySet<string>
  /** The unified snapshot backing these sets (absent in legacy test doubles). */
  snapshot?: AccountAvailabilitySnapshot | null
}

/**
 * The three consumers of agent availability, kept explicit so display-only
 * history is never mistaken for an executable/saveable choice.
 */
export type AgentSelectionPurpose = 'default-config' | 'history' | 'schedule'

export interface FilterActivatedAgentOptions {
  /**
   * Never fail open while account resolution is still pending. Model
   * selectors and bot creation pass strict; a historical read may fail open
   * only when no source has resolved yet.
   */
  strict?: boolean
  /**
   * - `default-config`: new bot / editable default binding; only executable
   *   accounts are offered and an inactive current binding is not exempted.
   * - `history`: read-only display of an existing chat/bot binding; the
   *   current inactive agent stays visible, marked read-only with a reason.
   * - `schedule`: actual execution/scheduling; only executable accounts.
   */
  purpose?: AgentSelectionPurpose
}

export function useActivatedAgents(): ActivatedAgents {
  const availability = useAccountAvailability()
  return useMemo(() => {
    const snapshot = availability.snapshot
    const oauthActiveAgentIds = new Set<string>()
    const apiActiveAgentIds = new Set<string>()
    for (const account of snapshot.accounts) {
      if (!isAccountUsable(account)) continue
      const agentId = canonicalAgentId(account.agentId)
      if (account.provider === 'api') apiActiveAgentIds.add(agentId)
      else oauthActiveAgentIds.add(agentId)
    }
    return {
      loaded: availability.loaded,
      oauthActiveAgentIds,
      apiActiveAgentIds,
      snapshot
    }
  }, [availability.loaded, availability.snapshot])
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

function entryMatchesConfig(entry: SupportedAcpAgentEntry, configId: string): boolean {
  const base = configId.replace(/::bot:[^:]+$/, '')
  return (
    entry.configId === configId ||
    entry.config?.id === configId ||
    entry.configId === base ||
    entry.config?.id === base ||
    sameAgentId(entry.configId, base) ||
    (entry.config != null && sameAgentId(entry.config.id, base))
  )
}

function entryOAuthProvider(entry: SupportedAcpAgentEntry): string | null {
  const provider =
    providerForAgentConfigId(entry.id) ??
    providerForAgentConfigId(entry.configId) ??
    providerForAgentConfigId(entry.config?.id ?? null) ??
    providerForAgentConfigId(entry.config?.templateId ?? null)
  if (provider) return provider
  const candidates = [entry.id, entry.configId, entry.config?.id, entry.config?.templateId]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const canonical = canonicalAgentId(candidate)
    if (canonical === 'claude-acp') return 'claude'
    if (canonical === 'codex-acp') return 'codex'
    if (canonical === 'antigravity-acp') return 'antigravity'
    if (canonical === 'command-code-acp') return 'commandcode'
  }
  return null
}

function entryIsActive(entry: SupportedAcpAgentEntry, activation: ActivatedAgents): boolean {
  for (const agentId of activation.apiActiveAgentIds) {
    if (entryMatchesAgentId(entry, agentId)) return true
  }
  const snapshot = activation.snapshot
  if (snapshot) {
    const byAgent = [entry.id, entry.configId, entry.config?.id, entry.config?.templateId].filter(
      (value): value is string => typeof value === 'string' && value.length > 0
    )
    if (
      byAgent.some((id) => accountsForAgent(snapshot, id).some(isAccountUsable)) &&
      // API accounts activate through apiActiveAgentIds above; OAuth accounts
      // are checked here against the snapshot's real accounts.
      byAgent.some((id) =>
        accountsForAgent(snapshot, id).some(
          (account) => account.provider !== 'api' && isAccountUsable(account)
        )
      )
    ) {
      return true
    }
  }
  const provider = entryOAuthProvider(entry)
  if (provider) {
    const agentId =
      provider === 'antigravity'
        ? 'antigravity-acp'
        : provider === 'claude'
          ? 'claude-acp'
          : provider === 'codex'
            ? 'codex-acp'
            : 'command-code-acp'
    if (snapshot) {
      if (accountsForProvider(snapshot, provider).some(isAccountUsable)) return true
    }
    if (activation.oauthActiveAgentIds.has(canonicalAgentId(agentId))) {
      // Without a snapshot (legacy test double) the set is authoritative.
      if (!snapshot) return true
    }
    // Never fall back to the set when the snapshot says the provider has no
    // usable account.
    if (snapshot) return false
  }
  if (entry.source === 'custom' && entry.config != null) return true
  return false
}

function entryUnavailableReason(
  entry: SupportedAcpAgentEntry,
  activation: ActivatedAgents
): string | null {
  const snapshot = activation.snapshot
  if (snapshot) {
    const provider = entryOAuthProvider(entry)
    if (provider) {
      const accounts = accountsForProvider(snapshot, provider)
      if (accounts.length > 0) {
        if (accounts.some(isAccountUsable)) return null
        return (
          accounts.find((account) => !account.canCreateSession)?.unavailableReason ??
          `No signed-in ${provider} account is available`
        )
      }
      return `No signed-in ${provider} account is available`
    }
    const apiAccounts = snapshot.accounts.filter((account) => account.provider === 'api')
    const matching = apiAccounts.filter((account) => entryMatchesAgentId(entry, account.agentId))
    if (matching.length > 0) {
      if (matching.some(isAccountUsable)) return null
      return (
        matching.find((account) => !account.canCreateSession)?.unavailableReason ??
        'No enabled API account with a valid API key is available'
      )
    }
  }
  return 'No activated account is available for this agent'
}

/**
 * Filter the selector's candidate entries by the explicit selection purpose.
 *
 * - `default-config` / `schedule`: only agents with a usable account (custom
 *   agents stay available); a current inactive binding is never exempted.
 * - `history`: the current bound agent stays visible even when inactive, but
 *   is marked `selectionReadOnly` with its unavailable reason, so it cannot
 *   be selected as a new valid choice.
 *
 * When no account source has resolved, non-strict callers receive the
 * catalogue unchanged (unknown is not a confirmed inactive account).
 */
export function filterActivatedAgentEntries(
  entries: readonly SupportedAcpAgentEntry[],
  activation: ActivatedAgents,
  currentConfigId: string | null,
  options?: FilterActivatedAgentOptions
): SupportedAcpAgentEntry[] {
  const purpose = options?.purpose ?? 'history'
  if (!activation.loaded && !options?.strict) return [...entries]
  const out: SupportedAcpAgentEntry[] = []
  for (const entry of entries) {
    const active = entryIsActive(entry, activation)
    if (active) {
      out.push(entry)
      continue
    }
    const isCurrent = Boolean(currentConfigId && entryMatchesConfig(entry, currentConfigId))
    if (isCurrent && purpose === 'history') {
      out.push({
        ...entry,
        selectionReadOnly: true,
        selectionUnavailableReason: entryUnavailableReason(entry, activation)
      })
    }
  }
  return out
}

/** Convenience for UI: whether an entry is executable / selectable. */
export function isEntrySelectable(entry: SupportedAcpAgentEntry): boolean {
  return !entry.selectionReadOnly && !entry.selectionUnavailableReason
}
