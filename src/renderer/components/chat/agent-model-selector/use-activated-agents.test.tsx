import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

const state = vi.hoisted(() => ({
  claude: null as { accounts: Array<{ signedIn: boolean }> } | null,
  codex: null as { accounts: Array<{ signedIn: boolean }> } | null,
  antigravity: null as { accounts: Array<{ signedIn: boolean }> } | null,
  commandCode: null as { accounts: Array<{ signedIn: boolean }> } | null,
  apiProviders: [] as Array<Record<string, unknown>>
}))

vi.mock('@/hooks/use-claude-accounts', () => ({
  useClaudeAccounts: () => ({ snapshot: state.claude })
}))
vi.mock('@/hooks/use-codex-accounts', () => ({
  useCodexAccounts: () => ({ snapshot: state.codex })
}))
vi.mock('@/hooks/use-antigravity-accounts', () => ({
  useAntigravityAccounts: () => ({ snapshot: state.antigravity })
}))
vi.mock('@/hooks/use-commandcode-accounts', () => ({
  useCommandCodeAccounts: () => ({ snapshot: state.commandCode })
}))
vi.mock('@/lib/api-providers', () => ({
  listApiProviders: async () => ({ ok: true, data: state.apiProviders })
}))

import {
  type ActivatedAgents,
  filterActivatedAgentEntries,
  useActivatedAgents
} from './use-activated-agents'

function config(id: string, name: string): StoredAgentConfig {
  return {
    id: `acp-registry:${id}`,
    configId: `acp-registry:${id}`,
    name,
    command: id,
    args: [],
    env: {},
    allowTerminal: false,
    templateId: id
  }
}

function entry(id: string, name: string): SupportedAcpAgentEntry {
  const c = config(id, name)
  return {
    id,
    configId: c.configId ?? c.id,
    agent: { id, name, version: '', description: '', distribution: {} },
    config: c,
    status: 'ready',
    installed: true,
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    source: 'bundled'
  }
}

const ENTRIES = [
  entry('command-code-acp', 'Command Code'),
  entry('opencode', 'OpenCode'),
  entry('gemini', 'Gemini CLI'),
  entry('codex-acp', 'Codex'),
  entry('antigravity-acp', 'Antigravity')
]

const ACTIVATED: ActivatedAgents = {
  loaded: true,
  oauthActiveAgentIds: new Set(['command-code-acp']),
  apiActiveAgentIds: new Set(['opencode'])
}

beforeEach(() => {
  state.claude = { accounts: [{ signedIn: false }] }
  state.codex = { accounts: [{ signedIn: false }] }
  state.antigravity = { accounts: [{ signedIn: false }] }
  state.commandCode = { accounts: [{ signedIn: true }] }
  state.apiProviders = []
})

describe('activated agent selector filter', () => {
  it('only admits agents backed by an activated OAuth or API account', () => {
    expect(filterActivatedAgentEntries(ENTRIES, ACTIVATED, null).map((e) => e.id)).toEqual([
      'command-code-acp',
      'opencode'
    ])
  })

  it('keeps a current old-session agent as its own fallback and custom agents', () => {
    const custom: SupportedAcpAgentEntry = {
      ...entry('custom-agent', 'My Custom Agent'),
      id: 'custom-agent',
      configId: 'custom-agent',
      config: {
        ...config('custom-agent', 'My Custom Agent'),
        id: 'custom-agent',
        configId: 'custom-agent'
      },
      source: 'custom'
    }
    const kept = filterActivatedAgentEntries([...ENTRIES, custom], ACTIVATED, 'acp-registry:gemini')
    expect(kept.map((e) => e.id)).toEqual([
      'command-code-acp',
      'opencode',
      'gemini',
      'custom-agent'
    ])
  })

  it('reads signed-in OAuth accounts and saved API provider bindings', async () => {
    state.apiProviders = [
      {
        id: 'apip-minimax',
        name: 'MiniMaxPlan',
        kind: 'openai-compatible',
        baseUrl: 'https://api.minimax.cn/v1',
        models: ['MiniMax-M2'],
        enabled: true,
        hasApiKey: true,
        agentId: 'opencode',
        effectiveAgentId: 'opencode'
      }
    ]
    const { result } = renderHook(() => useActivatedAgents())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect([...result.current.oauthActiveAgentIds]).toEqual(['command-code-acp'])
    expect([...result.current.apiActiveAgentIds]).toEqual(['opencode'])
  })

  it('keeps the catalogue unchanged while no account source has resolved', () => {
    const unknown: ActivatedAgents = {
      loaded: false,
      oauthActiveAgentIds: new Set(),
      apiActiveAgentIds: new Set()
    }
    expect(filterActivatedAgentEntries(ENTRIES, unknown, null)).toHaveLength(ENTRIES.length)
  })
})
