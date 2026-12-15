import { describe, expect, it } from 'vitest'
import {
  engineBindingToSelection,
  formatBotModelSummary,
  selectionToEngineBinding
} from './bot-model-binding'

const AGENTS = [
  { id: 'cfg-claude', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' },
  { id: 'cfg-opencode', name: 'OpenCode', templateId: 'opencode', command: 'opencode' }
]

const PROVIDERS = [{ id: 'apip-relay', name: 'Work relay', models: ['gpt-5', 'o3-mini'] }]

describe('bot-model-binding', () => {
  it('maps a regular ACP agent and model pick to an acp EngineBinding', () => {
    expect(
      selectionToEngineBinding(
        { configId: 'cfg-claude', modelId: 'claude-sonnet-4' },
        AGENTS,
        PROVIDERS
      )
    ).toEqual({
      kind: 'acp',
      agentId: 'cfg-claude',
      providerId: null,
      model: 'claude-sonnet-4'
    })
  })

  it('maps an OpenCode custom-provider model pick to opencode-api automatically', () => {
    expect(
      selectionToEngineBinding(
        { configId: 'cfg-opencode', modelId: 'apip-relay/gpt-5' },
        AGENTS,
        PROVIDERS
      )
    ).toEqual({
      kind: 'opencode-api',
      agentId: null,
      providerId: 'apip-relay',
      model: 'gpt-5'
    })

    expect(
      selectionToEngineBinding({ configId: 'cfg-opencode', modelId: 'o3-mini' }, AGENTS, PROVIDERS)
    ).toEqual({
      kind: 'opencode-api',
      agentId: null,
      providerId: 'apip-relay',
      model: 'o3-mini'
    })
  })

  it('projects persisted EngineBindings back into selector state and readable summaries', () => {
    expect(
      engineBindingToSelection(
        { kind: 'opencode-api', agentId: null, providerId: 'apip-relay', model: 'gpt-5' },
        AGENTS
      )
    ).toEqual({
      configId: 'cfg-opencode',
      modelId: 'gpt-5'
    })

    expect(
      formatBotModelSummary(
        { kind: 'acp', agentId: 'cfg-claude', providerId: null, model: 'claude-sonnet-4' },
        AGENTS,
        PROVIDERS
      )
    ).toBe('Claude Code · claude-sonnet-4')

    expect(
      formatBotModelSummary(
        { kind: 'opencode-api', agentId: null, providerId: 'apip-relay', model: 'gpt-5' },
        AGENTS,
        PROVIDERS
      )
    ).toBe('Work relay · gpt-5')
  })
})
