/**
 * Circuit-breaker + hot-switch orchestration for Bot sessions (Item #239).
 *
 * The shared Rust host service (`routing::failure`) owns failure
 * classification, the per-logical-turn `transient_retries` budget, cooldowns
 * and the switch decision. This module only translates the host plan into
 * renderer actions and enforces the transactional hot-switch order:
 *
 *   resolve target account availability → prepare process/session with Bot
 *   identity → apply + verify model/thinking → commit binding → handoff.
 *
 * Any failure rolls back cleanly: the old binding is untouched and no success
 * toast is shown.
 */

import { toast } from 'sonner'
import { slotAccountUnavailableReason } from '@/lib/account-availability'
import type { ContentBlock, SessionConfigOption } from '@/lib/acp-api'
import { gitApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import {
  AUTO_POOL_ID,
  type FailurePlan,
  type RecordFailureResult,
  recordRoutingFailure,
  type SessionActiveBinding
} from '@/lib/model-pools-api'
import {
  annotatePoolSlots,
  buildBreakpointAnchor,
  effectivePoolId,
  isAutoPoolId,
  routeDisplayName,
  slotToPendingBinding,
  summarizeCompletedSteps
} from '@/lib/routing-model'
import { useAcpStore } from '@/stores/acp-store'
import { configIdForAgentId } from '@/stores/acp-store/helpers'
import { poolById, useModelPoolsStore } from '@/stores/model-pools-store'
import {
  cancelTransientRetry,
  hasPendingTransientRetry,
  isRetryCancelled,
  resetPoolRetryState,
  routingTurnIdFor,
  scheduleTransientRetry
} from '@/stores/pool-retry-state'
import { useQuotaStore } from '@/stores/quota-store'
import { sessionBindingNow, useSessionBindingsStore } from '@/stores/session-bindings-store'

const SOURCE = 'pool-routing-actions'

/** Reset transient retry bookkeeping between unit tests. */
export function _resetPoolRetryStateForTests(): void {
  resetPoolRetryState()
}

/** Cancel any pending automatic retry for a session (cancel/delete). */
export function cancelPoolRetry(sessionId: string): void {
  cancelTransientRetry(sessionId)
}

function messageText(message: { role: string; blocks?: readonly ContentBlock[] }): string {
  return (message.blocks ?? [])
    .map((block) => ('text' in block && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
    .trim()
}

/** Original blocks of the last real user turn (attachments and text blocks). */
function lastUserBlocks(sessionId: string): ContentBlock[] | null {
  const messages = useAcpStore.getState().messages[sessionId] ?? []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'user' || message.handoffBoundary) continue
    const blocks = message.blocks ?? []
    if (blocks.length > 0) return blocks.map((block) => ({ ...block }))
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
  const saved = await useSessionBindingsStore.getState().setBinding(sessionId, next)
  if (!saved) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Could not persist the synced binding for session ${sessionId}`
    })
  }
}

async function applyModelAndThought(
  sessionId: string,
  target: { modelId?: string | null; thinkingLevel?: string | null },
  options: { verify?: boolean } = {}
): Promise<void> {
  const store = useAcpStore.getState()
  const live = store.sessions[sessionId]
  if (!live) throw new Error(`unknown session ${sessionId}`)
  const wantedModel = target.modelId?.trim() || null
  if (wantedModel) {
    const configOption = live.configOptions.find((option) => option.category === 'model')
    const advertised = new Set<string>()
    for (const model of live.models?.availableModels ?? []) advertised.add(model.modelId)
    if (configOption && typeof configOption.currentValue === 'string') {
      advertised.add(configOption.currentValue)
    }
    for (const entry of configOption?.options ?? []) {
      if (typeof entry.value === 'string') advertised.add(entry.value)
    }
    const slash = wantedModel.indexOf('/')
    const bare = slash > 0 ? wantedModel.slice(slash + 1) : null
    const resolved =
      advertised.size === 0
        ? wantedModel
        : advertised.has(wantedModel)
          ? wantedModel
          : bare && advertised.has(bare)
            ? bare
            : wantedModel
    try {
      await store.pickModel(sessionId, resolved)
    } catch (error) {
      if (bare) {
        await store.pickModel(sessionId, bare)
      } else {
        throw error
      }
    }
    if (options.verify !== false) {
      const after = useAcpStore.getState().sessions[sessionId]
      const actual = after ? currentModelIdFromSession(sessionId) : null
      if (
        after &&
        actual &&
        actual !== resolved &&
        actual !== wantedModel &&
        (advertised.size === 0 || advertised.has(resolved))
      ) {
        throw new Error(`model ${resolved} was not applied (session still reports ${actual})`)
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

/** Why a target account cannot be used right now, or null when available. */
function targetAccountUnavailableReason(accountKey: string | null | undefined): string | null {
  const key = accountKey?.trim()
  if (!key) return null
  const availability = useQuotaStore.getState().availability
  if (availability.loaded) {
    const reason = slotAccountUnavailableReason(availability.snapshot, key)
    if (reason) return reason
  }
  const row = useModelPoolsStore.getState().cooldowns[key]
  if (row?.status === 'paused') return row.reason ?? 'account is paused'
  if (row?.status === 'cooldown' && (row.untilTs ?? 0) > Date.now()) {
    return row.reason ?? 'account is cooling down'
  }
  return null
}

/**
 * Hot-switch one session to a target channel.
 *
 * - same agent + same account: apply model/thinking in place (strict, verified);
 * - cross agent OR cross account: `switchAgent` prepares the target process /
 *   session (carrying the Bot identity and target account key), applies and
 *   verifies model/thinking BEFORE remap/handoff, and only then do we commit
 *   the session binding.
 *
 * Any failure leaves the original session and its binding untouched and never
 * reports success.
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
  const targetAccount = target.accountId?.trim() || null
  const unavailable = targetAccountUnavailableReason(targetAccount)
  if (unavailable) {
    return { ok: false, sessionId, switchedBody: false, error: unavailable }
  }
  const poolId = target.poolId === undefined ? base?.poolId : target.poolId
  const binding: SessionActiveBinding = {
    ...(targetAccount ? { accountId: targetAccount } : {}),
    agentId: targetAgent,
    ...(target.modelId ? { modelId: target.modelId } : {}),
    ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
    ...(poolId && !isAutoPoolId(poolId) ? { poolId } : {})
  }
  const targetModel = target.modelId ?? binding.modelId ?? null
  const targetThinking = target.thinkingLevel ?? null
  const currentAgent = currentConfigId ?? base?.agentId ?? null
  const crossAgent = Boolean(currentAgent && targetAgent !== currentAgent)
  const crossAccount = Boolean(targetAccount && targetAccount !== (base?.accountId?.trim() || null))
  const needsNewSession = crossAgent || crossAccount || !base

  try {
    if (needsNewSession) {
      const anchor = await buildAnchorFor(sessionId)
      const pendingText = [options.pendingText, anchor].filter(Boolean).join('\n\n')
      const newSessionId = await useAcpStore.getState().switchAgent(sessionId, targetAgent, {
        pendingText: pendingText || undefined,
        ...(targetAccount ? { accountKey: targetAccount } : {}),
        ...(targetModel ? { modelId: targetModel } : {}),
        ...(targetThinking ? { thinkingLevel: targetThinking } : {}),
        requireNewSession: true
      })
      if (!newSessionId) {
        return {
          ok: false,
          sessionId,
          switchedBody: false,
          error: 'The agent switch did not create a new session'
        }
      }
      // The real `switchAgent` already applied + verified the target model and
      // thinking level BEFORE the handoff prompt. Only when a session still
      // reports a different value (for example a stubbed switchAgent in tests)
      // do we reconcile it here; the first handoff already saw the target.
      const appliedModel = currentModelIdFromSession(newSessionId)
      const bareTarget =
        targetModel && targetModel.includes('/')
          ? targetModel.slice(targetModel.indexOf('/') + 1)
          : null
      const modelApplied =
        !targetModel || !appliedModel || appliedModel === targetModel || appliedModel === bareTarget
      const appliedThinking = currentThinkingFromSession(newSessionId)
      const thinkingApplied =
        !targetThinking || !appliedThinking || appliedThinking === targetThinking
      if (!modelApplied || !thinkingApplied) {
        await applyModelAndThought(
          newSessionId,
          { modelId: targetModel, thinkingLevel: targetThinking },
          { verify: false }
        )
      }
      const persisted = await useSessionBindingsStore.getState().setBinding(newSessionId, binding)
      if (!persisted) {
        return {
          ok: false,
          sessionId: newSessionId,
          switchedBody: true,
          error: 'Could not persist the switched session binding'
        }
      }
      if (options.autoSwitched) useSessionBindingsStore.getState().markAutoSwitched(newSessionId)
      if (!options.silent) {
        toast.info('已跨智能体切换路由并继续会话')
      }
      return { ok: true, sessionId: newSessionId, switchedBody: true }
    }

    await applyModelAndThought(sessionId, {
      modelId: targetModel,
      thinkingLevel: targetThinking
    })
    const persisted = await useSessionBindingsStore.getState().setBinding(sessionId, binding)
    if (!persisted) {
      return {
        ok: false,
        sessionId,
        switchedBody: false,
        error: 'Could not persist the switched session binding'
      }
    }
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
  turnId?: string | null
}

/**
 * Handle one failed turn on a routed session by asking the host for the plan.
 * The host is the single truth for classification/budget/cooldown/switch; if
 * the host cannot answer we do nothing (no local fallback that might switch
 * routes or retry on its own).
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
  const logicalTurnId =
    routingTurnIdFor(sessionId) ??
    input.turnId ??
    useAcpStore.getState().sessions[sessionId]?.latestPromptTurnId ??
    null

  const outcome = await recordRoutingFailure({
    poolId,
    currentAccountKey: binding.accountId ?? null,
    message: input.message,
    code: input.code ?? null,
    retried: input.retried ?? false,
    turnId: logicalTurnId
  })
  if (!outcome.ok || !outcome.data) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Routing failure report failed for ${sessionId}: ${outcome.message ?? 'host unavailable'}; keeping the session unchanged`
    })
    return null
  }
  const result = outcome.data
  const { plan } = result

  if (plan.action === 'retrySame') {
    if (isRetryCancelled(sessionId) || hasPendingTransientRetry(sessionId)) return result
    const blocks = lastUserBlocks(sessionId)
    if (!blocks) return result
    const scheduled = scheduleTransientRetry(sessionId, logicalTurnId, plan.backoffMs, () => {
      const live = useAcpStore.getState().sessions[sessionId]
      if (!live || live.status === 'closed') return
      if (!sessionBindingNow(sessionId)) return
      // Preserve every original block (text + attachments) and the logical
      // routing turn id so the host's retry budget keeps counting.
      void useAcpStore
        .getState()
        .sendPromptBlocks(sessionId, blocks, {
          displayBlocks: blocks,
          ...(logicalTurnId ? { routingTurnId: logicalTurnId } : {})
        })
        .catch((error) => {
          void logFrontendError({
            level: 'warn',
            source: SOURCE,
            message: `Transient retry for ${sessionId} failed: ${String(error)}`
          })
        })
    })
    if (!scheduled) return result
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
  const binding = sessionBindingNow(sessionId)
  const poolId = effectivePoolId(binding?.poolId)
  const pools = useModelPoolsStore.getState().pools
  const cooldowns = useModelPoolsStore.getState().cooldowns
  const availability = useQuotaStore.getState().availability
  const snapshot = availability.loaded ? availability.snapshot : null
  const pool = poolById(pools, poolId)
  const targetHealth = annotatePoolSlots(pool, cooldowns, Date.now(), snapshot).find(
    (entry) =>
      entry.slot.id === confirm.slot.id ||
      (entry.slot.accountId === confirm.slot.accountId &&
        entry.slot.modelId === confirm.slot.modelId)
  )
  if (!targetHealth || !targetHealth.available) {
    useSessionBindingsStore.getState().clearPendingConfirm(sessionId)
    const reason =
      targetHealth?.unavailableReason ??
      (targetHealth?.availability === 'paused'
        ? '目标账号已暂停'
        : targetHealth?.availability === 'cooldown'
          ? '目标账号仍在冷却中'
          : targetHealth?.availability === 'disabled'
            ? '目标槽位已停用'
            : '目标账号已退出或不可用')
    useSessionBindingsStore.getState().setExhausted({
      sessionId,
      poolId,
      message: `目标账号已不可用，已拦截切换：${reason}`
    })
    toast.error('目标账号已不可用，已拦截切换', { description: reason })
    return false
  }
  useSessionBindingsStore.getState().clearPendingConfirm(sessionId)
  const result = await hotSwitchSession(sessionId, slotToPendingBinding(confirm.slot, poolId), {
    autoSwitched: true
  })
  return result.ok
}

