import { describe, expect, it } from 'vitest'
import type { AgentCapabilities } from '@/lib/acp-api'
import {
  advertises,
  agentsNeedingTransport,
  compatibilityWarning,
  type ProbedAgent
} from './mcp-agent-compatibility'

function capabilities(mcp: Record<string, unknown> | null): AgentCapabilities {
  return { mcpCapabilities: mcp } as unknown as AgentCapabilities
}

function probed(name: string | undefined, mcp: Record<string, unknown> | null): ProbedAgent {
  return { agentId: `agent-${name ?? 'x'}`, name, capabilities: capabilities(mcp) }
}

describe('advertises', () => {
  it('reads the advertised flag for http and sse', () => {
    const agent = probed('Claude', { http: true, sse: false })
    expect(advertises(agent, 'http')).toBe(true)
    expect(advertises(agent, 'sse')).toBe(false)
  })

  it('treats an agent that said nothing as able to use it', () => {
    // No `mcpCapabilities` at all: nothing to warn about, not a failure.
    expect(advertises({ agentId: 'x', capabilities: null }, 'http')).toBe(true)
    expect(advertises({ agentId: 'x', capabilities: capabilities(null) }, 'sse')).toBe(true)
  })

  it('treats an advertised but empty object as not supporting the transport', () => {
    expect(advertises(probed('Codex', {}), 'http')).toBe(false)
  })
})

describe('agentsNeedingTransport', () => {
  it('lists only the agents that cannot use it, in order and once', () => {
    const agents = [
      probed('Claude', { http: true }),
      probed('Codex', { http: false }),
      probed('Codex', { http: false }),
      probed('Gemini', null)
    ]
    expect(agentsNeedingTransport(agents, 'http')).toEqual(['Codex'])
  })

  it('falls back to the agent id when no display name resolves', () => {
    const agent = { agentId: 'agent-7', capabilities: capabilities({ sse: false }) }
    expect(agentsNeedingTransport([agent], 'sse')).toEqual(['agent-7'])
  })

  it('is empty when everyone can use it', () => {
    expect(agentsNeedingTransport([probed('Claude', { http: true })], 'http')).toEqual([])
  })
})

describe('compatibilityWarning', () => {
  it('names one agent and says it starts without the server', () => {
    expect(compatibilityWarning([probed('Codex', { http: false })], 'http')).toBe(
      'Codex cannot use an HTTP server, so a new chat on it starts without this server.'
    )
  })

  it('names several agents', () => {
    expect(
      compatibilityWarning(
        [probed('Codex', { sse: false }), probed('Gemini', { sse: false })],
        'sse'
      )
    ).toBe(
      'Codex, Gemini cannot use an SSE server, so a new chat on them starts without this server.'
    )
  })

  it('says nothing when nobody is affected', () => {
    expect(compatibilityWarning([probed('Claude', { http: true })], 'http')).toBeNull()
  })
})
