/**
 * Account + model + thinking choices available to a routing-pool slot,
 * derived from the configured agent configs and saved API providers.
 */

import { useEffect, useMemo, useState } from 'react'
import {
  flattenConfigOptionValues,
  THOUGHT_LEVEL_CATEGORY
} from '@/components/chat/chat-input-bar-config'
import { apiProviderEffectiveAgentId } from '@/lib/agents/provider-agent-sync'
import { useApiProvidersRevision } from '@/lib/api-provider-events'
import { type ApiProviderView, listApiProviders } from '@/lib/api-providers'
import { isOpenCodeConfig } from '@/lib/bot-model-binding'
import { ACCOUNT_KEY_PREFIX, accountKindFromKey } from '@/lib/routing-model'
import { useAcpStore } from '@/stores/acp-store'

export interface PoolModelChoice {
  id: string
  label: string
}

export interface PoolAccountChoice {
  key: string
  label: string
  agentId: string
  models: PoolModelChoice[]
  thinkingLevels: string[]
  defaultThinking?: string
}

function dedupeModels(items: PoolModelChoice[]): PoolModelChoice[] {
  const seen = new Set<string>()
  const out: PoolModelChoice[] = []
  for (const item of items) {
    const id = item.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: item.label.trim() || id })
  }
  return out
}

function catalogForAgent(
  cache: ReturnType<typeof useAcpStore.getState>['agentOptionsCache'][string] | undefined
): { models: PoolModelChoice[]; thinkingLevels: string[]; defaultThinking?: string } {
  const models: PoolModelChoice[] = []
  const thinkingLevels: string[] = []
  let defaultThinking: string | undefined
  if (!cache) return { models, thinkingLevels }
  for (const model of cache.models?.availableModels ?? []) {
    models.push({ id: model.modelId, label: model.name || model.modelId })
  }
  for (const option of cache.configOptions ?? []) {
    if (option.category === 'model') {
      for (const value of flattenConfigOptionValues(option)) {
        models.push({ id: String(value.value), label: value.name || String(value.value) })
      }
      if (typeof option.currentValue === 'string') {
        models.push({ id: option.currentValue, label: option.currentValue })
      }
    }
    if (option.category === THOUGHT_LEVEL_CATEGORY || option.id === THOUGHT_LEVEL_CATEGORY) {
      for (const value of flattenConfigOptionValues(option)) {
        const id = String(value.value)
        if (!thinkingLevels.includes(id)) thinkingLevels.push(id)
      }
      if (typeof option.currentValue === 'string') {
        defaultThinking = option.currentValue
      }
    }
  }
  return { models: dedupeModels(models), thinkingLevels, defaultThinking }
}

export function usePoolAccountChoices(): PoolAccountChoice[] {
  const agentConfigs = useAcpStore((state) => state.agentConfigs ?? [])
  const agentOptionsCache = useAcpStore((state) => state.agentOptionsCache ?? {})
  const revision = useApiProvidersRevision()
  const [providers, setProviders] = useState<ApiProviderView[]>([])

  useEffect(() => {
    void revision
    let alive = true
    void listApiProviders().then((outcome) => {
      if (alive && outcome.ok) setProviders(outcome.data ?? [])
    })
    return () => {
      alive = false
    }
  }, [revision])

  return useMemo(() => {
    const openCode = agentConfigs.find((config) => isOpenCodeConfig(config)) ?? null
    const choices: PoolAccountChoice[] = []
    for (const config of agentConfigs) {
      const catalog = catalogForAgent(agentOptionsCache[config.id])
      choices.push({
        key: `${ACCOUNT_KEY_PREFIX.agent}${config.id}`,
        label: config.name || config.id,
        agentId: config.id,
        models: catalog.models,
        thinkingLevels: catalog.thinkingLevels,
        ...(catalog.defaultThinking ? { defaultThinking: catalog.defaultThinking } : {})
      })
    }
    for (const provider of providers) {
      if (provider.enabled === false) continue
      const bodyId =
        agentConfigs.find((config) => config.id === apiProviderEffectiveAgentId(provider))?.id ??
        openCode?.id ??
        'opencode'
      choices.push({
        key: `${ACCOUNT_KEY_PREFIX.provider}${provider.id}`,
        label: provider.name?.trim() || provider.id,
        agentId: bodyId,
        models: dedupeModels(
          (provider.models ?? []).map((model) => ({ id: model.trim(), label: model.trim() }))
        ),
        thinkingLevels: []
      })
    }
    return choices
  }, [agentConfigs, agentOptionsCache, providers])
}

/** Ensure a saved slot's account is selectable even if its source disappeared. */
export function withCurrentAccountChoice(
  choices: readonly PoolAccountChoice[],
  slot: { accountId: string; agentId: string; modelId: string; thinkingLevel?: string | null }
): PoolAccountChoice[] {
  if (!slot.accountId) return [...choices]
  if (choices.some((choice) => choice.key === slot.accountId)) return [...choices]
  const kind = accountKindFromKey(slot.accountId)
  const label = kind === 'provider' ? slot.accountId : slot.accountId || '未配置账户'
  return [
    ...choices,
    {
      key: slot.accountId,
      label,
      agentId: slot.agentId,
      models: slot.modelId ? [{ id: slot.modelId, label: slot.modelId }] : [],
      thinkingLevels: slot.thinkingLevel ? [slot.thinkingLevel] : []
    }
  ]
}
