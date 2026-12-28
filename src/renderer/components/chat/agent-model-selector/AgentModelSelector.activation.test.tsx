import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

const state = vi.hoisted(() => ({
  activation: {
    loaded: false,
    oauthActiveAgentIds: new Set<string>(),
    apiActiveAgentIds: new Set<string>()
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
  entry('claude-acp', 'Claude Code'),
  entry('codex-acp', 'Codex')
]
const AGENT_CONFIGS = ENTRIES.map((item) => item.config!)

const acpState = vi.hoisted(() => ({
  current: {} as Record<string, unknown>
}))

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
  const useAcpStore = Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector(acpState.current),
    {
      getState: () => acpState.current
    }
  )
  return { useAcpStore }
})
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))

import { AgentModelSelector } from './AgentModelSelector'
import type { SelectorSource } from './selector-source'

function source(over: Partial<SelectorSource> = {}): SelectorSource {
  return {
    kind: 'draft',
    key: 'activation-test',
    agentConfigs: AGENT_CONFIGS,
    entries: ENTRIES,
    currentConfigId: 'acp-registry:command-code-acp',
    armedConfigId: null,
    emptyChat: false,
    blocked: false,
    turnBusy: false,
    installingConfigId: null,
    install: () => {},
    workspace: { cwd: '/work', projectId: 'p1' },
    liveCatalog: null,
    pickCurrentModel: () => {},
    pickOtherModel: () => {},
    cancelThenSwitch: async () => {},
    selectAgent: () => {},
    modelStatus: null,
    updateAgentIds: null,
    ...over
  }
}

function renderSelector(props: Partial<Parameters<typeof AgentModelSelector>[0]> = {}) {
  return render(
    <AgentModelSelector
      draft={{ source: source(), agentName: 'Command Code' }}
      disabled={false}
      busy={false}
      modelOption={null}
      modelSource={null}
      thoughtLevel={null}
      fastMode={null}
      agentTemplateId="command-code-acp"
      agentIcon={null}
      genericOptions={[]}
      onSetConfig={() => {}}
      onSetModel={() => {}}
      {...props}
    />
  )
}

beforeEach(() => {
  localStorage.setItem('termul.modelPickerV2', '0')
  state.activation = {
    // Accounts have not resolved yet (loaded: false), but the active-account
    // sets already identify the activated agents. Gemini CLI is not among them.
    loaded: false,
    oauthActiveAgentIds: new Set(['command-code-acp', 'claude-acp']),
    apiActiveAgentIds: new Set(['opencode'])
  }
  acpState.current = {
    agentConfigs: AGENT_CONFIGS,
    agentOptionsCache: {},
    sessions: {},
    messages: {},
    promptQueues: {},
    configToLiveAgent: {},
    sessionIndex: [],
    launchingSessionIds: {},
    pendingPermissions: {},
    pendingQuestions: {},
    pendingSignIn: {},
    toolCalls: {},
    refreshingAgentModels: {},
    cancelAgentSwitch: () => {},
    pickModel: async () => {},
    setConfigOption: async () => {},
    setMode: async () => {}
  }
})

describe('AgentModelSelector strict activation on the first frame', () => {
  it('filters an inactive Gemini CLI out of the project new-chat selector on its very first frame', async () => {
    renderSelector()
    fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))

    expect(await screen.findByRole('tab', { name: /Command Code/ })).toBeInTheDocument()
    // The panel first frame has no Gemini CLI tab: filtering is strict even
    // while account sources are still resolving.
    expect(screen.queryByRole('tab', { name: /Gemini CLI/ })).toBeNull()
    expect(screen.queryByText(/Gemini CLI/)).toBeNull()
  })

  it('filters an inactive Gemini CLI out of an existing chat selector on its very first frame', async () => {
    acpState.current = {
      ...acpState.current,
      sessions: {
        s1: {
          id: 's1',
          agentId: 'agent-1',
          cwd: '/work',
          projectId: 'p1',
          status: 'active',
          activeTurn: false,
          openTurnId: null,
          modes: null,
          models: null,
          configOptions: [],
          lastError: null
        }
      },
      configToLiveAgent: { 'acp-registry:claude-acp\0/work\0': 'agent-1' },
      messages: { s1: [] }
    }
    renderSelector({ draft: undefined, sessionId: 's1' })
    fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))

    expect(await screen.findByRole('tab', { name: /Claude Code/ })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: /Gemini CLI/ })).toBeNull()
    expect(screen.queryByText(/Gemini CLI/)).toBeNull()
  })
})
