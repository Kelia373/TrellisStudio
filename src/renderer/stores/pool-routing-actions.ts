/**
 * Circuit-breaker + hot-switch orchestration for Bot sessions (Item 222).
 *
 * The shared host service classifies failures and writes the global cooldown
 * table; this module translates its plan into renderer actions:
 * - transient network/5xx: retry the same channel once after backoff;
 * - quota/429: cool the account, then auto-switch (or ask first when the slot
 *   has `requireConfirm`);
 * - exhausted: publish the structured `POOL_EXHAUSTED` escape notice;
 * - cross-body switches reuse `switchAgent` with a structured breakpoint
 *   anchor; same-body switches pick the model/thought in place.
 */

import { toast } from 'sonner'
import type { ContentBlock, SessionConfigOption } from '@/lib/acp-api'
import { gitApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import {
  AUTO_POOL_ID,
  type FailureClass,
  type FailurePlan,
  type RecordFailureResult,
  recordRoutingFailure,
  type SessionActiveBinding
} from '@/lib/model-pools-api'
import {
  annotatePoolSlots,
  buildBreakpointAnchor,
  classifyFailure,
  effectivePoolId,
  isAutoPoolId,
  planAfterFailure,
  routeDisplayName,
  slotToPendingBinding,
  summarizeCompletedSteps
} from '@/lib/routing-model'
import { useAcpStore } from '@/stores/acp-store'
import { configIdForAgentId } from '@/stores/acp-store/helpers'
import { poolById, useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { sessionBindingNow, useSessionBindingsStore } from '@/stores/session-bindings-store'

const SOURCE = 'pool-routing-actions'

/** Sessions with a transient retry already queued (one retry per failure). */
const transientRetryQueued = new Set<string>()

/** Reset transient retry bookkeeping between unit tests. */
export function _resetPoolRetryStateForTests(): void {
  transientRetryQueued.clear()
}

function messageText(message: { role: string; blocks?: readonly ContentBlock[] }): string {
  return (message.blocks ?? [])
    .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
    .trim()
}

function lastUserPromptText(sessionId: string): string | null {
  const messages = useAcpStore.getState().messages[sessionId] ?? []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'user' || message.handoffBoundary) continue
    const text = messageText(message)
    if (text) return text
  }
  return null
}

function currentSessionConfigId(sessionId: string): string | null {
  const state = useAcpStore.getState()
  const session = state.sessions[sessionId]
  if (session?.agentId) {
    const mapped = configIdForAgentId(state, session.agentId)
    if (mapped) return mapped
  }
  if (session?.launchConfigId) return session.launchConfigId
  return state.sessionIndex.find((entry) => entry.id === sessionId)?.agentConfigId ?? null
}

function currentModelIdFromSession(sessionId: string): string | null {
  const session = useAcpStore.getState().sessions[sessionId]
  if (!session) return null
  if (session.models?.currentModelId) return session.models.currentModelId
  const modelOption = session.configOptions.find((option) => option.category === 'model')
  if (modelOption && typeof modelOption.currentValue === 'string') return modelOption.currentValue
  return null
}

function thoughtOptionOf(
  options: readonly SessionConfigOption[] | undefined
): SessionConfigOption | null {
  return (
    options?.find(
      (option) => option.category === 'thought_level' || option.id === 'thought_level'
    ) ?? null
  )
}

function currentThinkingFromSession(sessionId: string): string | null {
  const option = thoughtOptionOf(useAcpStore.getState().sessions[sessionId]?.configOptions)
  return option && typeof option.currentValue === 'string' ? option.currentValue : null
}

/**
 * Capture the live session's actual channel and persist it as its own active
 * binding. Called after a manual model/thought pick so the snapshot always
 * follows what really runs, never the Bot's editable defaults.
 */
export async function syncSessionBindingFromLive(sessionId: string): Promise<void> {
  const configId = currentSessionConfigId(sessionId)
  if (!configId) return
  const base = sessionBindingNow(sessionId)
  const next: SessionActiveBinding = {
    ...(base?.accountId ? { accountId: base.accountId } : {}),
    agentId: configId,
    ...(currentModelIdFromSession(sessionId)
      ? { modelId: currentModelIdFromSession(sessionId) as string }
      : base?.modelId
        ? { modelId: base.modelId }
        : {}),
    ...(currentThinkingFromSession(sessionId)
      ? { thinkingLevel: currentThinkingFromSession(sessionId) as string }
      : base?.thinkingLevel
        ? { thinkingLevel: base.thinkingLevel }
        : {}),
    ...(base?.poolId ? { poolId: base.poolId } : {})
  }
  await useSessionBindingsStore.getState().setBinding(sessionId, next)
}

