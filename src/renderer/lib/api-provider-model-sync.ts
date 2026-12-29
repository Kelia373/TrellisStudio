import { resetPersistedCatalog } from '@/components/chat/agent-model-selector/use-model-catalog'
import { canonicalAgentId, sameAgentId } from '@/lib/agents/agent-aliases'
import { apiProviderEffectiveAgentId } from '@/lib/agents/provider-agent-sync'
import type { ApiProviderView } from '@/lib/api-providers'
import { useAcpStore } from '@/stores/acp-store'
import { notifyApiProvidersChanged } from './api-provider-events'

type ProviderSyncInput = Pick<ApiProviderView, 'agentId' | 'effectiveAgentId' | 'enabled'> & {
  id?: string
}

function providerAgentIds(providers: readonly ProviderSyncInput[]): Set<string> {
  const ids = new Set<string>()
  for (const provider of providers) {
    if (provider.enabled === false) continue
    ids.add(canonicalAgentId(apiProviderEffectiveAgentId(provider)))
  }
  // A probed account with no explicit body defaults to OpenCode; also include
  // the default body so the picker refreshes even when it was just created.
  ids.add(canonicalAgentId('opencode'))
  return ids
}

function configMatchesAgent(
  configId: string,
  templateId: string | undefined,
  agentIds: Set<string>
): boolean {
  return [...agentIds].some(
    (agentId) =>
      configId === agentId ||
      sameAgentId(configId, agentId) ||
      (templateId != null && (templateId === agentId || sameAgentId(templateId, agentId)))
  )
}

/**
 * After API-account save/delete/probe, immediately invalidate every affected
 * agent's model catalog cache and detach live/prepared processes so the next
 * model-selector read spawns a fresh OpenCode overlay configured with the new
 * model list. No app restart is required.
 */
export async function refreshModelCatalogsForApiProviders(
  providers: readonly ProviderSyncInput[]
): Promise<void> {
  const agentIds = providerAgentIds(providers)
  const state = useAcpStore.getState()
  const configIds = new Set(
    state.agentConfigs
      .filter((config) =>
        configMatchesAgent(config.id, config.templateId ?? config.configId, agentIds)
      )
      .map((config) => config.id)
  )
  // Clear any cached catalog keyed by an alias or a pre-existing default id,
  // even when no stored config matches it yet.
  for (const cachedId of Object.keys(state.agentOptionsCache ?? {})) {
    if (configMatchesAgent(cachedId, undefined, agentIds)) configIds.add(cachedId)
  }
  for (const agentId of agentIds) configIds.add(agentId)

  const ids = [...configIds]
  await useAcpStore.getState().invalidateModelCatalogs(ids)
  for (const configId of ids) resetPersistedCatalog(configId)
  notifyApiProvidersChanged()
}
