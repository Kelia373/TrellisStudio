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
  flattenConfigOptionValues,
  THOUGHT_LEVEL_CATEGORY
} from '@/components/chat/chat-input-bar-config'
import { useResolvedSupportedAcpAgents } from '@/hooks/use-resolved-supported-acp-agents'
import type { SessionConfigOption } from '@/lib/acp-api'
import { canonicalAgentDisplayName } from '@/lib/agents/acp-registry'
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
  onChange
}: BotModelPickerProps): React.JSX.Element {
  const pickerId = useId()
  const agentConfigs = useAcpStore((state) => state.agentConfigs)
  const agentOptionsCache = useAcpStore((state) => state.agentOptionsCache)
  const supportedAgents = useResolvedSupportedAcpAgents(agentConfigs)
  const [providers, setProviders] = useState<ApiProviderView[]>([])

  useEffect(() => {
    let alive = true
    void listApiProviders().then((outcome) => {
      if (alive && outcome.ok) setProviders(outcome.data ?? [])
    })
    return () => {
      alive = false
    }
  }, [])

  const selection = useMemo(
    () => engineBindingToSelection(value, agentConfigs),
    [value, agentConfigs]
  )

  const currentConfig = useMemo(
    () => agentConfigs.find((config) => config.id === selection.configId) ?? null,
    [agentConfigs, selection.configId]
  )

  const currentEntry = useMemo(() => {
    if (currentConfig) {
      return (
        supportedAgents.find(
          (entry) =>
            armableConfigId(entry, agentConfigs) === currentConfig.id ||
            entry.configId === currentConfig.id ||
            (currentConfig.templateId && entry.agent.id === currentConfig.templateId)
        ) ?? null
      )
    }
    return supportedAgents[0] ?? null
  }, [agentConfigs, currentConfig, supportedAgents])

  const effectiveConfigId =
    currentConfig?.id ??
    (currentEntry ? (armableConfigId(currentEntry, agentConfigs) ?? currentEntry.configId) : null)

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
      entries: supportedAgents,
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
    supportedAgents,
    effectiveConfigId,
    cwd,
    cachedCatalog,
    emitPick,
    selection.thoughtLevel
  ])

  const agentName = currentConfig
    ? canonicalAgentDisplayName(currentConfig.id, currentConfig.name)
    : (currentEntry?.agent.name ?? null)

  if (!effectiveConfigId && supportedAgents.length === 0) {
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
        agentTemplateId={currentConfig?.templateId ?? currentEntry?.agent.id ?? null}
        agentIcon={currentConfig?.icon ?? null}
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
