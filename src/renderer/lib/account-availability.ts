/**
 * Renderer facade for the host's unified account availability snapshot (Item
 * 234). The snapshot is the one truth for whether an OAuth account or API
 * provider can create a session / be routed to; selectors and routing pools
 * consume it through `quota-store` instead of probing account APIs themselves.
 */

import { invoke } from '@tauri-apps/api/core'
import { canonicalAgentId, sameAgentId } from '@/lib/agents/agent-aliases'
import type { EngineBinding } from '@/lib/bots-api'
import { getJson } from '@/lib/ipc/http'
import { AUTO_POOL_ID } from '@/lib/model-pools-api'
import { isTauriContext } from '@/lib/tauri-runtime'

export type AccountStatus =
  | 'signed_in'
  | 'signed_out'
  | 'unknown'
  | 'missing_credentials'
  | 'disabled'

export interface AccountCooldownView {
  status: 'active' | 'cooldown' | 'paused'
  reason?: string
  untilTs?: number
  updatedAt: number
}

export interface AccountAvailability {
  /** Canonical routing-pool/cooldown key (`claude:<id>`, `provider:<id>`, ...). */
  accountKey: string
  /** Real account id (or API provider id), decoupled from agent config ids. */
  accountId: string
  /** Vendor id (`claude`, `codex`, `antigravity`, `commandcode`, `api`). */
  provider: string
  /** Canonical agent id this account can start. */
  agentId: string
  displayName: string
  status: AccountStatus
  isDefault: boolean
  currentAccountId?: string
  canCreateSession: boolean
  canRoute: boolean
  models: string[]
  cooldown?: AccountCooldownView
  unavailableReason?: string
  /** Legacy `agent:<configId>` slot keys that resolve to this account. */
  legacyAccountKeys: string[]
}

export interface AccountAvailabilitySnapshot {
  generatedAt: number
  accounts: AccountAvailability[]
  currentAccounts: Record<string, string>
}

export interface AccountAvailabilityOutcome {
  ok: boolean
  data?: AccountAvailabilitySnapshot
  message?: string
}

export const EMPTY_ACCOUNT_AVAILABILITY: AccountAvailabilitySnapshot = {
  generatedAt: 0,
  accounts: [],
  currentAccounts: {}
}

