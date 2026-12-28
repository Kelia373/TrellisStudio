/**
 * Shared local-desktop guard for host-secret sign-in paths.
 *
 * A Tauri shell alone is not enough: the capability probe must have resolved
 * for this boot as a writable, non-standalone, unrestricted own host, on the
 * Windows desktop host OS, and the active carrier must be the desktop IPC
 * channel. Web/remote clients (even writable ones), standalone servers and
 * unresolved/unknown connections all fail closed.
 */

import { platform as tauriPlatform } from './tauri-os'
import { getServerCapabilitySnapshot, isTauriContext } from './tauri-runtime'

export const LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE =
  'API-key sign-in is available only in the local Windows desktop app.'

type ServerCapabilitySnapshot = ReturnType<ReturnType<typeof getServerCapabilitySnapshot>>

function isWindowsTauriHost(): boolean {
  if (!isTauriContext()) return false
  try {
    return tauriPlatform() === 'windows'
  } catch {
    return false
  }
}

export function isLocalWindowsOwnHostCapability(capability: ServerCapabilitySnapshot): boolean {
  if (!isWindowsTauriHost()) return false
  return (
    capability.resolved &&
    !capability.inFlight &&
    capability.admitted &&
    !capability.standaloneServer &&
    capability.remotePolicy === 'unrestricted'
  )
}

export function isLocalWindowsOwnHostContext(): boolean {
  return isLocalWindowsOwnHostCapability(getServerCapabilitySnapshot()())
}
