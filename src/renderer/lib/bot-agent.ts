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

/** The part of a bot's manifest this rule reads. */
export interface BotAgentBinding {
  kind: 'acp' | 'opencode-api'
  agentId?: string | null
}

/** The part of a stored agent config this rule reads. */
export interface AgentConfigChoice {
  id: string
  name: string
  templateId?: string
  command?: string
}

function isOpenCode(config: AgentConfigChoice): boolean {
  if (config.templateId === 'opencode') return true
  const command = (config.command ?? '').trim().split(/[\\/]/).pop() ?? ''
  return command === 'opencode' || command === 'opencode.exe'
}

/**
 * The config id to spawn, or `null` when the host has no configured agent at
 * all (then the caller has nothing honest to start).
 */
export function agentForBot(
  binding: BotAgentBinding,
  configs: readonly AgentConfigChoice[],
  lastSelected: string | null
): string | null {
  const known = (id: string | null | undefined): string | null =>
    id && configs.some((config) => config.id === id) ? id : null

  const chosen = known(binding.agentId)
  if (chosen) return chosen

  if (binding.kind === 'opencode-api') {
    const opencode = configs.find(isOpenCode)
    if (opencode) return opencode.id
  }

  return known(lastSelected) ?? configs[0]?.id ?? null
}
