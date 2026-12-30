import { describe, expect, it } from 'vitest'
import {
  canonicalBindingModelId,
  engineBindingToLauncherOptions,
  engineBindingToSelection,
  formatBotModelSummary,
  pendingOptionsForBinding,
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

  it('keeps the chosen reasoning effort on bindings and projects it back', () => {
    const acp = selectionToEngineBinding(
      { configId: 'cfg-claude', modelId: 'claude-sonnet-4', thoughtLevel: 'high' },
      AGENTS,
      PROVIDERS
    )
    expect(acp).toEqual({
      kind: 'acp',
      agentId: 'cfg-claude',
      providerId: null,
      model: 'claude-sonnet-4',
      thoughtLevel: 'high'
    })
    expect(engineBindingToSelection(acp, AGENTS)).toEqual({
      configId: 'cfg-claude',
      modelId: 'claude-sonnet-4',
      thoughtLevel: 'high'
    })

    const custom = selectionToEngineBinding(
      { configId: 'cfg-opencode', modelId: 'apip-relay/gpt-5', thoughtLevel: 'max' },
      AGENTS,
      PROVIDERS
    )
    expect(custom).toEqual({
      kind: 'opencode-api',
      agentId: null,
      providerId: 'apip-relay',
      model: 'gpt-5',
      thoughtLevel: 'max'
    })
    expect(engineBindingToSelection(custom, AGENTS)).toEqual({
      configId: 'cfg-opencode',
      modelId: 'apip-relay/gpt-5',
      thoughtLevel: 'max'
    })
    // Saving the selection back keeps the canonical provider + model pair.
    expect(
      selectionToEngineBinding(
        { configId: 'cfg-opencode', modelId: 'apip-relay/gpt-5', thoughtLevel: 'max' },
        AGENTS,
        PROVIDERS
      )
    ).toEqual(custom)
  })

  it('translates a binding into pending options scoped to the advertised thought_level option', () => {
    const options = [
      {
        id: 'thinking',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      }
    ]
    expect(
      pendingOptionsForBinding({ kind: 'acp', model: 'sonnet-4', thoughtLevel: 'high' }, options)
    ).toEqual({ modelId: 'sonnet-4', configValues: { thinking: 'high' } })
    // A value this agent does not offer is dropped instead of failing the chat.
    expect(
      pendingOptionsForBinding({ kind: 'acp', model: 'sonnet-4', thoughtLevel: 'max' }, options)
    ).toEqual({ modelId: 'sonnet-4', configValues: {} })
    // No options advertised yet (cold cache): keep the model, defer the effort.
    expect(
      pendingOptionsForBinding({ kind: 'acp', model: 'sonnet-4', thoughtLevel: 'high' }, [])
    ).toEqual({ modelId: 'sonnet-4', configValues: {} })
  })

  it('projects persisted EngineBindings back into selector state and readable summaries', () => {
    expect(
      engineBindingToSelection(
        { kind: 'opencode-api', agentId: null, providerId: 'apip-relay', model: 'gpt-5' },
        AGENTS
      )
    ).toEqual({
      configId: 'cfg-opencode',
      modelId: 'apip-relay/gpt-5'
    })
    // An already-prefixed stored id is not prefixed twice.
    expect(canonicalBindingModelId({ providerId: 'apip-relay', model: 'apip-relay/gpt-5' })).toBe(
      'apip-relay/gpt-5'
    )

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

  it('builds launcher options with the provider-prefixed model for custom API providers', () => {
    const binding = {
      kind: 'opencode-api' as const,
      agentId: null,
      providerId: 'apip-77b664cb-1234',
      model: 'gpt-5.2',
      thoughtLevel: 'high'
    }
    const options = [
      {
        id: 'thinking',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      }
    ]
    expect(pendingOptionsForBinding(binding, options)).toEqual({
      modelId: 'apip-77b664cb-1234/gpt-5.2',
      configValues: { thinking: 'high' }
    })
    expect(engineBindingToLauncherOptions(binding, options)).toEqual({
      modelId: 'apip-77b664cb-1234/gpt-5.2',
      configValues: { thinking: 'high' }
    })
  })
})
