import type {
  AntigravityAccountsSnapshot,
  AntigravityAccountUsage
} from '@shared/types/antigravity-accounts.types'
import type {
  ClaudeAccountsSnapshot,
  ClaudeAccountUsage
} from '@shared/types/claude-accounts.types'
import type { CodexAccountsSnapshot, CodexAccountUsage } from '@shared/types/codex-accounts.types'
import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage
} from '@shared/types/commandcode-accounts.types'
import { create } from 'zustand'
import {
  type ApiProviderQuota,
  fetchProviderQuotaSafe
} from '@/components/settings/provider/api-provider-quota'
import {
  type AccountAvailabilitySnapshot,
  canonicalAccountKey,
  EMPTY_ACCOUNT_AVAILABILITY,
  getAccountAvailability
} from '@/lib/account-availability'
import { syncProviderAgentConfig } from '@/lib/agents/provider-agent-sync'
import { antigravityAccountsApi } from '@/lib/antigravity-accounts-api'
import { isApiProviderSchedulable } from '@/lib/api-provider-compat'
import type { ApiProviderView } from '@/lib/api-providers'
import { listApiProviders } from '@/lib/api-providers'
import { claudeAccountsApi } from '@/lib/claude-accounts-api'
import { codexAccountsApi } from '@/lib/codex-accounts-api'
import { commandCodeAccountsApi } from '@/lib/commandcode-accounts-api'

export interface QuotaAccountSlice<Snapshot, Usage> {
  snapshot: Snapshot | null
  usage: Record<string, Usage>
  loading: boolean
  error: string | null
  refreshing: boolean
}

export interface AntigravityQuotaSlice
  extends QuotaAccountSlice<AntigravityAccountsSnapshot, AntigravityAccountUsage> {
  checkingAccountIds: ReadonlySet<string>
}

export interface ApiQuotaSlice {
  providers: ApiProviderView[]
  quotas: Record<string, ApiProviderQuota>
  loaded: boolean
  loading: boolean
  error: string | null
  refreshing: boolean
}

export interface AccountAvailabilitySlice {
  snapshot: AccountAvailabilitySnapshot
  loaded: boolean
  loading: boolean
  error: string | null
}

export interface QuotaStoreState {
  antigravity: AntigravityQuotaSlice
  claude: QuotaAccountSlice<ClaudeAccountsSnapshot, ClaudeAccountUsage>
  codex: QuotaAccountSlice<CodexAccountsSnapshot, CodexAccountUsage>
  commandcode: QuotaAccountSlice<CommandCodeAccountsSnapshot, CommandCodeAccountUsage>
  api: ApiQuotaSlice
  /** The host's unified account availability snapshot (Item 234). */
  availability: AccountAvailabilitySlice

  reloadAntigravity: () => Promise<void>
  refreshAntigravityUsage: (force?: boolean) => Promise<void>
  checkAntigravityUsage: (accountId: string) => Promise<void>

  reloadClaude: () => Promise<void>
  refreshClaudeUsage: (force?: boolean) => Promise<void>

  reloadCodex: () => Promise<void>
  refreshCodexUsage: (force?: boolean) => Promise<void>

  reloadCommandCode: () => Promise<void>
  refreshCommandCodeUsage: (force?: boolean) => Promise<void>

