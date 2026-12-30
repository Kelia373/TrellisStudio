/**
 * Pure protocol/agent-body compatibility table shared by the API-provider
 * facade and the ACP catalog's `getInstalledCompatibleAgents` helper. Keeping
 * it in its own module avoids pulling the transport facade into the catalog.
 */

/** The endpoint's dialect. Both are driven by the configured agent body. */
export type ApiProviderKind = 'openai-compatible' | 'anthropic'

/**
 * The one eligibility rule for an API account: enabled AND backed by a stored
 * key. Mirrors `ApiProviderView::is_schedulable` on the host.
 */
export function isApiProviderSchedulable(
  provider: { enabled?: boolean | null; hasApiKey?: boolean | null } | null | undefined
): boolean {
  return Boolean(provider && provider.enabled !== false && provider.hasApiKey === true)
}

/** The agent body a provider binds to when no explicit `agentId` is stored. */
export const DEFAULT_PROVIDER_AGENT_ID = 'opencode'

/** The agent bodies each protocol dialect can run on. */
export const COMPATIBLE_PROVIDER_AGENT_IDS: Record<ApiProviderKind, readonly string[]> = {
  'openai-compatible': ['opencode', 'codex-acp', 'pi-acp'],
  anthropic: ['opencode', 'claude-acp', 'pi-acp']
}
