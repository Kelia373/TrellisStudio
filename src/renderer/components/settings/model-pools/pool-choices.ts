/**
 * Account + model + thinking choices available to a routing-pool slot.
 *
 * Derived from the host's unified account availability snapshot (Item 234):
 * only accounts with valid credentials / enablement are offered; signed-out
 * OAuth accounts and disabled or keyless API providers disappear immediately
 * and return automatically after sign-in.
 */

import { useMemo } from 'react'
import {
  flattenConfigOptionValues,
  THOUGHT_LEVEL_CATEGORY
} from '@/components/chat/chat-input-bar-config'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import {
  type AccountAvailability,
  accountDisplayName,
  isAccountUsable
} from '@/lib/account-availability'
import { sameAgentId } from '@/lib/agents/agent-aliases'
import { providerForAgentConfigId } from '@/lib/agents/provider-agent-sync'
import { isOpenCodeConfig } from '@/lib/bot-model-binding'
import { ACCOUNT_KEY_PREFIX, accountKindFromKey } from '@/lib/routing-model'
import { useAcpStore } from '@/stores/acp-store'
import { useQuotaStore } from '@/stores/quota-store'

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
  /** Legacy `agent:<configId>` keys this account used to be saved under. */
  legacyKeys?: string[]
  /** Why a saved historical choice cannot be selected for a new valid slot. */
  unavailableReason?: string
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

type AgentConfigLike = {
  id: string
  name: string
  templateId?: string | null
  command?: string | null
}

function configForAccount(
  agentConfigs: readonly AgentConfigLike[],
  account: AccountAvailability
): AgentConfigLike | null {
  const matching = agentConfigs.filter((config) => {
    if (config.id === account.agentId) return true
    if (sameAgentId(config.id, account.agentId)) return true
    if (config.templateId && sameAgentId(config.templateId, account.agentId)) return true
    return providerForAgentConfigId(config.id) === account.provider
  })
  if (account.provider === 'api') {
    const opencode = matching.find((config) => isOpenCodeConfig(config))
    return opencode ?? matching[0] ?? null
  }
  return matching[0] ?? null
}

function accountChoice(
  agentConfigs: readonly AgentConfigLike[],
  agentOptionsCache: ReturnType<typeof useAcpStore.getState>['agentOptionsCache'],
  account: AccountAvailability
): PoolAccountChoice {
  const config = configForAccount(agentConfigs, account)
  const catalog = config
    ? catalogForAgent(agentOptionsCache?.[config.id])
    : { models: [], thinkingLevels: [] }
  const models =
    account.provider === 'api' && account.models.length > 0
      ? dedupeModels(account.models.map((model) => ({ id: model, label: model })))
      : catalog.models
  const label = accountDisplayName(account) || config?.name || account.accountId
  return {
    key: account.accountKey,
    label,
    agentId: config?.id ?? account.agentId,
    models,
    thinkingLevels: account.provider === 'api' ? [] : catalog.thinkingLevels,
    ...('defaultThinking' in catalog && catalog.defaultThinking
      ? { defaultThinking: catalog.defaultThinking }
      : {}),
    legacyKeys: account.legacyAccountKeys
  }
}

function legacyChoices(
  agentConfigs: readonly AgentConfigLike[],
  agentOptionsCache: ReturnType<typeof useAcpStore.getState>['agentOptionsCache'],
  providers: readonly {
    id: string
    name: string
    models: string[]
    enabled?: boolean
    hasApiKey?: boolean
    agentId?: string | null
    effectiveAgentId?: string | null
  }[]
): PoolAccountChoice[] {
  const openCode = agentConfigs.find((config) => isOpenCodeConfig(config)) ?? null
  const choices: PoolAccountChoice[] = []
  for (const config of agentConfigs) {
    const catalog = catalogForAgent(agentOptionsCache?.[config.id])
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
    if (provider.enabled === false || provider.hasApiKey !== true) continue
    const bodyId =
      agentConfigs.find(
        (config) => config.id === (provider.effectiveAgentId ?? provider.agentId ?? 'opencode')
      )?.id ??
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
}

export function usePoolAccountChoices(): PoolAccountChoice[] {
  const agentConfigs = useAcpStore((state) => state.agentConfigs ?? [])
  const agentOptionsCache = useAcpStore((state) => state.agentOptionsCache ?? {})
  const apiProviders = useQuotaStore((state) => state.api.providers)
  const availability = useAccountAvailability()
  const snapshot = availability.snapshot

  return useMemo(() => {
    if (!availability.loaded) {
      // A failed first snapshot read (offline/test host) keeps the legacy
      // catalogue so hosts without the availability route still work.
      if (availability.error && snapshot.accounts.length === 0) {
        return legacyChoices(agentConfigs, agentOptionsCache, apiProviders)
      }
      return []
    }
    if (snapshot.accounts.length === 0 && availability.error) {
      return legacyChoices(agentConfigs, agentOptionsCache, apiProviders)
    }
    const choices: PoolAccountChoice[] = []
    for (const account of snapshot.accounts) {
      if (!isAccountUsable(account)) continue
      choices.push(accountChoice(agentConfigs, agentOptionsCache, account))
    }
    // Usable defaults first within each provider, preserving snapshot order.
    return choices
  }, [
    agentConfigs,
    agentOptionsCache,
    apiProviders,
    availability.loaded,
    availability.error,
    snapshot.accounts
  ])
}

/** Match a saved slot key (new canonical key or legacy `agent:` alias). */
export function resolvePoolAccountChoice(
  choices: readonly PoolAccountChoice[],
  accountId: string | null | undefined
): PoolAccountChoice | null {
  if (!accountId?.trim()) return null
  const key = accountId.trim()
  return (
    choices.find((choice) => choice.key === key || (choice.legacyKeys?.includes(key) ?? false)) ??
    null
  )
}

/**
 * Show a saved slot's historical account in the editor even when its source
 * disappeared, marked unavailable so it cannot be saved as a new valid choice.
 */
export function withCurrentAccountChoice(
  choices: readonly PoolAccountChoice[],
  slot: { accountId: string; agentId: string; modelId: string; thinkingLevel?: string | null }
): PoolAccountChoice[] {
  if (!slot.accountId) return [...choices]
  if (resolvePoolAccountChoice(choices, slot.accountId)) return [...choices]
  const kind = accountKindFromKey(slot.accountId)
  const label = kind === 'provider' ? slot.accountId : slot.accountId || '未配置账户'
  return [
    ...choices,
    {
      key: slot.accountId,
      label,
      agentId: slot.agentId,
      models: slot.modelId ? [{ id: slot.modelId, label: slot.modelId }] : [],
      thinkingLevels: slot.thinkingLevel ? [slot.thinkingLevel] : [],
      unavailableReason: '此账号当前不可用，请改选有效账号'
    }
  ]
}

export { ACCOUNT_KEY_PREFIX }