async function applyModelAndThought(
  sessionId: string,
  target: { modelId?: string | null; thinkingLevel?: string | null }
): Promise<void> {
  const store = useAcpStore.getState()
  const live = store.sessions[sessionId]
  if (!live) return
  if (target.modelId) {
    try {
      await store.pickModel(sessionId, target.modelId)
    } catch (error) {
      // A provider-prefixed model can be rejected by a body that expects the
      // bare id; try the bare id once before surfacing the error.
      const slash = target.modelId.indexOf('/')
      if (slash > 0) {
        await store.pickModel(sessionId, target.modelId.slice(slash + 1))
      } else {
        throw error
      }
    }
  }
  if (target.thinkingLevel) {
    const option = thoughtOptionOf(useAcpStore.getState().sessions[sessionId]?.configOptions)
    if (option && String(option.currentValue) !== target.thinkingLevel) {
      await useAcpStore.getState().setConfigOption(sessionId, option.id, target.thinkingLevel)
    }
  }
}

async function diffStatText(cwd: string): Promise<string | null> {
  if (!cwd) return null
  try {
    const stat = await gitApi.getDiffStat(cwd)
    if (!stat || (stat.added === 0 && stat.removed === 0 && (stat.files?.length ?? 0) === 0)) {
      return null
    }
    const lines = [`${stat.added} insertions(+), ${stat.removed} deletions(-)`]
    for (const file of stat.files ?? []) {
      lines.push(`${file.path} | +${file.added} -${file.removed}`)
    }
    return lines.join('\n')
  } catch {
    return null
  }
}

async function buildAnchorFor(sessionId: string): Promise<string> {
  const state = useAcpStore.getState()
  const session = state.sessions[sessionId]
  const messages = (state.messages[sessionId] ?? []).map((message) => ({
    role: message.role,
    text: messageText(message)
  }))
  const diffStat = await diffStatText(session?.cwd ?? '')
  const pendingErrors = session?.lastError ? [session.lastError] : []
  return buildBreakpointAnchor({
    worktreePath: session?.worktreePath || session?.cwd || null,
    branch: session?.worktreeBranch ?? null,
    diffStat,
    completedSteps: summarizeCompletedSteps(messages),
    pendingErrors
  })
}

export interface HotSwitchTarget {
  accountId?: string | null
  agentId?: string | null
  modelId?: string | null
  thinkingLevel?: string | null
  poolId?: string | null
}

export interface HotSwitchOptions {
  pendingText?: string
  /** Mark the composer pill amber (automatic failover switch). */
  autoSwitched?: boolean
  /** Skip the light toast hint. */
  silent?: boolean
}

export interface HotSwitchResult {
  ok: boolean
  sessionId: string
  switchedBody: boolean
  error?: string
}

/**
 * Hot-switch one session to a target channel:
 * - same body: switch model/thought level in place;
 * - cross body: build the structured breakpoint anchor and reuse `switchAgent`.
 */
