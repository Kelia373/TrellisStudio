/**
 * Pure mapping between the chat model selector's `(configId, modelId, thoughtLevel)`
 * choice and a bot's persisted `EngineBinding`.
 *
 * Users pick directly from the familiar chat agent/model selector without ever
 * confronting "ACP agent vs OpenCode API" jargon. When the selected model
 * belongs to a configured custom API provider (exposed under OpenCode as
 * `<providerId>/<model>` or matching a configured provider's model list), it
 * maps cleanly to `{ kind: 'opencode-api', providerId, model }`; otherwise it
 * maps to `{ kind: 'acp', agentId, model }`.
 *
 * The reasoning effort (`thought_level` config value) rides on the binding as
 * `thoughtLevel`, and is translated into the chat launch payload by
 * {@link pendingOptionsForBinding} once a session advertises its options.
 */

import { flattenConfigOptionValues } from '@/components/chat/chat-input-bar-config'
import type { SessionConfigOption } from '@/lib/acp-api'
import { isOpenCodeIdentity } from '@/lib/agents/opencode-identity'
import type { ApiProviderView } from '@/lib/api-providers'
import type { EngineBinding } from '@/lib/bots-api'

/** ACP semantic category of the reasoning-effort option. */
const THOUGHT_LEVEL_CATEGORY = 'thought_level'

export interface BotAgentConfigRef {
  id: string
  name: string
  templateId?: string | null
  command?: string | null
}

export interface BotModelSelection {
  configId: string | null
  modelId: string | null
  thoughtLevel?: string | null
}

/** True when a configured agent runs OpenCode (the host engine for custom API providers). */
export function isOpenCodeConfig(config: BotAgentConfigRef | null | undefined): boolean {
  if (!config) return false
  return isOpenCodeIdentity({
    id: config.id,
    templateId: config.templateId,
    command: config.command
  })
}

/**
 * The model id a bot binding advertises to an agent: custom API providers
 * expose their models as `<providerId>/<model>`, while the persisted binding
 * keeps `providerId` and the bare `model` in separate fields. An already
 * prefixed model id is kept as-is.
 */
export function canonicalBindingModelId(
  binding: Pick<EngineBinding, 'providerId' | 'model'> | null | undefined
): string | null {
  const model = binding?.model?.trim()
  if (!model) return null
  const providerId = binding?.providerId?.trim()
  if (!providerId || model.includes('/')) return model
  return `${providerId}/${model}`
}

/**
 * Map a chat model-selector pick `(configId, modelId, thoughtLevel)` into a
 * persisted `EngineBinding`. Preserves custom API provider bindings
 * automatically when an OpenCode model matches a configured API provider.
 */
export function selectionToEngineBinding(
  selection: BotModelSelection,
  agentConfigs: readonly BotAgentConfigRef[],
  apiProviders: readonly Pick<ApiProviderView, 'id' | 'models'>[] = []
): EngineBinding {
  const configId = selection.configId?.trim() || null
  const modelId = selection.modelId?.trim() || null
  const thoughtLevel = selection.thoughtLevel?.trim() || null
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
          model: bare || null,
          ...(thoughtLevel ? { thoughtLevel } : {})
        }
      }
    }
    const byModel = apiProviders.find((provider) => provider.models.includes(modelId))
    if (byModel) {
      return {
        kind: 'opencode-api',
        agentId: null,
        providerId: byModel.id,
        model: modelId,
        ...(thoughtLevel ? { thoughtLevel } : {})
      }
    }
  }

  return {
    kind: 'acp',
    agentId: configId,
    providerId: null,
    model: modelId,
    ...(thoughtLevel ? { thoughtLevel } : {})
  }
}

/**
 * Project a persisted `EngineBinding` back to `(configId, modelId, thoughtLevel)`
 * for rendering inside the chat model selector.
 */
export function engineBindingToSelection(
  binding: EngineBinding | null | undefined,
  agentConfigs: readonly BotAgentConfigRef[]
): BotModelSelection {
  if (!binding) {
    return { configId: null, modelId: null }
  }
  const modelId = canonicalBindingModelId(binding)
  if (binding.kind === 'opencode-api') {
    const openCode = agentConfigs.find((config) => isOpenCodeConfig(config))
    return {
      // A custom-API bot needs an OpenCode body; when none is configured keep
      // the historical selection empty instead of pinning the first config.
      configId: openCode?.id ?? null,
      modelId,
      ...(binding.thoughtLevel ? { thoughtLevel: binding.thoughtLevel } : {})
    }
  }
  const agentId = binding.agentId?.trim() || null
  // Preserve an explicit (possibly missing/inactive) historical binding id so
  // the UI can mark it unavailable; never silently substitute agentConfigs[0].
  return {
    configId: agentId,
    modelId,
    ...(binding.thoughtLevel ? { thoughtLevel: binding.thoughtLevel } : {})
  }
}

/** The launch payload the chat store applies to a fresh bot session. */
export interface BotChatLaunchOptions {
  modelId?: string
  configValues: Record<string, string>
}

/**
 * Translate a bot's `EngineBinding` (model + reasoning effort) into the chat
 * store's pending-options shape, scoped to the options a session advertises:
 * the effort is only queued when the session has a `thought_level` option that
 * offers the stored value, so a binding saved for one agent never breaks a
 * session on another.
 */
export function pendingOptionsForBinding(
  binding: EngineBinding,
  configOptions: readonly SessionConfigOption[] | null | undefined
): BotChatLaunchOptions {
  const configValues: Record<string, string> = {}
  const modelId = canonicalBindingModelId(binding) ?? undefined
  const wanted = binding.thoughtLevel?.trim()
  const thought =
    configOptions?.find(
      (option) => option.category === THOUGHT_LEVEL_CATEGORY || option.id === THOUGHT_LEVEL_CATEGORY
    ) ?? null
  if (thought && wanted) {
    const offered = flattenConfigOptionValues(thought).map((entry) => entry.value)
    const isSelect = thought.type !== 'boolean'
    if (isSelect ? offered.includes(wanted) : wanted === 'true' || wanted === 'false') {
      configValues[thought.id] = wanted
    }
  }
  return { ...(modelId ? { modelId } : {}), configValues }
}

/** Alias naming the launcher-options projection explicitly. */
export function engineBindingToLauncherOptions(
  binding: EngineBinding,
  configOptions: readonly SessionConfigOption[] | null | undefined
): BotChatLaunchOptions {
  return pendingOptionsForBinding(binding, configOptions)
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
