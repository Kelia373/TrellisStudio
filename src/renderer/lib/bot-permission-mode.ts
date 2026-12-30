/**
 * Bot permission posture → agent mode.
 *
 * Bots carry an explicit policy (`same-as-chat` plus the three Trellis tiers
 * `ask`, `accept-edits`, `full-access`) instead of a write-boundary hint.
 * When a bot chat starts we map the policy onto the modes the ACP agent
 * actually advertises, calling `setMode` once the session exists (the same
 * cold-cache point as the bot's thought level):
 *
 * - `same-as-chat`: never override the chat's own mode.
 * - `ask`: pick the agent's ask-for-approval mode (`default`, `standard`, ...).
 * - `accept-edits`: pick its auto-accept-file-edits mode (`acceptEdits`,
 *   `autoEdit`, ...).
 * - `full-access`: pick its auto-approve-all mode (`yolo`, `bypassPermissions`,
 *   `dontAsk`, ...).
 *
 * When the agent advertises no matching mode the host-managed tier takes over
 * (and engines with no modes at all always use the host tier).
 */

import type { SessionId, SessionModeState } from '@/lib/acp-api'
import {
  HOST_ACCEPT_EDITS_MODE_ID,
  HOST_ASK_MODE_ID,
  HOST_FULL_ACCESS_MODE_ID
} from '@/lib/agents/permission-tiers'
import type { PermissionBias } from '@/lib/bots-api'

export interface BotPermissionModePick {
  modeId: string
  policy: Exclude<PermissionBias, 'same-as-chat'>
}

const ASK_MODE_IDS = [
  'default',
  'standard',
  'ask',
  'askfirst',
  'askforapproval',
  'prompt',
  'permissionprompt',
  'readonly',
  'manual'
]

const ACCEPT_EDITS_MODE_IDS = [
  'acceptedits',
  'acceptedit',
  'autoedit',
  'autoedits',
  'edit',
  'workspacewrite',
  'agent',
  'code'
]

const FULL_ACCESS_MODE_IDS = [
  'yolo',
  'bypasspermissions',
  'bypass',
  'bypasspermission',
  'fullaccess',
  'fullauto',
  'agentfullaccess',
  'dangerfullaccess',
  'unrestricted',
  'autoapproveall',
  'approveall',
  'acceptall',
  'dontask'
]

function normalizedId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function modeText(mode: { id: string; name?: string | null; description?: string | null }): string {
  return `${mode.id} ${mode.name ?? ''} ${mode.description ?? ''}`.toLowerCase()
}

function pickAskModeId(modes: SessionModeState): string | null {
  for (const wanted of ASK_MODE_IDS) {
    const match = modes.availableModes.find((mode) => normalizedId(mode.id) === wanted)
    if (match) return match.id
  }
  const byText = modes.availableModes.find((mode) => {
    const text = modeText(mode)
    return (
      text.includes('permission prompt') ||
      /\bask\b/.test(text) ||
      text.includes('ask first') ||
      text.includes('ask before') ||
      text.includes('approval')
    )
  })
  if (byText) return byText.id
  const readOnly = modes.availableModes.find((mode) => normalizedId(mode.id) === 'readonly')
  return readOnly?.id ?? null
}

function pickAcceptEditsModeId(modes: SessionModeState): string | null {
  for (const wanted of ACCEPT_EDITS_MODE_IDS) {
    const match = modes.availableModes.find((mode) => normalizedId(mode.id) === wanted)
    if (match) return match.id
  }
  const byText = modes.availableModes.find((mode) => {
    const text = modeText(mode)
    return /\baccept[- ]?edits?\b/.test(text) || /auto[- ]?edit/.test(text)
  })
  return byText?.id ?? null
}

function hostModeIdFor(bias: Exclude<PermissionBias, 'same-as-chat'>): string {
  if (bias === 'ask') return HOST_ASK_MODE_ID
  if (bias === 'accept-edits') return HOST_ACCEPT_EDITS_MODE_ID
  return HOST_FULL_ACCESS_MODE_ID
}

function pickFullAccessModeId(modes: SessionModeState): string | null {
  for (const wanted of FULL_ACCESS_MODE_IDS) {
    const match = modes.availableModes.find((mode) => normalizedId(mode.id) === wanted)
    if (match) return match.id
  }
  const byText = modes.availableModes.find((mode) => {
    const text = modeText(mode)
    return (
      text.includes('yolo') ||
      text.includes('bypass') ||
      text.includes('full access') ||
      text.includes('full-access') ||
      text.includes("don't ask") ||
      text.includes('dont ask') ||
      text.includes('auto-approve all') ||
      text.includes('auto approve all') ||
      text.includes('approve every') ||
      text.includes('never ask') ||
      text.includes('skip every permission') ||
      text.includes('skip permission') ||
      text.includes('unrestricted')
    )
  })
  return byText?.id ?? null
}

/** The agent mode the bot's policy asks for, or `null` when nothing applies. */
export function pickBotPermissionMode(
  bias: PermissionBias | null | undefined,
  modes: SessionModeState | null | undefined
): BotPermissionModePick | null {
  if (!bias || bias === 'same-as-chat') return null
  if (!modes || modes.availableModes.length === 0) {
    // Engines like OpenCode advertise no native permission modes; the host
    // applies the unified tier from the synthetic host mode ids so a bot's
    // Ask / Accept edits / Full access bias still takes effect on every chat.
    return { modeId: hostModeIdFor(bias), policy: bias }
  }
  const modeId =
    bias === 'ask'
      ? pickAskModeId(modes)
      : bias === 'accept-edits'
        ? pickAcceptEditsModeId(modes)
        : pickFullAccessModeId(modes)
  if (modeId) return { modeId, policy: bias }
  // The engine advertises modes but none matches the bot's bias: fall back
  // to the host-managed tier rather than silently running with no policy.
  return { modeId: hostModeIdFor(bias), policy: bias }
}

/**
 * Apply the bot's permission policy once the session advertises its modes.
 * Returns true when a mode was picked (whether or not the session was already
 * on it); a failed `setMode` is thrown to the caller to log.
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