export async function hotSwitchSession(
  sessionId: string,
  target: HotSwitchTarget,
  options: HotSwitchOptions = {}
): Promise<HotSwitchResult> {
  const base = sessionBindingNow(sessionId)
  const currentConfigId = currentSessionConfigId(sessionId)
  const targetAgent = target.agentId?.trim() || currentConfigId || base?.agentId || ''
  if (!targetAgent) {
    return { ok: false, sessionId, switchedBody: false, error: 'No agent to switch to' }
  }
  const poolId = target.poolId === undefined ? base?.poolId : target.poolId
  const binding: SessionActiveBinding = {
    ...(target.accountId ? { accountId: target.accountId } : {}),
    agentId: targetAgent,
    ...(target.modelId ? { modelId: target.modelId } : {}),
    ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
    ...(poolId && !isAutoPoolId(poolId) ? { poolId } : {})
  }

  try {
    if (currentConfigId && targetAgent !== currentConfigId) {
      const anchor = await buildAnchorFor(sessionId)
      const pendingText = [options.pendingText, anchor].filter(Boolean).join('\n\n')
      const newSessionId = await useAcpStore.getState().switchAgent(sessionId, targetAgent, {
        pendingText: pendingText || undefined
      })
      if (!newSessionId) {
        return {
          ok: false,
          sessionId,
          switchedBody: false,
          error: 'The agent switch did not create a new session'
        }
      }
      await applyModelAndThought(newSessionId, {
        modelId: target.modelId ?? binding.modelId,
        thinkingLevel: target.thinkingLevel ?? null
      }).catch((error) => {
        void logFrontendError({
          level: 'warn',
          source: SOURCE,
          message: `Post-switch model pick on ${newSessionId} failed: ${String(error)}`
        })
      })
      await useSessionBindingsStore.getState().setBinding(newSessionId, binding)
      if (options.autoSwitched) useSessionBindingsStore.getState().markAutoSwitched(newSessionId)
      if (!options.silent) {
        toast.info('已跨智能体切换路由并继续会话')
      }
      return { ok: true, sessionId: newSessionId, switchedBody: true }
    }

    await applyModelAndThought(sessionId, {
      modelId: target.modelId ?? binding.modelId,
      thinkingLevel: target.thinkingLevel ?? null
    })
    await useSessionBindingsStore.getState().setBinding(sessionId, binding)
    if (options.autoSwitched) useSessionBindingsStore.getState().markAutoSwitched(sessionId)
    if (!options.silent) {
      toast.info('当前会话已热切到新的模型通道')
    }
    return { ok: true, sessionId, switchedBody: false }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Hot switch for ${sessionId} failed: ${message}`
    })
    return { ok: false, sessionId, switchedBody: false, error: message }
  }
}

export interface TurnFailureInput {
  message: string
  code?: string | null
  retried?: boolean
}

function fallbackPlan(
  poolId: string,
  binding: SessionActiveBinding,
  input: TurnFailureInput
): { class: FailureClass; plan: FailurePlan } {
  const pools = useModelPoolsStore.getState().pools
  const cooldowns = useModelPoolsStore.getState().cooldowns
  const pool = isAutoPoolId(poolId) ? null : poolById(pools, poolId)
  const failureClass = classifyFailure(input.message, input.code)
  const availability = useQuotaStore.getState().availability
  return {
    class: failureClass,
    plan: planAfterFailure({
      poolId,
      pool,
      currentAccountKey: binding.accountId ?? null,
      failureClass,
      cooldowns,
      nowMs: Date.now(),
      retried: input.retried ?? false,
      availability: availability.loaded ? availability.snapshot : null
    })
  }
}

/**
 * Handle one failed turn on a routed session. Returns the host plan for tests
 * and callers that want to surface it.
 */
export async function handlePoolTurnFailure(
  sessionId: string,
  input: TurnFailureInput
): Promise<RecordFailureResult | null> {
  const binding = sessionBindingNow(sessionId)
  if (!binding) return null
  const poolId = effectivePoolId(binding.poolId)
  const pools = useModelPoolsStore.getState().pools
  const fromLabel = routeDisplayName(poolId, pools)
  const retried =
    input.retried ??
    (transientRetryQueued.has(sessionId) && input.code !== 'provider_quota_exceeded')

  const outcome = await recordRoutingFailure({
    poolId,
    currentAccountKey: binding.accountId ?? null,
    message: input.message,
    code: input.code ?? null,
    retried
  })
  const result: RecordFailureResult =
    outcome.ok && outcome.data ? outcome.data : fallbackPlan(poolId, binding, { ...input, retried })

  const { plan } = result
  if (plan.action === 'retrySame') {
    if (transientRetryQueued.has(sessionId)) {
      return result
    }
    transientRetryQueued.add(sessionId)
    const prompt = lastUserPromptText(sessionId)
    if (prompt) {
      setTimeout(() => {
        transientRetryQueued.delete(sessionId)
        void useAcpStore
          .getState()
          .sendPrompt(sessionId, prompt)
          .catch((error) => {
            void logFrontendError({
              level: 'warn',
              source: SOURCE,
              message: `Transient retry for ${sessionId} failed: ${String(error)}`
            })
          })
      }, plan.backoffMs)
    } else {
      transientRetryQueued.delete(sessionId)
    }
    return result
  }

  if (plan.action === 'switch') {
    const switched = await hotSwitchSession(sessionId, slotToPendingBinding(plan.slot, poolId), {
      autoSwitched: true
    })
    if (!switched.ok) {
      useSessionBindingsStore.getState().setExhausted({
        sessionId,
        poolId,
        message: switched.error ?? '自动切流失效'
      })
    }
    return result
  }

  if (plan.action === 'confirmSwitch') {
    useSessionBindingsStore.getState().setPendingConfirm({
      sessionId,
      fromLabel,
      slot: plan.slot,
      reason: plan.reason ?? null
    })
    return result
  }

  if (plan.action === 'exhausted') {
    useSessionBindingsStore.getState().setExhausted({
      sessionId,
      poolId,
      message: isAutoPoolId(poolId)
        ? '当前模型通道已触发限制，请手动切换到其他可用模型'
        : '路由池内全部槽位均不可用（POOL_EXHAUSTED）'
    })
  }
  return result
}

/** Confirm a gated switch from the inline composer bar. */
export async function confirmPendingPoolSwitch(sessionId: string): Promise<boolean> {
  const confirm = useSessionBindingsStore.getState().pendingConfirms[sessionId]
  if (!confirm) return false
  useSessionBindingsStore.getState().clearPendingConfirm(sessionId)
  const binding = sessionBindingNow(sessionId)
  const poolId = effectivePoolId(binding?.poolId)
  const result = await hotSwitchSession(sessionId, slotToPendingBinding(confirm.slot, poolId), {
    autoSwitched: true
  })
  return result.ok
}

export function cancelPendingPoolSwitch(sessionId: string): void {
  useSessionBindingsStore.getState().clearPendingConfirm(sessionId)
}

/**
 * Escape action `解除冷却重试`: immediately resume every paused/cooling
 * account in the session's pool, then try the first usable slot.
 */
export async function clearPoolCooldownsAndRetry(sessionId: string): Promise<boolean> {
  const binding = sessionBindingNow(sessionId)
  const poolId = effectivePoolId(binding?.poolId)
  const pools = useModelPoolsStore.getState().pools
  const cooldowns = useModelPoolsStore.getState().cooldowns
  const pool = poolById(pools, poolId)
  const keys = new Set<string>()
  for (const slot of pool.entries) {
    if (slot.accountId) keys.add(slot.accountId)
  }
  if (binding?.accountId) keys.add(binding.accountId)
  for (const key of keys) {
    const row = cooldowns[key]
    if (!row || row.status === 'active') continue
    await useModelPoolsStore.getState().resumeAccount(key)
  }
  useSessionBindingsStore.getState().clearExhausted(sessionId)
  const availability = useQuotaStore.getState().availability
  const health = annotatePoolSlots(
    pool,
    useModelPoolsStore.getState().cooldowns,
    Date.now(),
    availability.loaded ? availability.snapshot : null
  )
  const next = health.find((entry) => entry.available)?.slot
  if (!next) return false
  const result = await hotSwitchSession(sessionId, slotToPendingBinding(next, poolId), {
    silent: true
  })
  return result.ok
}

/** Escape action `临时选用池外模型`: switch this session to a pick outside the pool. */
export async function leavePoolTemporarily(
  sessionId: string,
  target: HotSwitchTarget
): Promise<HotSwitchResult> {
  useSessionBindingsStore.getState().clearExhausted(sessionId)
  return hotSwitchSession(sessionId, { ...target, poolId: AUTO_POOL_ID })
}

/** Pause/resume an account from the composer's pool slot list. */
export async function togglePoolAccountPaused(accountKey: string, paused: boolean): Promise<void> {
  if (paused) await useModelPoolsStore.getState().pauseAccount(accountKey, 'Manually paused')
  else await useModelPoolsStore.getState().resumeAccount(accountKey)
}

/** Dismiss the pool-exhausted notice without changing the route. */
export function dismissPoolExhausted(sessionId: string): void {
  useSessionBindingsStore.getState().clearExhausted(sessionId)
}
