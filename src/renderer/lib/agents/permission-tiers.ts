/**
 * Unified permission tiers for every ACP engine.
 *
 * Engines advertise wildly different `session/modes` lists: Command Code sends
 * five (standard / plan / accept edits / don't ask / bypass permissions),
 * Antigravity sends three (default / plan / accept edits) and Claude / Codex
 * use their own ids. The permission picker must not change shape with the
 * model or engine, so every raw mode is folded onto the same three fixed tiers
 * (ask → accept-edits → full-access), plus an optional, clearly separated
 * plan row when the engine advertises one.
 *
 * This module is pure data + pure functions: no React, no engine-specific
 * branches in components.
 */

import type { SessionMode } from '@/lib/acp-api'

export type PermissionTierId = 'ask' | 'accept-edits' | 'full-access'

export const PERMISSION_TIER_ORDER: readonly PermissionTierId[] = [
  'ask',
  'accept-edits',
  'full-access'
]

export const UNSUPPORTED_TIER_REASON = 'This engine does not support this permission tier'
export const PLAN_MODE_LABEL = 'Plan mode'
export const PLAN_MODE_DESCRIPTION = 'Plan carefully before executing a task.'
/**
 * Synthetic mode ids the renderer sends through the ordinary `set_mode` path
 * for permission tiers an engine does not advertise as native modes. The host
 * intercepts them and applies the Trellis tier itself (OpenCode reports no
 * permission modes at all; Antigravity has no native bypass tier). They are
 * never sent to the agent.
 */
export const HOST_ASK_MODE_ID = '__host_permission_ask__'
export const HOST_ACCEPT_EDITS_MODE_ID = '__host_permission_accept_edits__'
export const HOST_FULL_ACCESS_MODE_ID = '__host_full_access__'

const HOST_MODE_ID_BY_TIER: Record<PermissionTierId, string> = {
  ask: HOST_ASK_MODE_ID,
  'accept-edits': HOST_ACCEPT_EDITS_MODE_ID,
  'full-access': HOST_FULL_ACCESS_MODE_ID
}

/** The synthetic host-managed mode id that selects `tier`. */
export function hostPermissionModeId(tier: PermissionTierId): string {
  return HOST_MODE_ID_BY_TIER[tier]
}

/** The tier encoded in a synthetic host-managed mode id, or null. */
export function hostPermissionTierFromModeId(
  rawModeId: string | null | undefined
): PermissionTierId | null {
  switch (rawModeId) {
    case HOST_ASK_MODE_ID:
      return 'ask'
    case HOST_ACCEPT_EDITS_MODE_ID:
      return 'accept-edits'
    case HOST_FULL_ACCESS_MODE_ID:
      return 'full-access'
    default:
      return null
  }
}

/** True for any synthetic host-managed permission mode id. */
export function isHostPermissionModeId(rawModeId: string | null | undefined): boolean {
  return hostPermissionTierFromModeId(rawModeId) !== null
}

/**
 * The mode id the permission chip should display for a session: an explicit
 * host-managed tier wins, then the legacy host full-access switch, then the
 * engine's raw current mode.
 */
export function currentPermissionModeId(input: {
  hostPermissionTier?: PermissionTierId
  hostFullAccess?: boolean
  currentModeId?: string | null
}): string | undefined {
  if (input.hostPermissionTier) return hostPermissionModeId(input.hostPermissionTier)
  if (input.hostFullAccess) return HOST_FULL_ACCESS_MODE_ID
  return input.currentModeId ?? undefined
}

export interface PermissionTierDefinition {
  id: PermissionTierId
  label: string
  description: string
}

/** The fixed three permission tiers, in display order. */
export const PERMISSION_TIERS: readonly PermissionTierDefinition[] = [
  {
    id: 'ask',
    label: 'Ask for approval',
    description: 'Ask before editing files or running commands.'
  },
  {
    id: 'accept-edits',
    label: 'Accept edits',
    description: 'Auto-accept file edits; running commands and risky actions still ask.'
  },
  {
    id: 'full-access',
    label: 'Full access',
    description: 'Run without asking (use with care).'
  }
]

export type RawPermissionMode = Pick<SessionMode, 'id'> & {
  name?: string | null
  description?: string | null
}

