/**
 * Per-session active binding persistence (Item 221/222).
 *
 * Each chat owns its own `{ accountId, agentId, modelId, thinkingLevel,
 * poolId }` snapshot. It is cached locally for synchronous first paint and
 * persisted on the host (`session_active_bindings.json`) so a Bot settings
 * edit can never rewrite or invalidate an existing chat's route.
 */

import { type AccountAvailabilitySnapshot, bindingAccountKey } from '@/lib/account-availability'
import { type AgentConfigChoice, agentForBot, type BotAgentBinding } from '@/lib/bot-agent'
import { logFrontendError } from '@/lib/log-api'
import {
  getSessionActiveBinding,
  type ModelPool,
  type ProviderCooldown,
  type SessionActiveBinding,
  setSessionActiveBinding
} from '@/lib/model-pools-api'
import {
  effectivePoolId,
  isAutoPoolId,
  resolveEffectiveSlot,
  slotToPendingBinding
} from '@/lib/routing-model'

const CACHE_KEY = 'trellis.session-active-bindings.v1'
const SOURCE = 'session-active-binding'

export function readBindingCache(): Record<string, SessionActiveBinding> {
  try {
    const raw = globalThis.localStorage?.getItem(CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, SessionActiveBinding> = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const binding = value as Partial<SessionActiveBinding>
      if (typeof binding.agentId !== 'string' || !binding.agentId.trim()) continue
      out[id] = {
        ...(binding.accountId ? { accountId: binding.accountId } : {}),
        agentId: binding.agentId,
        ...(binding.modelId ? { modelId: binding.modelId } : {}),
        ...(binding.thinkingLevel ? { thinkingLevel: binding.thinkingLevel } : {}),
        ...(binding.poolId ? { poolId: binding.poolId } : {})
      }
    }
    return out
  } catch {
    return {}
  }
}

export function writeBindingCache(bindings: Record<string, SessionActiveBinding>): void {
  try {
    globalThis.localStorage?.setItem(CACHE_KEY, JSON.stringify(bindings))
  } catch {
    // Storage may be unavailable (private mode); the host copy still persists.
  }
}

export function cachedSessionBinding(sessionId: string): SessionActiveBinding | undefined {
  return readBindingCache()[sessionId]
}

export function patchBindingCache(sessionId: string, binding: SessionActiveBinding | null): void {
  const cache = readBindingCache()
  if (binding) cache[sessionId] = binding
  else delete cache[sessionId]
  writeBindingCache(cache)
}

/** Read the session's binding from the host, falling back to the local cache. */
export async function loadSessionActiveBinding(
  sessionId: string
): Promise<SessionActiveBinding | null> {
  const cached = cachedSessionBinding(sessionId) ?? null
  const outcome = await getSessionActiveBinding(sessionId)
  if (!outcome.ok) return cached
  if (outcome.data) {
    patchBindingCache(sessionId, outcome.data)
    return outcome.data
  }
  return cached
}

/** Persist a session's own binding on the host and in the local cache. */
export async function persistSessionActiveBinding(
  sessionId: string,
  binding: SessionActiveBinding
): Promise<void> {
  if (!sessionId.trim()) return
  patchBindingCache(sessionId, binding)
  const outcome = await setSessionActiveBinding(sessionId, binding)
  if (!outcome.ok) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Could not persist the active binding for ${sessionId}: ${outcome.code ?? 'error'} ${outcome.message ?? ''}`
    })
  }
}

/** Drop a deleted session's binding from both stores. */
export function forgetSessionActiveBinding(sessionId: string): void {
  patchBindingCache(sessionId, null)
}

/**
 * Derive a brand-new session's binding snapshot from a Bot's default routing.
 * Only called when the session is created; later Bot edits never touch it.
 *
 * - Custom pool: first enabled, routable slot by priority; if the whole pool
 *   is blocked, the session still starts with the pool id and no fixed slot
 *   so the composer can offer the `POOL_EXHAUSTED` escape actions.
 * - `auto`: the Bot's optional default agent/model/thought level.
 */
export function resolveInitialSessionBinding(args: {
  engineBinding: BotAgentBinding & {
    providerId?: string | null
    model?: string | null
    thoughtLevel?: string | null
    poolId?: string | null
    accountId?: string | null
  }
  agentConfigs: readonly AgentConfigChoice[]
  pools: readonly ModelPool[]
  cooldowns: Readonly<Record<string, ProviderCooldown>>
  nowMs: number
  lastSelectedAgentId: string | null
  accountAvailability?: AccountAvailabilitySnapshot | null
}): SessionActiveBinding {
  const {
    engineBinding,
    agentConfigs,
    pools,
    cooldowns,
    nowMs,
    lastSelectedAgentId,
    accountAvailability
  } = args
  const poolId = effectivePoolId(engineBinding.poolId)
  if (!isAutoPoolId(poolId)) {
    const pool = pools.find((item) => item.id === poolId)
    if (pool) {
      const slot = resolveEffectiveSlot(pool, cooldowns, nowMs, accountAvailability)
      if (slot) return slotToPendingBinding(slot, poolId)
      // Pool exhausted: keep the pool identity; the composer resolves/escapes.
      const fallbackAgent = agentForBot(engineBinding, agentConfigs, lastSelectedAgentId)
      return {
        agentId: fallbackAgent ?? '',
        ...(engineBinding.model ? { modelId: engineBinding.model } : {}),
        ...(engineBinding.thoughtLevel ? { thinkingLevel: engineBinding.thoughtLevel } : {}),
        poolId
      }
    }
  }
  const agentId = agentForBot(engineBinding, agentConfigs, lastSelectedAgentId)
  const resolvedAccount = bindingAccountKey(engineBinding as never, accountAvailability)
  const accountId =
    resolvedAccount ??
    (engineBinding.kind === 'opencode-api' && engineBinding.providerId
      ? `provider:${engineBinding.providerId}`
      : engineBinding.accountId?.trim()
        ? engineBinding.accountId
        : agentId
          ? `agent:${engineBinding.agentId ?? agentId}`
          : null)
  return {
    ...(accountId ? { accountId } : {}),
    agentId: agentId ?? engineBinding.agentId ?? '',
    ...(engineBinding.model ? { modelId: engineBinding.model } : {}),
    ...(engineBinding.thoughtLevel ? { thinkingLevel: engineBinding.thoughtLevel } : {})
  }
}
