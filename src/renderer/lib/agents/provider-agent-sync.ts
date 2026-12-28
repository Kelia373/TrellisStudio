/**
 * Keep the chat model selector's stored agents in step with provider sign-in.
 *
 * When a provider account signs in (Claude Code, Codex, Antigravity or Command
 * Code), the matching ACP catalog entry is already ready on this machine but
 * may never have been saved into `useAcpStore.agentConfigs`. Without a stored
 * config the model picker puts it behind "Needs setup", so the user has to set
 * up an agent they just signed in to. These helpers persist the catalog config
 * once — idempotently, never overwriting an existing or custom config.
 */

import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { canonicalAgentId, sameAgentId } from '@/lib/agents/agent-aliases'
import { isCodexAcpConfig } from '@/lib/agents/codex-cli-auth'
import { registryConfigId } from '@/lib/agents/registry-config-id'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

/** Default agent body an API provider binds to when none is stored. */
const DEFAULT_API_PROVIDER_AGENT_ID = 'opencode'

/** Load the ACP store lazily so signing-in helpers stay cheap and cycle-free. */
async function acpStoreState(): Promise<{
  agentConfigs?: StoredAgentConfig[]
  saveAgentConfig?: (config: StoredAgentConfig) => Promise<void>
}> {
  const { useAcpStore } = await import('@/stores/acp-store')
  return useAcpStore.getState()
}

export type ProviderAgentKind = 'antigravity' | 'claude' | 'codex' | 'commandcode'

export const PROVIDER_ACP_AGENT_IDS: Record<ProviderAgentKind, string> = {
  antigravity: 'antigravity-acp',
  claude: 'claude-acp',
  codex: 'codex-acp',
  commandcode: 'command-code-acp'
}

const PROVIDERS: readonly ProviderAgentKind[] = ['antigravity', 'claude', 'codex', 'commandcode']

/** The provider whose account group owns an ACP agent config id, if any. */
export function providerForAgentConfigId(
  configId: string | null | undefined
): ProviderAgentKind | null {
  if (!configId) return null
  const id = canonicalAgentId(configId)
  for (const provider of PROVIDERS) {
    if (PROVIDER_ACP_AGENT_IDS[provider] === id) return provider
  }
  return null
}

/** True when `configs` already holds a stored config for this agent id. */
export function hasAgentConfigForAgentId(
  configs: readonly StoredAgentConfig[],
  agentId: string
): boolean {
  const canonical = registryConfigId(agentId)
  return configs.some((config) => {
    if (
      config.id === canonical ||
      config.id === agentId ||
      config.templateId === agentId ||
      config.configId === canonical ||
      config.configId === agentId
    ) {
      return true
    }
    if (sameAgentId(config.id, agentId) || sameAgentId(config.configId ?? '', agentId)) return true
    if (agentId === 'codex-acp' && isCodexAcpConfig(config)) return true
    return false
  })
}

/** The effective agent id a saved API provider is bound to. */
export function apiProviderEffectiveAgentId(provider: {
  agentId?: string | null
  effectiveAgentId?: string | null
}): string {
  const explicit = provider.effectiveAgentId?.trim() || provider.agentId?.trim()
  return explicit ? canonicalAgentId(explicit) : DEFAULT_API_PROVIDER_AGENT_ID
}

/** The catalog entry for a provider-bound agent id, including legacy aliases. */
export function findAgentEntry(
  entries: readonly SupportedAcpAgentEntry[],
  agentId: string
): SupportedAcpAgentEntry | undefined {
  return (
    entries.find(
      (entry) =>
        entry.id === agentId ||
        entry.configId === registryConfigId(agentId) ||
        sameAgentId(entry.id, agentId) ||
        sameAgentId(entry.configId, registryConfigId(agentId))
    ) ?? entries.find((entry) => entry.config != null && sameAgentId(entry.config.id, agentId))
  )
}

