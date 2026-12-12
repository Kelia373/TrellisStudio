import { describe, expect, it } from 'vitest'
import type { AgentCapabilities } from '@/lib/acp-api'
import { agentCompatibility, transportSupport } from './mcp-agent-compatibility'

function capabilities(mcp: Record<string, unknown> | null): AgentCapabilities {
  return { mcpCapabilities: mcp } as unknown as AgentCapabilities
}

describe('transportSupport', () => {
  it('always supports stdio, even before the agent has run', () => {
    expect(transportSupport('stdio', null)).toBe('supported')
    expect(transportSupport('stdio', capabilities({ http: false, sse: false }))).toBe('supported')
  })

  it('reads the advertised flag for http and sse', () => {
    const http = capabilities({ http: true, sse: false })
    expect(transportSupport('http', http)).toBe('supported')
    expect(transportSupport('sse', http)).toBe('unsupported')
    expect(transportSupport('sse', capabilities({ http: true, sse: true }))).toBe('supported')
  })

  it('treats an agent that advertised neither as unsupported, not unknown', () => {
    expect(transportSupport('http', capabilities({}))).toBe('unsupported')
    expect(transportSupport('sse', capabilities({}))).toBe('unsupported')
  })

  it('treats an agent with no capabilities yet as unknown', () => {
    expect(transportSupport('http', null)).toBe('unknown')
    expect(transportSupport('http', capabilities(null))).toBe('unknown')
  })
})

describe('agentCompatibility', () => {
  const agents = [
    { configId: 'claude', name: 'Claude' },
    { configId: 'codex', name: 'Codex' },
    { configId: 'gemini', name: 'Gemini' }
  ]

  it('keeps the configured order and one row per agent', () => {
    const rows = agentCompatibility(agents, 'http', (id) =>
      id === 'claude'
        ? capabilities({ http: true })
        : id === 'codex'
          ? capabilities({ http: false })
          : null
    )
    expect(rows).toEqual([
      { agent: 'Claude', support: 'supported' },
      { agent: 'Codex', support: 'unsupported' },
      { agent: 'Gemini', support: 'unknown' }
    ])
  })

  it('drops a config that has no configId rather than showing a nameless row', () => {
    const rows = agentCompatibility([{ configId: undefined, name: 'Broken' }], 'stdio', () => null)
    expect(rows).toEqual([])
  })
})
