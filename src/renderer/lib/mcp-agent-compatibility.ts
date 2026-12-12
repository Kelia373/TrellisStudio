/**
 * Which of the agents that have already initialized cannot use an MCP server of
 * a given transport — the one thing the settings page has to warn about.
 *
 * The host now drops such a server from a chat instead of failing the session,
 * so the page says who loses it. Stdio is mandatory in ACP and needs no label;
 * an agent that advertised `mcpCapabilities` without the flag is listed; an
 * agent that has not initialized at all is not (it has said nothing yet).
 */

import type { AgentCapabilities } from '@/lib/acp-api'

/** A server's remote transport. */
export type RemoteTransport = 'http' | 'sse'

/** One agent that has initialized, as the caller can name it. */
export interface ProbedAgent {
  /** The live agent id: the fallback when the config's display name is gone. */
  agentId: string
  /** The configured agent's name, when one resolves for this live process. */
  name?: string
  capabilities: AgentCapabilities | null | undefined
}

/**
 * Whether this agent advertised `transport`. `true` only when the flag is
 * explicitly true; an agent with no `mcpCapabilities` has said nothing.
 */
export function advertises(agent: ProbedAgent, transmit: RemoteTransport): boolean {
  const mcp = agent.capabilities?.mcpCapabilities
  if (!mcp) return true
  return (transmit === 'http' ? mcp.http : mcp.sse) === true
}

/**
 * The agents that cannot use `transport`, by display name (or agent id when no
 * name resolves), deduplicated in order. Empty when everyone can.
 */
export function agentsNeedingTransport(agents: ProbedAgent[], transmit: RemoteTransport): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const agent of agents) {
    if (advertises(agent, transmit)) continue
    const label = agent.name?.trim() || agent.agentId
    if (seen.has(label)) continue
    seen.add(label)
    names.push(label)
  }
  return names
}

/** The one sentence the page shows, or `null` when nobody is affected. */
export function compatibilityWarning(
  agents: ProbedAgent[],
  transmit: RemoteTransport
): string | null {
  const names = agentsNeedingTransport(agents, transmit)
  if (names.length === 0) return null
  const who = names.length === 1 ? names[0] : names.join(', ')
  const pronoun = names.length === 1 ? 'it' : 'them'
  return `${who} cannot use an ${transmit.toUpperCase()} server, so a new chat on ${pronoun} starts without this server.`
}
