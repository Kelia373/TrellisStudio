/**
 * Reusable agent/model selector for Bots (CreateBotDialog & BotSettingsModal).
 *
 * Directly reuses the chat's `AgentModelSelector` expansion panel in `draft`
 * mode and translates selections through `bot-model-binding.ts` into the
 * persisted `EngineBinding`, hiding low-level ACP vs OpenCode API plumbing.
 */

import { useCallback, useId, useMemo } from 'react'
import { AgentModelSelector } from '@/components/chat/agent-model-selector/AgentModelSelector'
import {
  armableConfigId,
  catalogFromSessionState,
  type ModelCatalog
} from '@/components/chat/agent-model-selector/selector-model'
import type { SelectorSource } from '@/components/chat/agent-model-selector/selector-source'
import {
  type AgentSelectionPurpose,
  filterActivatedAgentEntries,
  isEntrySelectable,
  useActivatedAgents
} from '@/components/chat/agent-model-selector/use-activated-agents'
import {
  flattenConfigOptionValues,
  THOUGHT_LEVEL_CATEGORY
} from '@/components/chat/chat-input-bar-config'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import { useResolvedSupportedAcpAgents } from '@/hooks/use-resolved-supported-acp-agents'
import { defaultAccountKeyForAgent, engineBindingAvailability } from '@/lib/account-availability'
import type { SessionConfigOption } from '@/lib/acp-api'
import { canonicalAgentDisplayName } from '@/lib/agents/acp-registry'
import { apiProviderEffectiveAgentId } from '@/lib/agents/provider-agent-sync'
import { isApiProviderSchedulable } from '@/lib/api-provider-compat'
import type { ApiProviderView } from '@/lib/api-providers'
import {
  type BotAgentConfigRef,
  engineBindingToSelection,
  isOpenCodeConfig,
  selectionToEngineBinding
} from '@/lib/bot-model-binding'
import type { EngineBinding } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useQuotaStore } from '@/stores/quota-store'

export interface BotModelPickerProps {
  /** Current bot engine binding. */
  value: EngineBinding
  /** Optional working directory passed to the selector for catalog discovery. */
  cwd?: string
  disabled?: boolean
  /**
   * Keep an existing bot's current (possibly now-inactive) agent as its own
   * fallback. The create dialog disables this: it has no existing binding and
   * must show only agents backed by an activated account from its first frame.
   */
  keepInactiveSelection?: boolean
  onChange: (next: EngineBinding) => void
}

/**
 * Model options contributed directly by enabled API accounts compatible with
 * the OpenCode body. Saving/probing an OpenAI-compatible account (for example
 * Alibaba Cloud Bailian / DashScope) persists its model list on the provider
 * record; surfacing those models from the provider list keeps the Bot picker
 * complete even before an OpenCode overlay has warmed its own catalog cache.
 */
function providerModelsCatalog(
  config: BotAgentConfigRef | null,
  providers: readonly ApiProviderView[]
): ModelCatalog | null {
  if (!config || !isOpenCodeConfig(config)) return null
  const options = providers
    .filter(
      (provider) =>
        isApiProviderSchedulable(provider) &&
        apiProviderEffectiveAgentId(provider) === 'opencode' &&
        Array.isArray(provider.models) &&
        provider.models.length > 0
    )
    .flatMap((provider) =>
      provider.models.map((model) => {
        const trimmed = model.trim()
        return {
          value: `${provider.id}/${trimmed}`,
          name: trimmed,
          description: provider.name.trim() || provider.id
        }
      })
    )
    .filter((item) => item.name.length > 0)
  if (options.length === 0) return null
  return { id: 'model', source: 'models', options, currentValue: null }
}

