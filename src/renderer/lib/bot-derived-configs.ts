/**
 * Bot-derived agent config cleanup.
 *
 * A bot chat with `extraArgs` spawns a derived config id
 * (`<base>::bot:<slug>`). Saving a bot (which may remove or change its flags)
 * or deleting it must drop those derived configs from the ACP store so they
 * cannot accumulate as ghost entries; the next bot launch derives a fresh one.
 */

import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { useAcpStore } from '@/stores/acp-store'

/** Whether `configId` is a config derived for `slug`. */
export function isBotDerivedConfigId(configId: string, slug: string): boolean {
  return configId.endsWith(`::bot:${slug}`)
}

/** Drop every derived config belonging to `slug` from a config list. */
export function withoutBotDerivedConfigs<T extends { id: string }>(
  configs: readonly T[],
  slug: string
): T[] {
  return configs.filter((config) => !isBotDerivedConfigId(config.id, slug))
}

type PrunableAcpState = {
  agentConfigs: StoredAgentConfig[]
  agentOptionsCache?: Record<string, unknown>
  configToLiveAgent?: Record<string, string>
}

/** The state patch that removes `slug`'s derived configs, or null when none. */
export function prunedBotConfigState(
  state: PrunableAcpState,
  slug: string
): Partial<PrunableAcpState> | null {
  const removedIds = new Set(
    state.agentConfigs
      .filter((config) => isBotDerivedConfigId(config.id, slug))
      .map((config) => config.id)
  )
  if (removedIds.size === 0) return null
  const agentConfigs = withoutBotDerivedConfigs(state.agentConfigs, slug)
  const patch: Partial<PrunableAcpState> = { agentConfigs }
  if (state.agentOptionsCache) {
    patch.agentOptionsCache = Object.fromEntries(
      Object.entries(state.agentOptionsCache).filter(([id]) => !removedIds.has(id))
    )
  }
  if (state.configToLiveAgent) {
    patch.configToLiveAgent = Object.fromEntries(
      Object.entries(state.configToLiveAgent).filter(([reuseKey]) =>
        [...removedIds].every((id) => !reuseKey.startsWith(`${id}\u0000`))
      )
    )
  }
  return patch
}

/** Remove the bot's derived configs and their cached options/reuse mappings. */
export function pruneBotDerivedConfigs(slug: string): void {
  const store = useAcpStore as unknown as {
    setState?: (update: (state: PrunableAcpState) => Partial<PrunableAcpState>) => void
    getState?: () => PrunableAcpState
  }
  if (typeof store.setState === 'function') {
    store.setState((state) => prunedBotConfigState(state, slug) ?? {})
    return
  }
  // Lightweight test doubles may expose only getState; still mutate in place.
  const state = store.getState?.()
  const patch = state ? prunedBotConfigState(state, slug) : null
  if (state && patch) Object.assign(state, patch)
}
