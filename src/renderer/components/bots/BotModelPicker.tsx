/**
 * Reusable agent/model selector for Bots (CreateBotDialog & BotSettingsModal).
 *
 * Directly reuses the chat's `AgentModelSelector` expansion panel in `draft`
 * mode and translates selections through `bot-model-binding.ts` into the
 * persisted `EngineBinding`, hiding low-level ACP vs OpenCode API plumbing.
 */

import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { AgentModelSelector } from '@/components/chat/agent-model-selector/AgentModelSelector'
import {
  armableConfigId,
  catalogFromSessionState,
  type ModelCatalog
} from '@/components/chat/agent-model-selector/selector-model'
import type { SelectorSource } from '@/components/chat/agent-model-selector/selector-source'
import {
  filterActivatedAgentEntries,
  useActivatedAgents
} from '@/components/chat/agent-model-selector/use-activated-agents'
import {
  flattenConfigOptionValues,
  THOUGHT_LEVEL_CATEGORY
} from '@/components/chat/chat-input-bar-config'
import { useResolvedSupportedAcpAgents } from '@/hooks/use-resolved-supported-acp-agents'
import type { SessionConfigOption } from '@/lib/acp-api'
import { canonicalAgentDisplayName } from '@/lib/agents/acp-registry'
import { useApiProvidersRevision } from '@/lib/api-provider-events'
import { type ApiProviderView, listApiProviders } from '@/lib/api-providers'
import { engineBindingToSelection, selectionToEngineBinding } from '@/lib/bot-model-binding'
import type { EngineBinding } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'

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
  const providersRevision = useApiProvidersRevision()
  const [providers, setProviders] = useState<ApiProviderView[]>([])

  useEffect(() => {
    // Re-read providers when an API account changes its models.
    void providersRevision
    let alive = true
    void listApiProviders().then((outcome) => {
      if (alive && outcome.ok) setProviders(outcome.data ?? [])
    })
    return () => {
      alive = false
    }
  }, [providersRevision])

  const selection = useMemo(
    () => engineBindingToSelection(value, agentConfigs),
    [value, agentConfigs]
  )

  // Same activated-account filter as the chat model selector. For a brand-new
  // bot there is no existing binding to preserve, so treat account resolution
  // as strict immediately and never fail open to an inactive CLI (Gemini CLI).
  const candidateEntries = useMemo(() => {
    const effectiveActivation = keepInactiveSelection ? activation : { ...activation, loaded: true }
    return filterActivatedAgentEntries(
      supportedAgents,
      effectiveActivation,
      keepInactiveSelection ? selection.configId : null
    )
  }, [activation, keepInactiveSelection, selection.configId, supportedAgents])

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

  // A new bot must persist an activated binding, not the inactive fallback the
  // dialog seeded from the raw agent catalogue (for example Gemini CLI).
  useEffect(() => {
    if (keepInactiveSelection || !effectiveConfigId) return
    if (selection.configId === effectiveConfigId) return
    onChange(
      selectionToEngineBinding(
        {
          configId: effectiveConfigId,
          modelId: selection.modelId,
          thoughtLevel: selection.thoughtLevel
        },
        agentConfigs,
        providers
      )
    )
  }, [
    agentConfigs,
    effectiveConfigId,
    keepInactiveSelection,
    onChange,
    providers,
    selection.configId,
    selection.modelId,
    selection.thoughtLevel
  ])

  const cachedEntry = effectiveConfigId ? agentOptionsCache?.[effectiveConfigId] : undefined
  const cachedCatalog = useMemo(
    () =>
      cachedEntry
        ? catalogFromSessionState(cachedEntry.models ?? null, cachedEntry.configOptions ?? null)
        : null,
    [cachedEntry]
  )

  const { option: modelOption, source: modelSource } = useMemo(
    () => buildModelOption(cachedCatalog, selection.modelId),
    [cachedCatalog, selection.modelId]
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
      onChange(
        selectionToEngineBinding({ configId, modelId, thoughtLevel }, agentConfigs, providers)
      )
    },
    [agentConfigs, onChange, providers]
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
      liveCatalog: cachedCatalog,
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
      updateAgentIds: null
    }
  }, [
    pickerId,
    agentConfigs,
    candidateEntries,
    effectiveConfigId,
    cwd,
    cachedCatalog,
    emitPick,
    selection.thoughtLevel
  ])

  const agentName = effectiveConfig
    ? canonicalAgentDisplayName(effectiveConfig.id, effectiveConfig.name)
    : (currentEntry?.agent.name ?? null)

  if (!effectiveConfigId && candidateEntries.length === 0) {
    return (
      <div className="rounded-lg border border-field-border bg-card px-3 py-2 text-xs text-muted-foreground">
        No agents are configured on this host. Add one in Settings, Agents.
      </div>
    )
  }

  return (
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
  )
}