/** True when `configs` already holds a stored config for this provider. */
export function hasProviderAgentConfig(
  configs: readonly StoredAgentConfig[],
  provider: ProviderAgentKind
): boolean {
  return hasAgentConfigForAgentId(configs, PROVIDER_ACP_AGENT_IDS[provider])
}

function findProviderEntry(
  entries: readonly SupportedAcpAgentEntry[],
  provider: ProviderAgentKind
): SupportedAcpAgentEntry | undefined {
  const agentId = PROVIDER_ACP_AGENT_IDS[provider]
  return (
    entries.find((entry) => entry.id === agentId && entry.source !== 'custom') ??
    entries.find((entry) => entry.id === agentId)
  )
}

const inFlight = new Map<ProviderAgentKind, Promise<boolean>>()
const apiAgentInFlight = new Map<string, Promise<boolean>>()

function withInFlight(provider: ProviderAgentKind, task: () => Promise<boolean>): Promise<boolean> {
  const existing = inFlight.get(provider)
  if (existing) return existing
  let run: Promise<boolean>
  run = task().finally(() => {
    if (inFlight.get(provider) === run) inFlight.delete(provider)
  })
  inFlight.set(provider, run)
  return run
}

async function saveProviderEntry(
  provider: ProviderAgentKind,
  entries: readonly SupportedAcpAgentEntry[]
): Promise<boolean> {
  const entry = findProviderEntry(entries, provider)
  if (entry?.installed === false || entry?.status !== 'ready' || !entry.config) return false
  const store = await acpStoreState()
  if (!store || typeof store.saveAgentConfig !== 'function') return false
  const configs = store.agentConfigs ?? []
  if (
    hasProviderAgentConfig(configs, provider) ||
    configs.some((config) => config.id === entry.config?.id || config.configId === entry.config?.id)
  ) {
    return false
  }
  await store.saveAgentConfig(entry.config)
  return true
}

async function registerProviderFromEntries(
  provider: ProviderAgentKind,
  entries: readonly SupportedAcpAgentEntry[]
): Promise<boolean> {
  return withInFlight(provider, async () => {
    try {
      return await saveProviderEntry(provider, entries)
    } catch {
      return false
    }
  })
}

/**
 * Make sure a provider's ready catalog agent is stored in `agentConfigs`.
 * Safe to call after every sign-in and on every account-list refresh: it
 * resolves the host catalog, checks the store, and saves only when missing.
 */
export async function syncProviderAgentConfig(
  provider: ProviderAgentKind,
  options: { refresh?: boolean } = {}
): Promise<boolean> {
  const store = await acpStoreState()
  const configs = store?.agentConfigs ?? []
  if (hasProviderAgentConfig(configs, provider)) return false
  if (inFlight.has(provider)) return inFlight.get(provider) as Promise<boolean>
  return withInFlight(provider, async () => {
    try {
      const { resolveSupportedAcpAgents } = await import('@/lib/agents/supported-acp-agents')
      const latest = await acpStoreState()
      const entries = await resolveSupportedAcpAgents(latest.agentConfigs ?? [], {
        refresh: options.refresh === true
      })
      return await saveProviderEntry(provider, entries)
    } catch {
      return false
    }
  })
}

function snapshotHasSignedIn(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  const accounts = (snapshot as { accounts?: unknown }).accounts
  return (
    Array.isArray(accounts) &&
    accounts.some(
      (account) =>
        account !== null &&
        typeof account === 'object' &&
        (account as { signedIn?: unknown }).signedIn === true
    )
  )
}

async function providerHasSignedInAccount(provider: ProviderAgentKind): Promise<boolean> {
  try {
    switch (provider) {
      case 'antigravity': {
        const { antigravityAccountsApi } = await import('@/lib/antigravity-accounts-api')
        return snapshotHasSignedIn(await antigravityAccountsApi.list())
      }
      case 'claude': {
        const { claudeAccountsApi } = await import('@/lib/claude-accounts-api')
        return snapshotHasSignedIn(await claudeAccountsApi.list())
      }
      case 'codex': {
        const { codexAccountsApi } = await import('@/lib/codex-accounts-api')
        return snapshotHasSignedIn(await codexAccountsApi.list())
      }
      case 'commandcode': {
        const { commandCodeAccountsApi } = await import('@/lib/commandcode-accounts-api')
        return snapshotHasSignedIn(await commandCodeAccountsApi.list())
      }
    }
  } catch {
    return false
  }
}

