import type { AccountListChange } from './account-list-change'
import { notifyAntigravityAccountListChanged } from './antigravity-account-list'
import { notifyClaudeAccountListChanged } from './claude-account-list'
import { notifyCodexAccountListChanged } from './codex-account-list'
import { notifyCommandCodeAccountListChanged } from './commandcode-account-list'

const PROVIDER_BY_AGENT_ID: Record<string, string> = {
  'claude-acp': 'claude',
  'codex-acp': 'codex',
  'antigravity-acp': 'antigravity',
  'command-code-acp': 'commandcode'
}

function providerForConfigId(configId: string): string | null {
  const id = configId.startsWith('acp-registry:')
    ? configId.slice('acp-registry:'.length)
    : configId
  return PROVIDER_BY_AGENT_ID[id] ?? null
}

/**
 * Refresh the account list of the provider an ACP agent config belongs to.
 * Used when an agent-native browser callback completes a sign-in and the
 * renderer has no account-specific enrollment form to bind to.
 */
export function notifySignedInProviderForConfig(
  configId: string,
  change: AccountListChange = { reason: 'sign-in' }
): void {
  switch (providerForConfigId(configId)) {
    case 'claude':
      notifyClaudeAccountListChanged(change)
      break
    case 'codex':
      notifyCodexAccountListChanged(change)
      break
    case 'antigravity':
      notifyAntigravityAccountListChanged(change)
      break
    case 'commandcode':
      notifyCommandCodeAccountListChanged(change)
      break
  }
}
