/**
 * Which agent config a chat as a bot spawns.
 *
 * The renderer owns the spawn, so a bot's chat needs a real configured agent
 * even when the bot's engine is a custom API provider: the host overlays that
 * provider onto an OpenCode process. Picking "whatever the user chose for an
 * unrelated chat" silently is wrong, and failing with "choose an agent" for a
 * bot that never asked for one is worse. The order is: the bot's own choice, an
 * OpenCode config for a custom-API bot, the last chat's agent, then any agent
 * there is. A stale id (a deleted config) is not a choice.
 */

import { isOpenCodeIdentity } from '@/lib/agents/opencode-identity'

/** The part of a bot's manifest this rule reads. */
export interface BotAgentBinding {
  kind: 'acp' | 'opencode-api'
  agentId?: string | null
  /** The real routing-slot account key pinned to this binding, when any. */
  accountId?: string | null
}

/** The part of a stored agent config this rule reads. */
export interface AgentConfigChoice {
  id: string
  name: string
  templateId?: string
  command?: string
}

function isOpenCode(config: AgentConfigChoice): boolean {
  return isOpenCodeIdentity({
    id: config.id,
    templateId: config.templateId,
    command: config.command
  })
}

/**
 * The config id to spawn, or `null` when the binding can no longer be
 * resolved. A stale explicit binding is never silently replaced by the first
 * configured agent; the caller shows/changes the unavailable binding instead.
 */
export function agentForBot(
  binding: BotAgentBinding,
  configs: readonly AgentConfigChoice[],
  lastSelected: string | null
): string | null {
  const known = (id: string | null | undefined): string | null =>
    id && configs.some((config) => config.id === id) ? id : null

  if (binding.kind === 'opencode-api') {
    return configs.find(isOpenCode)?.id ?? null
  }

  const requested = binding.agentId?.trim()
  if (requested) return known(requested)
  return known(lastSelected)
}
