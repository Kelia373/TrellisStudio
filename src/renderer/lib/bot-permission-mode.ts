/**
 * Bot permission posture → the unified permission tier / agent mode.
 *
 * Bots carry an explicit policy (`same-as-chat` plus the three Trellis tiers
 * `ask`, `accept-edits`, `full-access`). The conversion lives in the single
 * permission-tier table (`permission-tiers.ts`): a verified native mode for
 * the chosen tier is preferred, otherwise the host-managed synthetic tier id
 * is used. Nothing here keeps a parallel mode table or guesses from names.
 *
 * - `same-as-chat`: never override the chat's own permission.
 * - `ask`: map to the unified ask tier.
 * - `accept-edits`: map to the unified accept-edits tier.
 * - `full-access`: map to the unified full-access tier.
 */

import type { SessionId, SessionModeState } from '@/lib/acp-api'
import {
  hostPermissionModeId,
  type PermissionTierId,
  rawModeIdForTier
} from '@/lib/agents/permission-tiers'
import type { PermissionBias } from '@/lib/bots-api'

export interface BotPermissionModePick {
  modeId: string
  policy: Exclude<PermissionBias, 'same-as-chat'>
}

const TIER_BY_BIAS: Record<Exclude<PermissionBias, 'same-as-chat'>, PermissionTierId> = {
  ask: 'ask',
  'accept-edits': 'accept-edits',
  'full-access': 'full-access'
}

/** The unified permission tier a bot's policy asks for, or null for same-as-chat. */
export function botPermissionTier(
  bias: PermissionBias | null | undefined
): PermissionTierId | null {
  if (!bias || bias === 'same-as-chat') return null
  return TIER_BY_BIAS[bias]
}

/** The agent mode the bot's policy asks for, or `null` when nothing applies. */
export function pickBotPermissionMode(
  bias: PermissionBias | null | undefined,
  modes: SessionModeState | null | undefined
): BotPermissionModePick | null {
  const permissionTier = botPermissionTier(bias)
  if (!permissionTier || bias === null || bias === undefined || bias === 'same-as-chat') return null
  const modeId =
    rawModeIdForTier(modes?.availableModes, permissionTier) ?? hostPermissionModeId(permissionTier)
  return { modeId, policy: bias }
}

/**
 * Apply the bot's permission policy once the session advertises its modes.
 * Returns the picked mode (whether or not the session was already on it); a
 * failed `setMode` is thrown to the caller to log.
 */
export async function applyBotPermissionMode(
  setMode: (sessionId: SessionId, modeId: string) => Promise<void>,
  sessionId: SessionId,
  bias: PermissionBias | null | undefined,
  modes: SessionModeState | null | undefined
): Promise<BotPermissionModePick | null> {
  const pick = pickBotPermissionMode(bias, modes)
  if (!pick) return null
  if (modes?.currentModeId === pick.modeId) return pick
  await setMode(sessionId, pick.modeId)
  return pick
}
