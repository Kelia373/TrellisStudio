import type { PendingLauncherOptions } from '@/components/agents/pending-launcher-options'
import type { SessionId } from '@/lib/acp-api'
import {
  currentPermissionModeId,
  HOST_FULL_ACCESS_MODE_ID,
  hostPermissionModeId,
  hostPermissionTierFromModeId,
  type PermissionTierId,
  rawModeIdForTier,
  resolvePermissionSelection
} from '@/lib/agents/permission-tiers'
import type { BotPermissionModePick } from '@/lib/bot-permission-mode'
import type { AcpSession } from './types'

/** The session's currently displayed native mode id. */
function currentSessionNativeModeId(session: AcpSession): string | undefined {
  if (session.modes?.currentModeId) return session.modes.currentModeId
  const modeOption = session.configOptions.find(
    (option) => option.category === 'mode' || option.id === 'permission'
  )
  return typeof modeOption?.currentValue === 'string' ? modeOption.currentValue : undefined
}

function permissionOptionIds(session: AcpSession): string[] {
  const ids = new Set<string>()
  for (const option of session.configOptions) {
    if (option.category === 'mode' || option.id === 'permission') ids.add(option.id)
  }
  return [...ids]
}

/**
 * Mandatory first-message permission gate (P0-04). A launch may only send its
 * first prompt after the host has confirmed the selected permission:
 * - a blocked / unconfirmed host DTO rejects the send;
 * - a pending mode or permission config option must be reflected by the live
 *   session state after apply;
 * - a bot's permission bias must resolve to its confirmed mode/tier.
 * Any mismatch throws an explicit error so the first message is never sent
 * under an unconfirmed (or failed-downgrade) permission.
 */
export function assertLaunchPermissionConfirmed(input: {
  session: AcpSession | undefined
  pending?: PendingLauncherOptions | null
  botPick?: BotPermissionModePick | null
}): void {
  const { session, pending, botPick } = input
  if (!session || session.status === 'closed') {
    throw new Error(
      'Could not confirm permission before sending the first message: the session is not live'
    )
  }
  const permission = session.permission
  if (permission && (!permission.confirmed || permission.blockedReason)) {
    throw new Error(
      `Could not confirm permission before sending the first message: ${
        permission.blockedReason ?? 'the host has not confirmed the selected permission'
      }`
    )
  }
  for (const optionId of permissionOptionIds(session)) {
    const expected = pending?.configValues?.[optionId]
    if (expected == null) continue
    const option = session.configOptions.find((entry) => entry.id === optionId)
    if (!option || String(option.currentValue) !== String(expected)) {
      throw new Error(
        `Could not confirm permission option "${optionId}" before sending the first message: the host reports "${String(option?.currentValue ?? 'none')}" instead of "${String(expected)}"`
      )
    }
  }
  if (pending?.permissionTier) {
    const expectedTier = pending.permissionTier
    const actualTier = sessionPermissionTier(session)
    if (actualTier !== expectedTier) {
      throw new Error(
        `Could not confirm permission "${expectedTier}" before sending the first message: the session reports "${actualTier}"`
      )
    }
  }
  const expectedMode = pending?.modeId ?? botPick?.modeId
  if (!expectedMode) return
  if (expectedMode === HOST_FULL_ACCESS_MODE_ID || expectedMode === 'full-access') {
    if (!session.hostFullAccess) {
      throw new Error(
        'Could not confirm full access before sending the first message: the host has not confirmed full access'
      )
    }
    return
  }
  const expectedHostTier = hostPermissionTierFromModeId(expectedMode)
  if (expectedHostTier) {
    if (session.hostFullAccess || session.hostPermissionTier !== expectedHostTier) {
      throw new Error(
        `Could not confirm permission "${expectedHostTier}" before sending the first message: the host has not confirmed it`
      )
    }
    return
  }
  if (permission?.hostOverride) {
    // A host override was expected to yield to the native mode; until the
    // host confirms that, the native mode is unconfirmed.
    throw new Error(
      `Could not confirm permission mode "${expectedMode}" before sending the first message: the host permission override is still active`
    )
  }
  if (currentSessionNativeModeId(session) !== expectedMode) {
    throw new Error(
      `Could not confirm permission mode "${expectedMode}" before sending the first message: the session reports "${currentSessionNativeModeId(session) ?? 'none'}"`
    )
  }
}

/**
 * The effective permission tier a session currently shows. Unknown / plan
 * working modes stay conservative Ask; full access only comes from a verified
 * native mode or an explicit confirmed host override.
 */
export function sessionPermissionTier(session: AcpSession | undefined): PermissionTierId {
  if (!session) return 'ask'
  if (session.permission?.confirmed && !session.permission.blockedReason) {
    return session.permission.effectiveTier
  }
  const selection = resolvePermissionSelection(
    session.modes?.availableModes ?? [],
    currentPermissionModeId({
      hostPermissionTier: session.hostPermissionTier,
      hostFullAccess: session.hostFullAccess,
      currentModeId: session.modes?.currentModeId
    }),
    Boolean(session.hostFullAccess)
  )
  return selection?.kind === 'tier' ? selection.tier : 'ask'
}

function hasPermissionConfigPick(
  session: AcpSession | undefined,
  pending: PendingLauncherOptions | undefined
): boolean {
  if (!session || !pending) return false
  if (Object.keys(pending.configValues).length === 0) return false
  return permissionOptionIds(session).some(
    (optionId) => pending.configValues[optionId] !== undefined
  )
}

/**
 * Switching to another agent invalidates every permission confirmation of the
 * old agent. The new session is a fresh host session, and the user's desired
 * tier is re-issued through the NEW agent's advertised capabilities and must
 * be confirmed by the new host/executor before the switch commit and handoff.
 * A default Ask session stays Ask (fresh host default); any non-Ask tier, or
 * a new agent whose default is not Ask, is explicitly re-applied and verified.
 */
export async function reconfirmSwitchedAgentPermission(input: {
  oldSession: AcpSession
  sessionId: SessionId
  armedOptions?: PendingLauncherOptions
  getSession: () => AcpSession | undefined
  setMode: (sessionId: SessionId, modeId: string) => Promise<void>
}): Promise<void> {
  const { armedOptions } = input
  const targetBefore = input.getSession()
  if (
    armedOptions?.modeId ||
    armedOptions?.permissionTier ||
    hasPermissionConfigPick(targetBefore, armedOptions)
  ) {
    // The user explicitly picked a permission for the NEW agent while the
    // switch was armed: verify that pick was confirmed, never the old one.
    assertLaunchPermissionConfirmed({ session: targetBefore, pending: armedOptions })
    return
  }
  const desiredTier = sessionPermissionTier(input.oldSession)
  const targetTier = sessionPermissionTier(targetBefore)
  if (desiredTier === 'ask' && targetTier === 'ask') {
    // Both sides are the conservative default: the fresh new-agent session
    // already starts at confirmed Ask (and never inherits the old receipt).
    assertLaunchPermissionConfirmed({ session: targetBefore, pending: armedOptions })
    return
  }
  const targetModes = targetBefore?.modes?.availableModes ?? []
  const modeId = rawModeIdForTier(targetModes, desiredTier) ?? hostPermissionModeId(desiredTier)
  try {
    await input.setMode(input.sessionId, modeId)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `Could not confirm permission "${desiredTier}" on the new agent before completing the switch: ${detail}`
    )
  }
  assertLaunchPermissionConfirmed({
    session: input.getSession(),
    pending: { modeId, configValues: armedOptions?.configValues ?? {} }
  })
}
