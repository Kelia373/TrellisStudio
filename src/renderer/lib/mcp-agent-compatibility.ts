/**
 * Which of the settings page's agents can use an MCP server, from the
 * capabilities each agent advertised at `initialize` — no new protocol, no
 * probe of its own.
 *
 * Stdio is mandatory in ACP, so every agent can start a stdio server. HTTP and
 * SSE are optional: an agent that did not advertise them is one the host will
 * now skip for that server (it used to fail the whole session), so the settings
 * page says so before the chat starts. An agent that has not run yet has
 * advertised nothing: it reads as unknown, not as a failure.
 */

import type { AgentCapabilities } from '@/lib/acp-api'

/** A server's transport, as the settings page knows it. */
export type McpTransport = 'stdio' | 'http' | 'sse'

/** Whether one agent can use a server of this transport. */
export type TransportSupport = 'supported' | 'unsupported' | 'unknown'

/**
 * `supported` for a stdio server and for an agent that advertised the
 * transport; `unsupported` for an agent that advertised `mcpCapabilities` but
 * not this one; `unknown` before the agent has ever initialized.
 */
export function transportSupport(
  transport: McpTransport,
  capabilities: AgentCapabilities | null | undefined
): TransportSupport {
  if (transport === 'stdio') return 'supported'
  const advertised = capabilities?.mcpCapabilities
  if (!advertised) return 'unknown'
  const flag = transport === 'http' ? advertised.http : advertised.sse
  return flag === true ? 'supported' : 'unsupported'
}

/** One row of the compatibility list. */
export interface AgentCompatibility {
  agent: string
  support: TransportSupport
}

/**
 * The compatibility of `transport` for each configured agent, in configured
 * order. An agent's capabilities come from any live process of its config; a
 * config that has never run is `unknown`.
 *
 * `liveAgentOf` is `(configId) => capabilities`: the caller owns the live-agent
 * mapping, so this stays testable without a store.
 */
export function agentCompatibility(
  agents: { configId?: string; name: string }[],
  transmit: McpTransport,
  capabilitiesOf: (configId: string) => AgentCapabilities | null | undefined
): AgentCompatibility[] {
  return agents
    .filter((agent): agent is { configId: string; name: string } => Boolean(agent.configId))
    .map((agent) => ({
      agent: agent.name,
      support: transportSupport(transmit, capabilitiesOf(agent.configId))
    }))
}
