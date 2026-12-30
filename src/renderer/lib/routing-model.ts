/**
 * Pure routing rules shared by the settings UI, Bot settings and the composer
 * selector (Item 222). Mirrors the Rust `routing::failure` decisions so the
 * renderer can render health and explain a switch without a round trip.
 */

import {
  type AccountAvailabilitySnapshot,
  resolveSlotAccount,
  slotAccountUnavailableReason
} from '@/lib/account-availability'
import type {
  FailureClass,
  FailurePlan,
  ModelPool,
  ModelPoolSlot,
  ProviderCooldown
} from '@/lib/model-pools-api'
import { AUTO_POOL_ID, AUTO_POOL_NAME } from '@/lib/model-pools-api'

export type SlotAvailabilityState = 'available' | 'disabled' | 'paused' | 'cooldown' | 'unavailable'

export interface SlotHealth {
  slot: ModelPoolSlot
  index: number
  availability: SlotAvailabilityState
  available: boolean
  /** Small label under the slot row (`可用`, `已暂停`, `冷却中`, `已停用`, `不可用`). */
  label: string
  untilTs?: number
  unavailableReason?: string
}

export function isAutoPoolId(poolId: string | null | undefined): boolean {
  const trimmed = poolId?.trim()
  return !trimmed || trimmed === AUTO_POOL_ID
}

/** Effective pool id for a binding: absent / blank means built-in `auto`. */
export function effectivePoolId(poolId: string | null | undefined): string {
  return isAutoPoolId(poolId) ? AUTO_POOL_ID : (poolId?.trim() as string)
}

/** Display name of the route (naming law: only `自动路由` or the user's pool name). */
export function routeDisplayName(
  poolId: string | null | undefined,
  pools: readonly ModelPool[]
): string {
  if (isAutoPoolId(poolId)) return AUTO_POOL_NAME
  const pool = pools.find((item) => item.id === poolId)
  return pool?.name.trim() || AUTO_POOL_NAME
}

/** True when the id names an existing custom pool. */
export function isKnownCustomPool(
  poolId: string | null | undefined,
  pools: readonly ModelPool[]
): boolean {
  return !isAutoPoolId(poolId) && pools.some((pool) => pool.id === poolId)
}

/** Cooldown row for an account key, if any. */
export function cooldownFor(
  accountKey: string,
  cooldowns: Readonly<Record<string, ProviderCooldown>>
): ProviderCooldown | null {
  return cooldowns[accountKey] ?? null
}

/** Availability of a slot at `nowMs`, treating expired cooldowns as available. */
export function slotAvailability(
  slot: ModelPoolSlot,
  cooldowns: Readonly<Record<string, ProviderCooldown>>,
  nowMs: number,
  availability?: AccountAvailabilitySnapshot | null
): SlotAvailabilityState {
  if (!slot.enabled) return 'disabled'
  if (availability && slotAccountUnavailableReason(availability, slot.accountId)) {
    return 'unavailable'
  }
  const resolved = resolveSlotAccount(availability, slot.accountId)
  const row =
    cooldownFor(slot.accountId, cooldowns) ??
    (resolved ? cooldownFor(resolved.accountKey, cooldowns) : null)
  if (!row || row.status === 'active') return 'available'
  if (row.status === 'paused') return 'paused'
  if (row.untilTs == null || row.untilTs <= nowMs) return 'available'
  return 'cooldown'
}

/** Slots annotated with priority index and live health, in pool order. */
export function annotatePoolSlots(
  pool: ModelPool,
  cooldowns: Readonly<Record<string, ProviderCooldown>>,
  nowMs: number,
  availability?: AccountAvailabilitySnapshot | null
): SlotHealth[] {
  return pool.entries.map((slot, index) => {
    const resolved = resolveSlotAccount(availability, slot.accountId)
    const row =
      cooldownFor(slot.accountId, cooldowns) ??
      (resolved ? cooldownFor(resolved.accountKey, cooldowns) : null)
    const state = slotAvailability(slot, cooldowns, nowMs, availability)
    const unavailableReason =
      state === 'unavailable'
        ? (slotAccountUnavailableReason(availability, slot.accountId) ?? undefined)
        : undefined
    const label =
      state === 'available'
        ? '可用'
        : state === 'disabled'
          ? '已停用'
          : state === 'paused'
            ? '已暂停'
            : state === 'unavailable'
              ? '不可用'
              : '冷却中'
    return {
      slot,
      index,
      availability: state,
      available: state === 'available',
      label,
      ...(state === 'cooldown' && row?.untilTs != null ? { untilTs: row.untilTs } : {}),
      ...(unavailableReason ? { unavailableReason } : {})
    }
  })
}