export async function getAccountAvailability(): Promise<AccountAvailabilityOutcome> {
  try {
    if (isTauriContext()) {
      const data = await invoke<AccountAvailabilitySnapshot>('account_availability_snapshot')
      return { ok: true, data }
    }
    const result = await getJson<AccountAvailabilitySnapshot>('/account-availability')
    if (!result.success) {
      return {
        ok: false,
        message: result.error || result.code || 'Could not read account availability'
      }
    }
    return { ok: true, data: result.data }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

export function accountDisplayName(account: AccountAvailability): string {
  return account.displayName.trim() || account.accountId
}

export function isAccountUsable(account: AccountAvailability | undefined | null): boolean {
  return Boolean(account?.canCreateSession && account.status === 'signed_in')
}

export function isAccountRoutable(account: AccountAvailability | undefined | null): boolean {
  return Boolean(account && isAccountUsable(account) && account.canRoute)
}

export function accountsForProvider(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  provider: string
): AccountAvailability[] {
  return (snapshot?.accounts ?? []).filter((account) => account.provider === provider)
}

/** Usable accounts for a provider: default first, then input order. */
export function usableAccountsForProvider(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  provider: string
): AccountAvailability[] {
  const usable = accountsForProvider(snapshot, provider).filter(isAccountUsable)
  return [
    ...usable.filter((account) => account.isDefault),
    ...usable.filter((account) => !account.isDefault)
  ]
}

export function effectiveAccountForProvider(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  provider: string
): AccountAvailability | null {
  return usableAccountsForProvider(snapshot, provider)[0] ?? null
}

export function accountsForAgent(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  agentId: string | null | undefined
): AccountAvailability[] {
  if (!agentId) return []
  const canonical = canonicalAgentId(agentId)
  return (snapshot?.accounts ?? []).filter((account) => {
    return account.agentId === agentId || sameAgentId(account.agentId, canonical)
  })
}

/** Whether `snapshot` has a usable account matching `agentConfigId`. */
export function hasUsableAccountForAgent(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  agentConfigId: string | null | undefined
): boolean {
  return accountsForAgent(snapshot, agentConfigId).some(isAccountUsable)
}

/**
 * Whether an arbitrary slot account key is controlled by the snapshot. Unknown
 * keys (legacy test fixtures, custom agents) are left to the cooldown-only
 * legacy rule; namespaced keys with no snapshot account are unavailable.
 */
export function slotAccountIsKnown(snapshot: AccountAvailabilitySnapshot, key: string): boolean {
  const trimmed = key.trim()
  if (!trimmed) return false
  if (snapshot.accounts.some((account) => account.accountKey === trimmed)) return true
  if (snapshot.accounts.some((account) => account.legacyAccountKeys.includes(trimmed))) return true
  return false
}

/** The account that serves a slot key; legacy keys prefer the usable account. */
export function resolveSlotAccount(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  key: string
): AccountAvailability | null {
  if (!snapshot) return null
  const trimmed = key.trim()
  if (!trimmed) return null
  const direct = snapshot.accounts.filter((account) => account.accountKey === trimmed)
  const candidates =
    direct.length > 0
      ? direct
      : snapshot.accounts.filter((account) => account.legacyAccountKeys.includes(trimmed))
  if (candidates.length === 0) return null
  return (
    candidates.find((account) => account.isDefault && isAccountUsable(account)) ??
    candidates.find((account) => isAccountUsable(account)) ??
    candidates[0] ??
    null
  )
}

/**
 * Canonical real account key for a slot key or legacy `agent:` alias, using
 * the host-projected account availability snapshot. Unknown keys pass through
 * trimmed (custom/test account identities stay untouched).
 */
export function canonicalAccountKey(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  key: string | null | undefined
): string {
  const trimmed = key?.trim() ?? ''
  if (!trimmed) return ''
  return resolveSlotAccount(snapshot, trimmed)?.accountKey ?? trimmed
}

/**
 * Why a slot's account is unavailable (credential/enablement/removal), or null
 * when credentials are valid. Cooldown is classified separately by routing.
 */
export function slotAccountUnavailableReason(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  key: string
): string | null {
  if (!snapshot) return null
  const trimmed = key.trim()
  if (!trimmed) return 'Routing slot has no account'
  const account = resolveSlotAccount(snapshot, trimmed)
  if (account) {
    if (isAccountUsable(account)) return null
    return account.unavailableReason ?? `${accountDisplayName(account)} is not available`
  }
  if (
    ['claude:', 'codex:', 'antigravity:', 'commandcode:', 'provider:'].some((prefix) =>
      trimmed.startsWith(prefix)
    )
  ) {
    return 'Account is not configured or is no longer signed in'
  }
  if (trimmed.startsWith('agent:')) {
    const rest = trimmed.slice('agent:'.length).toLowerCase()
    if (
      ['claude-acp', 'codex-acp', 'antigravity-acp', 'command-code-acp'].some((agent) =>
        rest.includes(agent)
      )
    ) {
      return 'No signed-in account is available for this agent'
    }
  }
  return null
}

export interface BindingAvailability {
  available: boolean
  reason: string | null
  /** The real account the binding resolves to, when applicable. */
  account: AccountAvailability | null
}

/**
 * Whether an EngineBinding can be saved as a new default config and scheduled.
 * A custom/unknown agent config stays available (it is not account-gated).
 */
export interface AgentConfigIdentity {
  id: string
  templateId?: string | null
  command?: string | null
}

export function engineBindingAvailability(
  binding: EngineBinding | null | undefined,
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  agentConfigs?: readonly AgentConfigIdentity[]
): BindingAvailability {
  if (!binding) {
    return { available: false, reason: 'No default agent is configured', account: null }
  }
  const poolId = binding.poolId?.trim()
  if (poolId && poolId !== AUTO_POOL_ID) {
    // A custom routing pool resolves the slot's agent/account/model at launch;
    // the binding itself intentionally carries no default agent fields.
    return { available: true, reason: null, account: null }
  }
  if (binding.kind === 'opencode-api') {
    const providerId = binding.providerId?.trim()
    if (!providerId) {
      return { available: false, reason: 'No API provider is selected', account: null }
    }
    const accountKey = `provider:${providerId}`
    const account = snapshot?.accounts.find((item) => item.accountKey === accountKey) ?? null
    if (!snapshot) return { available: true, reason: null, account: null }
    if (!account) {
      return {
        available: false,
        reason: 'The saved API account no longer exists',
        account: null
      }
    }
    if (!isAccountUsable(account)) {
      return {
        available: false,
        reason: account.unavailableReason ?? 'The saved API account is not available',
        account
      }
    }
    return { available: true, reason: null, account }
  }
  const agentId = binding.agentId?.trim()
  if (!agentId) {
    return { available: false, reason: 'No default agent is configured', account: null }
  }
  if (binding.accountId?.trim()) {
    const account = resolveSlotAccount(snapshot, binding.accountId)
    if (!snapshot) return { available: true, reason: null, account: null }
    if (!account) {
      return {
        available: false,
        reason: 'The bound account no longer exists',
        account: null
      }
    }
    if (!isAccountUsable(account)) {
      return {
        available: false,
        reason: account.unavailableReason ?? 'The bound account is not available',
        account
      }
    }
    return { available: true, reason: null, account }
  }
  const config = agentConfigs?.find((item) => item.id === agentId)
  const provider =
    providerForAgentId(agentId) ??
    (config ? providerForAgentId(config.templateId ?? null) : null) ??
    (config ? providerForAgentId(config.id) : null)
  if (!provider) {
    // Custom or non-account ACP agent: available without an account gate.
    return { available: true, reason: null, account: null }
  }
  const account = effectiveAccountForProvider(snapshot, provider)
  if (!snapshot) return { available: true, reason: null, account: null }
  if (!account) {
    const accounts = accountsForProvider(snapshot, provider)
    const reason =
      accounts.find((item) => !item.canCreateSession)?.unavailableReason ??
      `No signed-in ${provider} account is available`
    return { available: false, reason, account: accounts[0] ?? null }
  }
  return { available: true, reason: null, account }
}

/** The OAuth provider whose account group owns an agent config id. */
export function providerForAgentId(agentConfigId: string | null | undefined): string | null {
  if (!agentConfigId) return null
  const canonical = canonicalAgentId(agentConfigId)
  const lower = agentConfigId.toLowerCase()
  if (canonical === 'claude-acp' || lower.includes('claude-acp')) return 'claude'
  if (canonical === 'codex-acp' || lower.includes('codex-acp')) return 'codex'
  if (canonical === 'antigravity-acp' || lower.includes('antigravity-acp')) return 'antigravity'
  if (canonical === 'command-code-acp' || lower.includes('command-code-acp')) return 'commandcode'
  return null
}

/** The real account key that pins `agentConfigId`'s default usable account. */
export function defaultAccountKeyForAgent(
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  agentConfigId: string | null | undefined
): string | null {
  const provider = providerForAgentId(agentConfigId)
  if (!provider || !snapshot) return null
  return effectiveAccountForProvider(snapshot, provider)?.accountKey ?? null
}

/** The real account key a binding's default auto-pool launch should pin. */
export function bindingAccountKey(
  binding: EngineBinding | null | undefined,
  snapshot: AccountAvailabilitySnapshot | null | undefined
): string | null {
  if (!binding || !snapshot) return null
  if (binding.kind === 'opencode-api') {
    return binding.providerId ? `provider:${binding.providerId}` : null
  }
  if (binding.accountId?.trim()) {
    const resolved = resolveSlotAccount(snapshot, binding.accountId)
    return resolved && isAccountUsable(resolved) ? resolved.accountKey : null
  }
  return defaultAccountKeyForAgent(snapshot, binding.agentId)
}

export function isRecognizedManagedAccountKey(key: string): boolean {
  const trimmed = key.trim()
  return ['claude:', 'codex:', 'antigravity:', 'commandcode:', 'provider:'].some((prefix) =>
    trimmed.startsWith(prefix)
  )
}