  loadApiProviders: () => Promise<void>
  /** Project an already-loaded provider list into the shared store. */
  setApiProviders: (providers: ApiProviderView[]) => void
  /** Re-read the unified account availability snapshot from the host. */
  reloadAccountAvailability: () => Promise<void>
  /** Probe quotas for an explicit provider list (replaces the list's quota map). */
  refreshApiQuotas: (
    providers: readonly ApiProviderView[]
  ) => Promise<Record<string, ApiProviderQuota>>
  /** List saved API accounts, then probe every activated (enabled + keyed) one. */
  probeApiAccounts: (force?: boolean) => Promise<void>
  refreshApiQuota: (providerId: string) => Promise<void>
  removeApiQuota: (providerId: string) => void
  resetForTests: () => void
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function usageMap<T extends { accountId: string }>(reads: readonly T[]): Record<string, T> {
  return Object.fromEntries(reads.map((read) => [read.accountId, read]))
}

function initialAccountSlice<Snapshot, Usage>(): QuotaAccountSlice<Snapshot, Usage> {
  return {
    snapshot: null,
    usage: {},
    loading: true,
    error: null,
    refreshing: false
  }
}

function initialState(): Omit<
  QuotaStoreState,
  | 'reloadAntigravity'
  | 'refreshAntigravityUsage'
  | 'checkAntigravityUsage'
  | 'reloadClaude'
  | 'refreshClaudeUsage'
  | 'reloadCodex'
  | 'refreshCodexUsage'
  | 'reloadCommandCode'
  | 'refreshCommandCodeUsage'
  | 'loadApiProviders'
  | 'setApiProviders'
  | 'reloadAccountAvailability'
  | 'refreshApiQuotas'
  | 'probeApiAccounts'
  | 'refreshApiQuota'
  | 'removeApiQuota'
  | 'resetForTests'
> {
  return {
    antigravity: {
      ...initialAccountSlice<AntigravityAccountsSnapshot, AntigravityAccountUsage>(),
      checkingAccountIds: new Set()
    },
    claude: initialAccountSlice<ClaudeAccountsSnapshot, ClaudeAccountUsage>(),
    codex: initialAccountSlice<CodexAccountsSnapshot, CodexAccountUsage>(),
    commandcode: initialAccountSlice<CommandCodeAccountsSnapshot, CommandCodeAccountUsage>(),
    api: {
      providers: [],
      quotas: {},
      loaded: false,
      loading: false,
      error: null,
      refreshing: false
    },
    availability: {
      snapshot: EMPTY_ACCOUNT_AVAILABILITY,
      loaded: false,
      loading: false,
      error: null
    }
  }
}

let antigravityReloadGen = 0
let antigravityUsageReq = 0
let claudeReloadGen = 0
let claudeUsageReq = 0
let codexReloadGen = 0
let codexUsageReq = 0
let commandCodeReloadReq = 0
let commandCodeUsageReq = 0
let apiProvidersReq = 0
let accountAvailabilityReq = 0
/// Per-account request sequence so one account's single refresh never
/// invalidates another account's result from a concurrent full batch.
const apiQuotaProviderReq = new Map<string, number>()
/// Number of in-flight API quota operations (full batch or single account).
let apiQuotaPending = 0

function nextApiQuotaRequest(providerId: string): number {
  const next = (apiQuotaProviderReq.get(providerId) ?? 0) + 1
  apiQuotaProviderReq.set(providerId, next)
  return next
}

export const useQuotaStore = create<QuotaStoreState>((set, get) => ({
  ...initialState(),

  reloadAntigravity: async () => {
    const generation = ++antigravityReloadGen
    try {
      const next = await antigravityAccountsApi.list()
      if (generation !== antigravityReloadGen) return
      set((s) => ({
        antigravity: { ...s.antigravity, snapshot: next, error: null, loading: false }
      }))
      if (next.accounts.some((account) => account.signedIn === true)) {
        void syncProviderAgentConfig('antigravity')
      }
      void get().reloadAccountAvailability()
    } catch (error) {
      if (generation !== antigravityReloadGen) return
      set((s) => ({
        antigravity: { ...s.antigravity, error: message(error), loading: false }
      }))
    }
  },

  refreshAntigravityUsage: async (force = false) => {
    const request = ++antigravityUsageReq
    set((s) => ({ antigravity: { ...s.antigravity, refreshing: true } }))
    try {
      const reads = await antigravityAccountsApi.usage(force)
      if (request !== antigravityUsageReq) return
      set((s) => ({
        antigravity: { ...s.antigravity, usage: usageMap(reads) }
      }))
    } catch {
      // The facade logs the failure. Rows keep the last good read.
    } finally {
      if (request === antigravityUsageReq) {
        set((s) => ({ antigravity: { ...s.antigravity, refreshing: false } }))
      }
    }
  },

  checkAntigravityUsage: async (accountId) => {
    set((s) => {
      const next = new Set(s.antigravity.checkingAccountIds)
      next.add(accountId)
      return { antigravity: { ...s.antigravity, checkingAccountIds: next } }
    })
    try {
      // Lazy: the sign-in helper imports the ACP store, and the ACP store
      // imports this store for routing account canonicalization.
      const { antigravityLaunchConfig } = await import('@/lib/antigravity-account-sign-in')
      const read = await antigravityAccountsApi.checkUsage(
        accountId,
        await antigravityLaunchConfig()
      )
      set((s) => ({
        antigravity: {
          ...s.antigravity,
          usage: { ...s.antigravity.usage, [accountId]: read }
        }
      }))
    } finally {
      set((s) => {
        const next = new Set(s.antigravity.checkingAccountIds)
        next.delete(accountId)
        return { antigravity: { ...s.antigravity, checkingAccountIds: next } }
      })
    }
  },

  reloadClaude: async () => {
    const generation = ++claudeReloadGen
    try {
      const next = await claudeAccountsApi.list()
      if (generation !== claudeReloadGen) return
      set((s) => ({ claude: { ...s.claude, snapshot: next, error: null, loading: false } }))
      if (next.accounts.some((account) => account.signedIn === true)) {
        void syncProviderAgentConfig('claude')
      }
      void get().reloadAccountAvailability()
    } catch (error) {
      if (generation !== claudeReloadGen) return
      set((s) => ({ claude: { ...s.claude, error: message(error), loading: false } }))
    }
  },

  refreshClaudeUsage: async (force = false) => {
    const request = ++claudeUsageReq
    set((s) => ({ claude: { ...s.claude, refreshing: true } }))
    try {
      const reads = await claudeAccountsApi.usage(force)
      if (request !== claudeUsageReq) return
      set((s) => ({ claude: { ...s.claude, usage: usageMap(reads) } }))
    } catch {
      // Keep the last good rows.
    } finally {
      if (request === claudeUsageReq) {
        set((s) => ({ claude: { ...s.claude, refreshing: false } }))
      }
    }
  },

  reloadCodex: async () => {
    const generation = ++codexReloadGen
    try {
      const next = await codexAccountsApi.list()
      if (generation !== codexReloadGen) return
      set((s) => ({ codex: { ...s.codex, snapshot: next, error: null, loading: false } }))
      if (next.accounts.some((account) => account.signedIn === true)) {
        void syncProviderAgentConfig('codex')
      }
      void get().reloadAccountAvailability()
    } catch (error) {
      if (generation !== codexReloadGen) return
      set((s) => ({ codex: { ...s.codex, error: message(error), loading: false } }))
    }
  },

  refreshCodexUsage: async (force = false) => {
    const request = ++codexUsageReq
    set((s) => ({ codex: { ...s.codex, refreshing: true } }))
    try {
      const reads = await codexAccountsApi.usage(force)
      if (request !== codexUsageReq) return
      set((s) => ({ codex: { ...s.codex, usage: usageMap(reads) } }))
    } catch {
      // Keep the last good rows.
    } finally {
      if (request === codexUsageReq) {
        set((s) => ({ codex: { ...s.codex, refreshing: false } }))
      }
    }
  },

  reloadCommandCode: async () => {
    const request = ++commandCodeReloadReq
    try {
      const next = await commandCodeAccountsApi.list()
      if (request !== commandCodeReloadReq) return
      set((s) => ({
        commandcode: { ...s.commandcode, snapshot: next, error: null, loading: false }
      }))
      if (next.accounts.some((account) => account.signedIn === true)) {
        void syncProviderAgentConfig('commandcode')
      }
      void get().reloadAccountAvailability()
    } catch (error) {
      if (request !== commandCodeReloadReq) return
      set((s) => ({
        commandcode: { ...s.commandcode, error: message(error), loading: false }
      }))
    }
  },

  refreshCommandCodeUsage: async (force = false) => {
    const request = ++commandCodeUsageReq
    set((s) => ({ commandcode: { ...s.commandcode, refreshing: true } }))
    try {
      const reads = await commandCodeAccountsApi.usage(force)
      if (request !== commandCodeUsageReq) return
      set((s) => ({ commandcode: { ...s.commandcode, usage: usageMap(reads) } }))
    } catch (error) {
      if (request !== commandCodeUsageReq) return
      const accountId = get().commandcode.snapshot?.defaultAccountId ?? 'default'
      set((s) => ({
        commandcode: {
          ...s.commandcode,
          usage: {
            [accountId]: {
              accountId,
              status: 'error',
              planType: null,
              windows: [],
              checkedAt: Date.now(),
              message: message(error) || 'Could not refresh Command Code usage'
            }
          }
        }
      }))
    } finally {
      if (request === commandCodeUsageReq) {
        set((s) => ({ commandcode: { ...s.commandcode, refreshing: false } }))
      }
    }
  },

  loadApiProviders: async () => {
    const request = ++apiProvidersReq
    set((s) => ({ api: { ...s.api, loading: true } }))
    const outcome = await listApiProviders()
    if (request !== apiProvidersReq) return
    if (outcome.ok && Array.isArray(outcome.data)) {
      set((s) => ({
        api: {
          ...s.api,
          providers: outcome.data ?? [],
          loaded: true,
          loading: false,
          error: null
        }
      }))
      void get().reloadAccountAvailability()
    } else {
      set((s) => ({
        api: {
          ...s.api,
          loaded: true,
          loading: false,
          error: outcome.message ?? 'Could not read the API accounts'
        }
      }))
    }
  },

  setApiProviders: (providers) => {
    set((s) => ({
      api: { ...s.api, providers: [...providers], loaded: true, loading: false }
    }))
    void get().reloadAccountAvailability()
  },

  reloadAccountAvailability: async () => {
    const request = ++accountAvailabilityReq
    set((s) => ({ availability: { ...s.availability, loading: true } }))
    const outcome = await getAccountAvailability()
    if (request !== accountAvailabilityReq) return
    if (outcome.ok && outcome.data) {
      set((s) => ({
        availability: {
          ...s.availability,
          snapshot: outcome.data as AccountAvailabilitySnapshot,
          loaded: true,
          loading: false,
          error: null
        }
      }))
    } else {
      // Keep the previous resolved state (and leave `loaded` false on first
      // failure) so a transient host error does not masquerade as "every
      // account is signed out".
      set((s) => ({
        availability: {
          ...s.availability,
          loading: false,
          error: outcome.message ?? 'Could not read account availability'
        }
      }))
    }
  },

  refreshApiQuotas: async (providers) => {
    if (providers.length === 0) {
      set((s) => ({ api: { ...s.api, quotas: {}, refreshing: false } }))
      return {}
    }
    const requests = providers.map((provider) => ({
      providerId: provider.id,
      seq: nextApiQuotaRequest(provider.id)
    }))
    apiQuotaPending += 1
    set((s) => ({ api: { ...s.api, refreshing: true } }))
    try {
      const entries = await Promise.all(
        requests.map(
          async ({ providerId, seq }): Promise<readonly [string, number, ApiProviderQuota]> => [
            providerId,
            seq,
            await fetchProviderQuotaSafe(providerId)
          ]
        )
      )
      const accepted = entries.filter(
        ([providerId, seq]) => apiQuotaProviderReq.get(providerId) === seq
      )
      if (accepted.length > 0) {
        set((s) => {
          const quotas = { ...s.api.quotas }
          for (const [providerId, , quota] of accepted) {
            quotas[providerId] = quota
          }
          return { api: { ...s.api, quotas } }
        })
      }
      return get().api.quotas
    } catch {
      return get().api.quotas
    } finally {
      apiQuotaPending = Math.max(0, apiQuotaPending - 1)
      if (apiQuotaPending === 0) {
        set((s) => ({ api: { ...s.api, refreshing: false } }))
      }
    }
  },

  probeApiAccounts: async () => {
    await get().loadApiProviders()
    const providers = get().api.providers.filter(isApiProviderSchedulable)
    await get().refreshApiQuotas(providers)
  },

  refreshApiQuota: async (providerId) => {
    const seq = nextApiQuotaRequest(providerId)
    apiQuotaPending += 1
    set((s) => ({ api: { ...s.api, refreshing: true } }))
    try {
      const quota = await fetchProviderQuotaSafe(providerId)
      if (apiQuotaProviderReq.get(providerId) !== seq) return
      set((s) => ({
        api: {
          ...s.api,
          quotas: { ...s.api.quotas, [providerId]: quota }
        }
      }))
    } catch {
      // Keep the last good row for this account.
    } finally {
      apiQuotaPending = Math.max(0, apiQuotaPending - 1)
      if (apiQuotaPending === 0) {
        set((s) => ({ api: { ...s.api, refreshing: false } }))
      }
    }
  },

  removeApiQuota: (providerId) => {
    set((s) => {
      if (!(providerId in s.api.quotas)) return {}
      const quotas = { ...s.api.quotas }
      delete quotas[providerId]
      return { api: { ...s.api, quotas } }
    })
  },

  resetForTests: () => {
    antigravityReloadGen = 0
    antigravityUsageReq = 0
    claudeReloadGen = 0
    claudeUsageReq = 0
    codexReloadGen = 0
    codexUsageReq = 0
    commandCodeReloadReq = 0
    commandCodeUsageReq = 0
    apiProvidersReq = 0
    accountAvailabilityReq = 0
    apiQuotaProviderReq.clear()
    apiQuotaPending = 0
    set(initialState())
  }
}))

/**
 * Resolve a routing-slot key/legacy alias to the host snapshot's canonical
 * real account key. A first-use legacy alias waits for the host snapshot once;
 * canonical keys and unknown custom keys pass through without a round trip.
 */
export async function canonicalizeRoutingAccountKey(
  raw: string | null | undefined
): Promise<string | null> {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return null
  let availability = useQuotaStore.getState().availability
  if (!availability.loaded && trimmed.startsWith('agent:')) {
    try {
      await useQuotaStore.getState().reloadAccountAvailability()
    } catch {
      // Keep the fallback to the raw key when the host snapshot is offline.
    }
    availability = useQuotaStore.getState().availability
  }
  return canonicalAccountKey(availability.snapshot, trimmed)
}