/** Provider ids whose catalog entry is ready but not yet stored in `agentConfigs`. */
export function unsavedProviderAgents(
  entries: readonly SupportedAcpAgentEntry[],
  agentConfigs: readonly StoredAgentConfig[]
): ProviderAgentKind[] {
  return PROVIDERS.filter((provider) => {
    if (hasProviderAgentConfig(agentConfigs, provider)) return false
    const entry = findProviderEntry(entries, provider)
    return entry?.installed !== false && entry?.status === 'ready' && entry.config != null
  })
}

/**
 * Startup/selector sync for accounts that are already signed in: only checks
 * providers whose ready catalog entry is not stored yet, then saves the entry
 * when one of its accounts is confirmed signed in. Also registers the agent
 * body bound to every saved API provider (e.g. OpenCode) so its saved API
 * account appears in the selector's top bar and model search.
 */
export async function syncSignedInProviderAgentsFromCatalog(
  entries: readonly SupportedAcpAgentEntry[],
  agentConfigs?: readonly StoredAgentConfig[]
): Promise<void> {
  const configs = agentConfigs ?? (await acpStoreState()).agentConfigs ?? []
  const candidates = unsavedProviderAgents(entries, configs)
  await Promise.all([
    ...candidates.map(async (provider) => {
      if (!(await providerHasSignedInAccount(provider))) return
      const current = (await acpStoreState()).agentConfigs ?? configs
      if (hasProviderAgentConfig(current, provider)) return
      await registerProviderFromEntries(provider, entries)
    }),
    syncApiProviderAgentsFromCatalog(entries, configs)
  ])
}

/**
 * Register each saved API provider's bound effective agent body from the
 * ready catalog entry. Idempotent and never overwrites a stored/custom config.
 */
export async function syncApiProviderAgentsFromCatalog(
  entries: readonly SupportedAcpAgentEntry[],
  agentConfigs?: readonly StoredAgentConfig[],
  providers?: readonly {
    agentId?: string | null
    effectiveAgentId?: string | null
    enabled?: boolean
  }[]
): Promise<string[]> {
  let list = providers
  if (!list) {
    try {
      const { listApiProviders } = await import('@/lib/api-providers')
      const outcome = await listApiProviders()
      if (!outcome.ok || !Array.isArray(outcome.data)) return []
      list = outcome.data
    } catch {
      return []
    }
  }
  const agentIds = [
    ...new Set(
      list
        .filter((provider) => provider.enabled !== false)
        .map((provider) => apiProviderEffectiveAgentId(provider))
    )
  ]
  const saved: string[] = []
  for (const agentId of agentIds) {
    const existing = apiAgentInFlight.get(agentId)
    if (existing) {
      if (await existing) saved.push(agentId)
      continue
    }
    const run = (async (): Promise<boolean> => {
      try {
        const store = await acpStoreState()
        const current = store?.agentConfigs ?? agentConfigs ?? []
        if (hasAgentConfigForAgentId(current, agentId)) return false
        const entry = findAgentEntry(entries, agentId)
        if (entry?.installed === false || entry?.status !== 'ready' || !entry.config) return false
        if (!store || typeof store.saveAgentConfig !== 'function') return false
        if (
          current.some(
            (config) => config.id === entry.config?.id || config.configId === entry.config?.id
          )
        ) {
          return false
        }
        await store.saveAgentConfig(entry.config)
        return true
      } catch {
        return false
      }
    })()
    apiAgentInFlight.set(agentId, run)
    try {
      if (await run) saved.push(agentId)
    } finally {
      if (apiAgentInFlight.get(agentId) === run) apiAgentInFlight.delete(agentId)
    }
  }
  return saved
}