export function cancelPendingPoolSwitch(sessionId: string): void {
  useSessionBindingsStore.getState().clearPendingConfirm(sessionId)
}

/**
 * Escape action `解除冷却重试`: clear ONLY automatic cooldowns in the
 * session's pool (manually paused accounts stay paused), then try the first
 * genuinely available slot.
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
  let anyFailed = false
  for (const key of keys) {
    const row = cooldowns[key]
    if (!row || row.status !== 'cooldown') continue
    const outcome = await useModelPoolsStore.getState().resumeAccount(key)
    if (!outcome.ok) anyFailed = true
  }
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
  if (!result.ok) return false
  useSessionBindingsStore.getState().clearExhausted(sessionId)
  return !anyFailed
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
export async function togglePoolAccountPaused(
  accountKey: string,
  paused: boolean
): Promise<boolean> {
  try {
    const outcome = paused
      ? await useModelPoolsStore.getState().pauseAccount(accountKey, 'Manually paused')
      : await useModelPoolsStore.getState().resumeAccount(accountKey)
    return outcome.ok
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Pause/resume ${paused ? 'pause' : 'resume'} for ${accountKey} failed: ${String(error)}`
    })
    return false
  }
}

/** Dismiss the pool-exhausted notice without changing the route. */
export function dismissPoolExhausted(sessionId: string): void {
  useSessionBindingsStore.getState().clearExhausted(sessionId)
}

// Keep FailurePlan referenced for downstream type consumers of this module.
export type { FailurePlan }
