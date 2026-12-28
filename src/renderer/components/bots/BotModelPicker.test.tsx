import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

const state = vi.hoisted(() => ({
  activation: {
    loaded: false,
    oauthActiveAgentIds: new Set<string>(['claude-acp', 'codex-acp', 'antigravity-acp']),
    apiActiveAgentIds: new Set<string>(['opencode'])
  },
  captured: null as null | {
    entries: string[]
    currentConfigId: string | null
    agentName: string | null
  }
}))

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
  entry('gemini', 'Gemini CLI'),
  entry('command-code-acp', 'Command Code'),
  entry('opencode', 'OpenCode'),
  entry('codex-acp', 'Codex'),
  entry('antigravity-acp', 'Antigravity'),
  entry('claude-acp', 'Claude Code')
]

vi.mock('@/hooks/use-resolved-supported-acp-agents', () => ({
  useResolvedSupportedAcpAgents: () => ENTRIES
}))

vi.mock('@/components/chat/agent-model-selector/use-activated-agents', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/components/chat/agent-model-selector/use-activated-agents')
    >()
  return { ...actual, useActivatedAgents: () => state.activation }
})

vi.mock('@/stores/acp-store', () => {
  const configs = [
    'gemini|Gemini CLI',
    'command-code-acp|Command Code',
    'opencode|OpenCode',
    'codex-acp|Codex',
    'antigravity-acp|Antigravity',
    'claude-acp|Claude Code'
  ].map((raw) => {
    const [id, name] = raw.split('|')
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
  })
  const useAcpStore = (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ agentConfigs: configs, agentOptionsCache: {} })
  return { useAcpStore }
})

vi.mock('@/lib/api-providers', () => ({
  listApiProviders: async () => ({ ok: true, data: [] })
}))

vi.mock('@/components/chat/agent-model-selector/AgentModelSelector', () => ({
  AgentModelSelector: ({ draft }: { draft: { source: any; agentName: string | null } }) => {
    state.captured = {
      entries: draft.source.entries.map((item: SupportedAcpAgentEntry) => item.id),
      currentConfigId: draft.source.currentConfigId,
      agentName: draft.agentName
    }
    return <div data-testid="selector-stub">{draft.agentName}</div>
  }
}))

import { BotModelPicker } from './BotModelPicker'

beforeEach(() => {
  state.activation = {
    loaded: false,
    oauthActiveAgentIds: new Set(['claude-acp', 'codex-acp', 'antigravity-acp']),
    apiActiveAgentIds: new Set(['opencode'])
  }
  state.captured = null
})

describe('BotModelPicker activation filter', () => {
  it('filters the first frame of a new bot to activated accounts only (no Gemini CLI)', () => {
    render(
      <BotModelPicker
        value={{ kind: 'acp', agentId: 'acp-registry:gemini', providerId: null, model: null }}
        keepInactiveSelection={false}
        onChange={() => {}}
      />
    )
    expect(state.captured?.entries).not.toContain('gemini')
    expect(state.captured?.entries).toEqual([
      'opencode',
      'codex-acp',
      'antigravity-acp',
      'claude-acp'
    ])
    expect(state.captured?.currentConfigId).not.toBe('acp-registry:gemini')
    expect(screen.queryByText('Gemini CLI')).toBeNull()
  })

  it('keeps an existing bot current inactive agent only when requested', () => {
    render(
      <BotModelPicker
        value={{ kind: 'acp', agentId: 'acp-registry:gemini', providerId: null, model: null }}
        onChange={() => {}}
      />
    )
    expect(state.captured?.entries).toContain('gemini')
    expect(state.captured?.currentConfigId).toBe('acp-registry:gemini')
  })
})