/** First enabled, routable slot of a custom pool (priority order). */
export function resolveEffectiveSlot(
  pool: ModelPool | null | undefined,
  cooldowns: Readonly<Record<string, ProviderCooldown>>,
  nowMs: number,
  availability?: AccountAvailabilitySnapshot | null
): ModelPoolSlot | null {
  if (!pool || isAutoPoolId(pool.id)) return null
  return (
    pool.entries.find(
      (slot) => slotAvailability(slot, cooldowns, nowMs, availability) === 'available'
    ) ?? null
  )
}

/** A pool slot annotated as routable even when it is a synthetic entry. */
export function slotToPendingBinding(
  slot: ModelPoolSlot,
  poolId: string
): {
  accountId: string
  agentId: string
  modelId: string
  thinkingLevel?: string
  poolId: string
} {
  return {
    accountId: slot.accountId,
    agentId: slot.agentId,
    modelId: slot.modelId,
    ...(slot.thinkingLevel ? { thinkingLevel: slot.thinkingLevel } : {}),
    poolId
  }
}

/**
 * Classify a provider/gateway failure message; mirrors Rust
 * `routing::failure::classify_failure`.
 */
export function classifyFailure(message: string, code?: string | null): FailureClass {
  const lower = message.toLowerCase()
  const codeLower = (code ?? '').toLowerCase()
  if (
    codeLower.includes('provider_quota_exceeded') ||
    codeLower.includes('provider_session_limit')
  ) {
    return 'quota_exhausted'
  }
  if (codeLower.includes('provider_request_rejected')) return 'fatal'

  const quotaWords = [
    '429',
    'too many requests',
    'rate limit',
    'rate-limit',
    'ratelimit',
    'quota',
    'usage limit',
    'plan limit',
    'weekly limit',
    'weekly pool',
    'insufficient credit',
    'credit balance',
    'insufficient balance',
    'billing',
    '套餐',
    '额度',
    '周池',
    '上限'
  ]
  if (quotaWords.some((word) => lower.includes(word))) return 'quota_exhausted'

  const transientWords = [
    'timeout',
    'timed out',
    'temporarily unavailable',
    'overloaded',
    'connection reset',
    'connection refused',
    'connection closed',
    'network',
    'econnreset',
    'econnrefused',
    'etimedout',
    'socket hang up',
    'service unavailable',
    'bad gateway',
    'gateway timeout',
    ' 500'
  ]
  if (transientWords.some((word) => lower.includes(word))) return 'transient'
  for (const status of ['500', '502', '503', '504']) {
    const pattern = new RegExp(`(^|[^0-9a-z])${status}([^0-9a-z]|$)`)
    if (pattern.test(lower)) return 'transient'
  }
  return 'fatal'
}

/**
 * Plan the next step after a failure; mirrors Rust
 * `routing::failure::plan_after_failure`. `auto` never auto-switches.
 */
export function planAfterFailure(args: {
  poolId: string
  pool: ModelPool | null | undefined
  currentAccountKey?: string | null
  failureClass: FailureClass
  cooldowns: Readonly<Record<string, ProviderCooldown>>
  nowMs: number
  retried?: boolean
  availability?: AccountAvailabilitySnapshot | null
}): FailurePlan {
  const { poolId, pool, currentAccountKey, failureClass, cooldowns, nowMs, retried, availability } =
    args
  if (failureClass === 'fatal') return { action: 'reportOnly' }
  if (failureClass === 'transient') {
    if (!retried) {
      return {
        action: 'retrySame',
        backoffMs: pool?.retryPolicy.backoffMs ?? 750,
        reason: 'Temporary network or server error; retrying the same channel once'
      }
    }
    return { action: 'reportOnly' }
  }
  const cooled = currentAccountKey ?? null
  if (isAutoPoolId(poolId) || !pool) {
    return { action: 'exhausted', poolId: effectivePoolId(poolId), cooledAccountKey: cooled }
  }
  const next = pool.entries.find((slot) => {
    if (currentAccountKey && slot.accountId === currentAccountKey) return false
    return slotAvailability(slot, cooldowns, nowMs, availability) === 'available'
  })
  if (!next) return { action: 'exhausted', poolId: pool.id, cooledAccountKey: cooled }
  if (next.requireConfirm) {
    return {
      action: 'confirmSwitch',
      slot: next,
      cooledAccountKey: cooled,
      reason: 'Quota exhausted on the current account'
    }
  }
  return {
    action: 'switch',
    slot: next,
    cooledAccountKey: cooled,
    reason: 'Quota exhausted on the current account'
  }
}

