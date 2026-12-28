import { useEffect } from 'react'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { syncSignedInProviderAgentsFromCatalog } from '@/lib/agents/provider-agent-sync'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

/**
 * On opening a model selector, make sure every installed provider whose account
 * is already signed in has its catalog agent stored, so it appears in the top
 * agent tabs instead of behind "Needs setup".
 */
export function useProviderAgentSync(
  entries: readonly SupportedAcpAgentEntry[],
  agentConfigs: readonly StoredAgentConfig[]
): void {
  useEffect(() => {
    void syncSignedInProviderAgentsFromCatalog(entries, agentConfigs)
  }, [entries, agentConfigs])
}
