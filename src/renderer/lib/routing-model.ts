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
  InitialRouteDecision,
  ModelPool,
  ModelPoolSlot,
  ProviderCooldown,
  SessionActiveBinding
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

/** Project the host's initial-route decision onto the session binding shape. */
export function decisionToSessionBinding(decision: InitialRouteDecision): SessionActiveBinding {
  return {
    ...(decision.accountKey ? { accountId: decision.accountKey } : {}),
    agentId: decision.agentId ?? '',
    ...(decision.modelId ? { modelId: decision.modelId } : {}),
    ...(decision.thinkingLevel ? { thinkingLevel: decision.thinkingLevel } : {}),
    ...(decision.poolId && !isAutoPoolId(decision.poolId) ? { poolId: decision.poolId } : {})
  }
}

/** Build the pending launcher options that a route decision applies. */
export function decisionToPendingBinding(decision: InitialRouteDecision): {
  accountId: string
  agentId: string
  modelId: string
  thinkingLevel?: string
  poolId: string
} | null {
  const agentId = decision.agentId?.trim()
  const modelId = decision.modelId?.trim()
  if (!agentId || !modelId) return null
  return slotToPendingBinding(
    {
      id: decision.slotId ?? '',
      accountId: decision.accountKey ?? '',
      agentId,
      modelId,
      thinkingLevel: decision.thinkingLevel ?? null,
      enabled: true,
      requireConfirm: false
    },
    decision.poolId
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