/** Merge cached agent models with provider-backed models, preferring fresh provider entries. */
function mergeModelCatalogs(
  cached: ModelCatalog | null,
  provider: ModelCatalog | null,
  providers: readonly ApiProviderView[]
): ModelCatalog | null {
  if (!provider) return cached
  if (!cached) return provider
  const providerIds = new Set(providers.map((item) => item.id))
  const seen = new Set(provider.options.map((option) => option.value))
  const cachedExtras = cached.options.filter((option) => {
    if (seen.has(option.value)) return false
    const slash = option.value.indexOf('/')
    const prefix = slash > 0 ? option.value.slice(0, slash) : ''
    // A stale cached model from a configured provider must not survive after
    // the account's model list changed.
    if (prefix && providerIds.has(prefix)) return false
    return true
  })
  return {
    ...provider,
    options: [...provider.options, ...cachedExtras]
  }
}

/** Build the `modelOption` prop expected by `AgentModelSelector` from cached options + selection. */
function buildModelOption(
  cached: ModelCatalog | null,
  selectedModelId: string | null
): { option: SessionConfigOption | null; source: 'config' | 'models' | null } {
  if (!cached || cached.options.length === 0) {
    if (!selectedModelId) return { option: null, source: null }
    return {
      source: 'models',
      option: {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: selectedModelId,
        options: [{ value: selectedModelId, name: selectedModelId }]
      }
    }
  }
  const hasSelected = selectedModelId
    ? cached.options.some((item) => item.value === selectedModelId)
    : false
  const options = cached.options.map((item) => ({
    value: item.value,
    name: item.name,
    description: item.description ?? null
  }))
  if (selectedModelId && !hasSelected) {
    options.unshift({ value: selectedModelId, name: selectedModelId, description: null })
  }
  return {
    source: cached.source,
    option: {
      id: cached.id || 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      currentValue: selectedModelId ?? cached.currentValue ?? options[0]?.value ?? '',
      options
    }
  }
}