/** Account key used by a slot and by the shared cooldown table. */
export function slotAccountKey(slot: Pick<ModelPoolSlot, 'accountId'>): string {
  return slot.accountId.trim()
}

export interface BreakpointAnchorInput {
  worktreePath?: string | null
  branch?: string | null
  diffStat?: string | null
  completedSteps: readonly string[]
  pendingErrors: readonly string[]
  fromLabel?: string | null
  toLabel?: string | null
}

/**
 * Structured handoff anchor for cross-body hot switches: worktree path + git
 * diff --stat + completed steps + unresolved errors. The message rides the
 * existing `switchAgent` handoff so the new body continues without guessing.
 */
export function buildBreakpointAnchor(input: BreakpointAnchorInput): string {
  const lines: string[] = ['## Continuation anchor (routing pool hot switch)']
  if (input.fromLabel && input.toLabel) {
    lines.push(`- Route: ${input.fromLabel} -> ${input.toLabel}`)
  }
  lines.push(`- Worktree: ${input.worktreePath?.trim() || '(not set)'}`)
  if (input.branch?.trim()) lines.push(`- Branch: ${input.branch.trim()}`)
  lines.push('- Git diff --stat:')
  const stat = input.diffStat?.trim()
  if (stat) {
    for (const line of stat.split('\n')) lines.push(`  ${line}`)
  } else {
    lines.push('  (no changes recorded)')
  }
  lines.push('- Completed steps:')
  if (input.completedSteps.length === 0) lines.push('  - (none recorded)')
  for (const step of input.completedSteps) lines.push(`  - ${step}`)
  lines.push('- Unresolved errors / acceptance checks:')
  if (input.pendingErrors.length === 0) lines.push('  - (none recorded)')
  for (const item of input.pendingErrors) lines.push(`  - ${item}`)
  return lines.join('\n')
}

/** Keep the last few meaningful assistant/user lines for the handoff anchor. */
export function summarizeCompletedSteps(
  messages: ReadonlyArray<{ role: string; text?: string | null }>,
  limit = 5
): string[] {
  return messages
    .filter((message) => message.role === 'agent' && message.text?.trim())
    .map((message) => message.text?.trim().replace(/\s+/g, ' ').slice(0, 180) ?? '')
    .filter(Boolean)
    .slice(-limit)
}

/** Normalize an optional route binding into the auto defaults shape. */
export function autoPoolDefaults(engineBinding: {
  agentId?: string | null
  providerId?: string | null
  model?: string | null
  thoughtLevel?: string | null
}): {
  agentId: string | null
  providerId: string | null
  modelId: string | null
  thinkingLevel: string | null
} {
  return {
    agentId: engineBinding.agentId?.trim() || null,
    providerId: engineBinding.providerId?.trim() || null,
    modelId: engineBinding.model?.trim() || null,
    thinkingLevel: engineBinding.thoughtLevel?.trim() || null
  }
}

/** Pretty account key helpers used by the slot editor and composer rows. */
export const ACCOUNT_KEY_PREFIX = {
  agent: 'agent:',
  provider: 'provider:',
  claude: 'claude:',
  codex: 'codex:',
  antigravity: 'antigravity:',
  commandcode: 'commandcode:'
} as const

export function accountKindFromKey(accountId: string): keyof typeof ACCOUNT_KEY_PREFIX | null {
  for (const [kind, prefix] of Object.entries(ACCOUNT_KEY_PREFIX)) {
    if (accountId.startsWith(prefix)) return kind as keyof typeof ACCOUNT_KEY_PREFIX
  }
  return null
}

export function accountIdFromKey(accountId: string): string {
  const kind = accountKindFromKey(accountId)
  if (!kind) return accountId
  return accountId.slice(ACCOUNT_KEY_PREFIX[kind].length)
}
