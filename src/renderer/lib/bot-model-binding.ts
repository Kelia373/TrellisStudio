/**
 * Pure mapping between the chat model selector's `(configId, modelId)` choice
 * and a bot's persisted `EngineBinding`.
 *
 * Users pick directly from the familiar chat agent/model selector without ever
 * confronting "ACP agent vs OpenCode API" jargon. When the selected model
 * belongs to a configured custom API provider (exposed under OpenCode as
 * `<providerId>/<model>` or matching a configured provider's model list), it
 * maps cleanly to `{ kind: 'opencode-api', providerId, model }`; otherwise it
 * maps to `{ kind: 'acp', agentId, model }`.
 */

import type { ApiProviderView } from '@/lib/api-providers'
import type { EngineBinding } from '@/lib/bots-api'

export interface BotAgentConfigRef {
  id: string
  name: string
  templateId?: string | null
  command?: string | null
}

export interface BotModelSelection {
  configId: string | null
  modelId: string | null
}

/** True when a configured agent runs OpenCode (the host engine for custom API providers). */
export function isOpenCodeConfig(config: BotAgentConfigRef | null | undefined): boolean {
  if (!config) return false
  if (config.templateId === 'opencode') return true
  return /(?:^|[/\\])opencode(?:\.exe)?$/i.test((config.command ?? '').trim())
}

/**
 * Map a chat model-selector pick `(configId, modelId)` into a persisted
 * `EngineBinding`. Preserves custom API provider bindings automatically when
 * an OpenCode model matches a configured API provider.
 */
export function selectionToEngineBinding(
  selection: BotModelSelection,
  agentConfigs: readonly BotAgentConfigRef[],
  apiProviders: readonly Pick<ApiProviderView, 'id' | 'models'>[] = []
): EngineBinding {
  const configId = selection.configId?.trim() || null
  const modelId = selection.modelId?.trim() || null
  const config = configId ? agentConfigs.find((item) => item.id === configId) : null

  if (config && isOpenCodeConfig(config) && modelId && apiProviders.length > 0) {
    // OpenCode custom provider models may be prefixed `<providerId>/<model>`
    // or match a configured provider's explicit model list.
    const slash = modelId.indexOf('/')
    if (slash > 0) {
      const prefix = modelId.slice(0, slash)
      const bare = modelId.slice(slash + 1)
      const byPrefix = apiProviders.find((provider) => provider.id === prefix)
      if (byPrefix) {
        return {
          kind: 'opencode-api',
          agentId: null,
          providerId: byPrefix.id,
          model: bare || null
        }
      }
    }
    const byModel = apiProviders.find((provider) => provider.models.includes(modelId))
    if (byModel) {
      return {
        kind: 'opencode-api',
        agentId: null,
        providerId: byModel.id,
        model: modelId
      }
    }
  }

  return {
    kind: 'acp',
    agentId: configId,
    providerId: null,
    model: modelId
  }
}

/**
 * Project a persisted `EngineBinding` back to `(configId, modelId)` for
 * rendering inside the chat model selector.
 */
export function engineBindingToSelection(
  binding: EngineBinding | null | undefined,
  agentConfigs: readonly BotAgentConfigRef[]
): BotModelSelection {
  if (!binding) {
    return { configId: agentConfigs[0]?.id ?? null, modelId: null }
  }
  if (binding.kind === 'opencode-api') {
    const openCode = agentConfigs.find((config) => isOpenCodeConfig(config))
    return {
      configId: openCode?.id ?? agentConfigs[0]?.id ?? null,
      modelId: binding.model ?? null
    }
  }
  const hasConfig = binding.agentId
    ? agentConfigs.some((config) => config.id === binding.agentId)
    : false
  return {
    configId: hasConfig ? (binding.agentId ?? null) : (agentConfigs[0]?.id ?? null),
    modelId: binding.model ?? null
  }
}

/** Readable summary label for a bot's engine binding (e.g. `Claude Code · claude-sonnet-4`). */
export function formatBotModelSummary(
  binding: EngineBinding,
  agentConfigs: readonly BotAgentConfigRef[],
  apiProviders: readonly Pick<ApiProviderView, 'id' | 'name'>[] = []
): string {
  if (binding.kind === 'opencode-api') {
    const provider = apiProviders.find((item) => item.id === binding.providerId)
    const parts = [provider?.name ?? 'Custom API provider', binding.model].filter(Boolean)
    return parts.join(' · ')
  }
  const agent = agentConfigs.find((item) => item.id === binding.agentId)
  const parts = [agent?.name ?? 'Default agent', binding.model].filter(Boolean)
  return parts.join(' · ')
}