export function BotModelPicker({
  value,
  cwd = '',
  disabled = false,
  keepInactiveSelection = true,
  onChange
}: BotModelPickerProps): React.JSX.Element {
  const pickerId = useId()
  const agentConfigs = useAcpStore((state) => state.agentConfigs)
  const agentOptionsCache = useAcpStore((state) => state.agentOptionsCache)
  const supportedAgents = useResolvedSupportedAcpAgents(agentConfigs)
  const activation = useActivatedAgents()
  const availability = useAccountAvailability()
  const snapshot = availability.loaded ? availability.snapshot : null
  // API providers come from the shared quota store; no component-local fetch.
  const providers = useQuotaStore((state) => state.api.providers) as ApiProviderView[]
  const purpose: AgentSelectionPurpose = keepInactiveSelection ? 'history' : 'default-config'

  const selection = useMemo(
    () => engineBindingToSelection(value, agentConfigs),
    [value, agentConfigs]
  )

  // Same activated-account filter as the chat model selector, but with the
  // explicit purpose: creating a bot never exempts an inactive current config,
  // while editing shows a historical inactive binding read-only with a reason.
  const candidateEntries = useMemo(() => {
    return filterActivatedAgentEntries(
      supportedAgents,
      activation,
      keepInactiveSelection ? selection.configId : null,
      { strict: true, purpose }
    )
  }, [activation, keepInactiveSelection, purpose, selection.configId, supportedAgents])

  const bindingCheck = useMemo(
    () => engineBindingAvailability(value, snapshot, agentConfigs),
    [agentConfigs, snapshot, value]
  )

  const currentConfig = useMemo(
    () => agentConfigs.find((config) => config.id === selection.configId) ?? null,
    [agentConfigs, selection.configId]
  )

  const matchesConfig = useCallback(
    (entry: (typeof supportedAgents)[number], configId: string) =>
      armableConfigId(entry, agentConfigs) === configId ||
      entry.configId === configId ||
      Boolean(currentConfig?.templateId && entry.agent.id === currentConfig.templateId),
    [agentConfigs, currentConfig?.templateId]
  )

  const currentEntry = useMemo(() => {
    if (currentConfig) {
      const matched = candidateEntries.find((entry) => matchesConfig(entry, currentConfig.id))
      if (matched) return matched
    }
    return candidateEntries[0] ?? null
  }, [candidateEntries, currentConfig, matchesConfig])

  const effectiveConfigId = useMemo(() => {
    if (currentConfig && currentEntry && matchesConfig(currentEntry, currentConfig.id)) {
      return currentConfig.id
    }
    return currentEntry
      ? (armableConfigId(currentEntry, agentConfigs) ?? currentEntry.configId)
      : null
  }, [agentConfigs, currentConfig, currentEntry, matchesConfig])

  const effectiveConfig = useMemo(
    () => agentConfigs.find((config) => config.id === effectiveConfigId) ?? null,
    [agentConfigs, effectiveConfigId]
  )

  const cachedEntry = effectiveConfigId ? agentOptionsCache?.[effectiveConfigId] : undefined
  const cachedCatalog = useMemo(
    () =>
      cachedEntry
        ? catalogFromSessionState(cachedEntry.models ?? null, cachedEntry.configOptions ?? null)
        : null,
    [cachedEntry]
  )

  const providerCatalog = useMemo(
    () => providerModelsCatalog(effectiveConfig, providers),
    [effectiveConfig, providers]
  )
  const availableCatalog = useMemo(
    () => mergeModelCatalogs(cachedCatalog, providerCatalog, providers),
    [cachedCatalog, providerCatalog, providers]
  )
  // Persisted opencode-api bindings store the bare model id alongside the
  // provider id; match it to the provider's `<providerId>/<model>` option so
  // the picker shows one current row instead of a duplicate fallback.
  const selectedModelId = useMemo(() => {
    const raw = selection.modelId
    if (!raw || !providerCatalog) return raw
    if (providerCatalog.options.some((option) => option.value === raw)) return raw
    if (value.kind === 'opencode-api' && value.providerId) {
      const prefixed = `${value.providerId}/${raw}`
      if (providerCatalog.options.some((option) => option.value === prefixed)) return prefixed
    }
    const matches = providerCatalog.options.filter(
      (option) =>
        option.value.slice(option.value.indexOf('/') + 1) === raw && option.value.includes('/')
    )
    return matches.length === 1 ? matches[0].value : raw
  }, [providerCatalog, selection.modelId, value.kind, value.providerId])

  const { option: modelOption, source: modelSource } = useMemo(
    () => buildModelOption(availableCatalog, selectedModelId),
    [availableCatalog, selectedModelId]
  )

  // The reasoning-effort option the agent advertises (its `thought_level`
  // category), showing the bot's stored pick when the agent still offers it.
  const thoughtOption = useMemo<SessionConfigOption | null>(() => {
    const advertised =
      cachedEntry?.configOptions?.find((option) => option.category === THOUGHT_LEVEL_CATEGORY) ??
      null
    if (!advertised) return null
    const stored = selection.thoughtLevel?.trim()
    const offered = flattenConfigOptionValues(advertised).map((entry) => entry.value)
    const currentValue =
      stored && offered.includes(stored)
        ? stored
        : typeof advertised.currentValue === 'string'
          ? advertised.currentValue
          : advertised.currentValue
    return { ...advertised, currentValue }
  }, [cachedEntry, selection.thoughtLevel])

  const emitPick = useCallback(
    (configId: string | null, modelId: string | null, thoughtLevel: string | null): void => {
      if (configId) {
        const picked = candidateEntries.find(
          (entry) =>
            armableConfigId(entry, agentConfigs) === configId ||
            entry.configId === configId ||
            matchesConfig(entry, configId)
        )
        // A historical read-only binding cannot be re-selected as a new valid
        // default; the user must pick an executable agent.
        if (picked && !isEntrySelectable(picked)) return
      }
      const binding = selectionToEngineBinding(
        { configId, modelId, thoughtLevel },
        agentConfigs,
        providers
      )
      if (binding.kind === 'acp' && binding.agentId) {
        const pickedConfig = agentConfigs.find((config) => config.id === binding.agentId)
        onChange({
          ...binding,
          accountId:
            defaultAccountKeyForAgent(
              snapshot,
              pickedConfig?.templateId ?? pickedConfig?.id ?? binding.agentId
            ) ??
            binding.accountId ??
            null
        })
      } else {
        onChange({ ...binding, accountId: null })
      }
    },
    [agentConfigs, candidateEntries, matchesConfig, onChange, providers, snapshot]
  )

  const selectorSource = useMemo<SelectorSource>(() => {
    const noop = (): void => {}
    return {
      kind: 'draft',
      key: `bot-model-${pickerId}`,
      agentConfigs,
      entries: candidateEntries,
      currentConfigId: effectiveConfigId,
      armedConfigId: null,
      emptyChat: false,
      blocked: false,
      turnBusy: false,
      installingConfigId: null,
      install: noop,
      workspace: { cwd, projectId: '' },
      liveCatalog: availableCatalog,
      pickCurrentModel: (_catalog, modelId) =>
        emitPick(effectiveConfigId, modelId, selection.thoughtLevel ?? null),
      pickOtherModel: (configId, pick) =>
        emitPick(
          configId,
          pick.modelId,
          configId === effectiveConfigId ? (selection.thoughtLevel ?? null) : null
        ),
      cancelThenSwitch: async () => {},
      selectAgent: (tab) => emitPick(tab.configId, null, null),
      modelStatus: null,
      updateAgentIds: null,
      selectionPurpose: purpose
    }
  }, [
    pickerId,
    agentConfigs,
    candidateEntries,
    effectiveConfigId,
    cwd,
    availableCatalog,
    emitPick,
    selection.thoughtLevel,
    purpose
  ])

  const agentName = effectiveConfig
    ? canonicalAgentDisplayName(effectiveConfig.id, effectiveConfig.name)
    : (currentEntry?.agent.name ?? null)

  const unavailableNotice = !bindingCheck.available ? (
    <p
      data-testid="bot-model-binding-unavailable"
      className="rounded-lg border border-warning/25 bg-warning/[0.07] px-3 py-2 text-xs leading-relaxed text-warning"
    >
      当前历史绑定不可用：{bindingCheck.reason}
      。它仅用于展示，不会作为新的有效配置保存；请选择可用智能体。
    </p>
  ) : null

  if (!effectiveConfigId && candidateEntries.length === 0) {
    return (
      <div className="flex flex-col gap-1.5">
        {unavailableNotice}
        <div className="rounded-lg border border-field-border bg-card px-3 py-2 text-xs text-muted-foreground">
          No agents are configured on this host. Add one in Settings, Agents.
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1.5">
      {unavailableNotice}
      <div className="flex items-center">
        <AgentModelSelector
          draft={{
            source: selectorSource,
            agentName
          }}
          disabled={disabled}
          busy={false}
          modelOption={modelOption}
          modelSource={modelSource}
          thoughtLevel={thoughtOption}
          fastMode={null}
          agentTemplateId={effectiveConfig?.templateId ?? currentEntry?.agent.id ?? null}
          agentIcon={effectiveConfig?.icon ?? null}
          genericOptions={[]}
          onSetConfig={(configId, valueId) => {
            if (typeof valueId !== 'string') return
            if (thoughtOption && configId === thoughtOption.id) {
              emitPick(effectiveConfigId, selection.modelId, valueId)
              return
            }
            if (modelOption && configId === modelOption.id) {
              emitPick(effectiveConfigId, valueId, selection.thoughtLevel ?? null)
            }
          }}
          onSetModel={(modelId) =>
            emitPick(effectiveConfigId, modelId, selection.thoughtLevel ?? null)
          }
        />
      </div>
    </div>
  )
}