export interface PermissionTierOption extends PermissionTierDefinition {
  /** False when the engine advertises no raw mode for this tier; the row is shown disabled. */
  enabled: boolean
  /** Raw engine mode id sent through `session/set_mode` when the tier is enabled. */
  rawModeId: string | null
  /** Set when the tier was mapped onto the engine's most permissive unclassified mode. */
  fallback: boolean
  /**
   * True when the host manages this tier instead of a native engine mode
   * (mode id is then the synthetic `hostPermissionModeId(tier)`).
   */
  hostManaged: boolean
  /**
   * True when the engine advertises no native full-access (bypass) mode and
   * the host manages full access through `setSessionFullAccess` instead.
   */
  hostFullAccess: boolean
  /** Short reason shown on a disabled row. */
  disabledReason?: string
}

export interface PermissionPlanOption {
  rawModeId: string
  label: string
  description: string
}

export type PermissionSelection =
  | { kind: 'tier'; tier: PermissionTierId; option: PermissionTierOption; rawModeId: string }
  | { kind: 'plan'; plan: PermissionPlanOption; rawModeId: string }

type ModeClassification = PermissionTierId | 'plan' | null

export function normalizeRawModeId(rawModeId: string | null | undefined): string {
  return String(rawModeId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

const ASK_MODE_IDS = new Set([
  'default',
  'ask',
  'standard',
  'manual',
  'prompt',
  'askfirst',
  'askforapproval',
  'permissionprompt',
  'askpermission',
  'askbefore',
  'confirm',
  'readonly',
  'review'
])

const ACCEPT_EDITS_MODE_IDS = new Set([
  'acceptedits',
  'acceptedit',
  'acceptedit',
  'autoedit',
  'autoedits',
  'edit',
  'workspacewrite',
  'agent',
  'code'
])

const FULL_ACCESS_MODE_IDS = new Set([
  'bypasspermissions',
  'bypasspermission',
  'bypass',
  'dontask',
  'fullaccess',
  'yolo',
  'auto',
  'agentfullaccess',
  'dangerfullaccess',
  'fullauto',
  'unrestricted',
  'autoapproveall',
  'approveall',
  'acceptall',
  'allowall',
  'alldangerous',
  'skipall',
  'skippermissions',
  'neverask'
])

const PLAN_MODE_IDS = new Set(['plan', 'planmode', 'planning', 'architect'])

const FULL_ACCESS_PRIORITY = [
  'bypasspermissions',
  'bypasspermission',
  'bypass',
  'yolo',
  'dontask',
  'fullaccess',
  'agentfullaccess',
  'dangerfullaccess',
  'unrestricted',
  'autoapproveall',
  'approveall',
  'acceptall',
  'allowall',
  'neverask',
  'skippermissions',
  'skipall',
  'fullauto',
  'alldangerous',
  'auto'
]

const ASK_PRIORITY = [
  'default',
  'ask',
  'standard',
  'manual',
  'prompt',
  'askfirst',
  'askforapproval',
  'permissionprompt',
  'askpermission',
  'confirm',
  'readonly',
  'review'
]

const ACCEPT_EDITS_PRIORITY = [
  'acceptedits',
  'acceptedit',
  'acceptedit',
  'autoedit',
  'autoedits',
  'workspacewrite',
  'agent',
  'edit',
  'code'
]

const PRIORITIES: Record<PermissionTierId, readonly string[]> = {
  ask: ASK_PRIORITY,
  'accept-edits': ACCEPT_EDITS_PRIORITY,
  'full-access': FULL_ACCESS_PRIORITY
}

/**
 * Fold a raw engine mode id onto a standard permission tier.
 *
 * Recognised ids (case / punctuation insensitive):
 * - `default`, `ask`, `standard`, `manual`, `read-only` → `ask`
 * - `acceptEdits`, `accept-edits`, `auto-edit`, `workspace-write`, `agent` → `accept-edits`
 * - `bypassPermissions`, `dontAsk`, `full-access`, `yolo`, `auto` → `full-access`
 *
 * `plan` and unknown ids return `null`; plan is handled as its own optional row.
 */
export function tierFromRawMode(rawModeId: string | null | undefined): PermissionTierId | null {
  const id = normalizeRawModeId(rawModeId)
  if (!id || PLAN_MODE_IDS.has(id)) return null
  if (ASK_MODE_IDS.has(id)) return 'ask'
  if (ACCEPT_EDITS_MODE_IDS.has(id)) return 'accept-edits'
  if (FULL_ACCESS_MODE_IDS.has(id)) return 'full-access'
  return null
}

export function isPlanRawMode(rawModeId: string | null | undefined): boolean {
  const id = normalizeRawModeId(rawModeId)
  if (!id) return false
  return PLAN_MODE_IDS.has(id) || id.includes('plan')
}

/** True for the synthetic mode id that represents host-managed full access. */
export function isHostFullAccessModeId(rawModeId: string | null | undefined): boolean {
  return rawModeId === HOST_FULL_ACCESS_MODE_ID
}

function modeText(mode: RawPermissionMode): string {
  return `${mode.id} ${mode.name ?? ''} ${mode.description ?? ''}`.toLowerCase()
}

function classifyMode(mode: RawPermissionMode): ModeClassification {
  const byId = tierFromRawMode(mode.id)
  if (byId) return byId
  if (isPlanRawMode(mode.id)) return 'plan'
  const text = modeText(mode)
  if (/方案模式|\bplan\b|plan mode|plan carefully/.test(text)) return 'plan'
  if (/接受编辑|accept[- ]?edits?|auto[- ]?edit/.test(text)) return 'accept-edits'
  if (
    /yolo|bypass|full[- ]?access|don'?t ask|dont ask|auto[- ]?approve|approve all|never ask|skip .*permission|unrestricted|完全访问/.test(
      text
    )
  ) {
    return 'full-access'
  }
  if (
    /default permission prompt|request approval|permission prompt|\bask\b|ask first|ask before|read[- ]?only|请求批准/.test(
      text
    )
  ) {
    return 'ask'
  }
  return null
}

function pickBestCandidate(
  tier: PermissionTierId,
  rawModes: readonly RawPermissionMode[]
): RawPermissionMode | null {
  const priority = PRIORITIES[tier]
  let best: RawPermissionMode | null = null
  let bestRank = Number.POSITIVE_INFINITY
  for (const mode of rawModes) {
    if (classifyMode(mode) !== tier) continue
    const normalized = normalizeRawModeId(mode.id)
    const rank = priority.indexOf(normalized)
    const effectiveRank = rank === -1 ? priority.length : rank
    if (best === null || effectiveRank < bestRank) {
      best = mode
      bestRank = effectiveRank
    }
  }
  return best
}

function pickPermissiveFallback(rawModes: readonly RawPermissionMode[]): RawPermissionMode | null {
  // Engines order their modes from strictest to broadest. Only an
  // unclassified raw mode (not ask / accept-edits / plan) can stand in for
  // full-access; an engine whose strictest modes are all we see (Antigravity's
  // default + plan + accept edits) falls back to the host-managed switch.
  for (let index = rawModes.length - 1; index >= 0; index -= 1) {
    const mode = rawModes[index]
    if (mode && classifyMode(mode) === null) return mode
  }
  return null
}

export function resolvePlanModeOption(
  rawModes: readonly RawPermissionMode[] | null | undefined
): PermissionPlanOption | null {
  const list = rawModes ?? []
  const plan = list.find((mode) => classifyMode(mode) === 'plan')
  if (!plan) return null
  return {
    rawModeId: plan.id,
    label: PLAN_MODE_LABEL,
    description: PLAN_MODE_DESCRIPTION
  }
}

/**
 * Always returns the same three tiers in the same order. A tier the engine
 * cannot express as a native mode stays enabled through the host-managed
 * fallback (for engines like OpenCode that report no modes at all), so every
 * body can show and switch the same Trellis permission tiers.
 */
export function resolvePermissionTierOptions(
  rawModes: readonly RawPermissionMode[] | null | undefined
): PermissionTierOption[] {
  const list = rawModes ?? []
  const fallbackMode = pickPermissiveFallback(list)
  return PERMISSION_TIERS.map((definition) => {
    const direct = pickBestCandidate(definition.id, list)
    if (direct) {
      return {
        ...definition,
        enabled: true,
        rawModeId: direct.id,
        fallback: false,
        hostManaged: false,
        hostFullAccess: false
      }
    }
    if (definition.id === 'full-access' && fallbackMode) {
      return {
        ...definition,
        enabled: true,
        rawModeId: fallbackMode.id,
        fallback: true,
        hostManaged: false,
        hostFullAccess: false
      }
    }
    // No native mode for this tier: the host applies the same tier itself.
    // Full access keeps the legacy `hostFullAccess` flag (the store's
    // host-full-access switch) while ask/accept-edits use their own synthetic
    // host mode ids through `setMode`.
    return {
      ...definition,
      enabled: true,
      rawModeId: null,
      fallback: false,
      hostManaged: true,
      hostFullAccess: definition.id === 'full-access'
    }
  })
}

/** Which fixed tier / plan row is currently selected for a raw engine mode id. */
export function resolvePermissionSelection(
  rawModes: readonly RawPermissionMode[] | null | undefined,
  currentRawModeId: string | null | undefined,
  hostFullAccess = false
): PermissionSelection | null {
  const list = rawModes ?? []
  const options = resolvePermissionTierOptions(list)
  const fullAccessOption = options.find((entry) => entry.id === 'full-access')
  const hostTier = hostPermissionTierFromModeId(currentRawModeId)
  if (hostTier) {
    const option = options.find((entry) => entry.id === hostTier)
    if (!option?.enabled) return null
    return {
      kind: 'tier',
      tier: hostTier,
      option,
      rawModeId: hostPermissionModeId(hostTier)
    }
  }
  if (!currentRawModeId && !hostFullAccess) {
    // An engine that reports no modes at all (OpenCode) starts on the unified
    // Ask-for-approval tier so the chip is visible immediately.
    if (list.length === 0) {
      const askOption = options.find((entry) => entry.id === 'ask')
      return askOption
        ? {
            kind: 'tier',
            tier: 'ask',
            option: askOption,
            rawModeId: hostPermissionModeId('ask')
          }
        : null
    }
    return null
  }
  const raw = list.find((mode) => mode.id === currentRawModeId)
  const classified: ModeClassification = raw
    ? classifyMode(raw)
    : isPlanRawMode(currentRawModeId)
      ? 'plan'
      : tierFromRawMode(currentRawModeId)
  if (classified === 'plan') {
    const plan = resolvePlanModeOption(list) ?? {
      rawModeId: currentRawModeId ?? HOST_FULL_ACCESS_MODE_ID,
      label: PLAN_MODE_LABEL,
      description: PLAN_MODE_DESCRIPTION
    }
    return { kind: 'plan', plan, rawModeId: currentRawModeId ?? plan.rawModeId }
  }
  if (hostFullAccess && fullAccessOption?.enabled) {
    return {
      kind: 'tier',
      tier: 'full-access',
      option: fullAccessOption,
      rawModeId: HOST_FULL_ACCESS_MODE_ID
    }
  }
  if (!classified) {
    const fallback = options.find(
      (option) => option.enabled && option.rawModeId === currentRawModeId
    )
    if (fallback) {
      return {
        kind: 'tier',
        tier: fallback.id,
        option: fallback,
        rawModeId: currentRawModeId ?? HOST_FULL_ACCESS_MODE_ID
      }
    }
    return null
  }
  const option = options.find((entry) => entry.id === classified)
  if (!option?.enabled) return null
  return {
    kind: 'tier',
    tier: classified,
    option,
    rawModeId: currentRawModeId ?? HOST_FULL_ACCESS_MODE_ID
  }
}

/** Raw mode id the UI should send when a user picks a tier, or null if unsupported. */
export function rawModeIdForTier(
  rawModes: readonly RawPermissionMode[] | null | undefined,
  tier: PermissionTierId
): string | null {
  const option = resolvePermissionTierOptions(rawModes).find((entry) => entry.id === tier)
  if (!option?.enabled) return null
  return (
    option.rawModeId ??
    (option.hostManaged
      ? hostPermissionModeId(tier)
      : option.hostFullAccess
        ? HOST_FULL_ACCESS_MODE_ID
        : null)
  )
}
