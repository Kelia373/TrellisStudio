import { useSyncExternalStore } from 'react'
import { getAcpTransport } from './acp-transport'
import { isLocalWindowsOwnHostContext } from './local-desktop-host-context'
import { subscribeServerCapability } from './tauri-runtime'

export { LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE } from './local-desktop-host-context'

/** Only the desktop in-process IPC channel can reach the host's own secrets. */
function isDesktopOwnHostTransport(): boolean {
  try {
    return getAcpTransport().isDesktopIpcCarrier?.() === true
  } catch {
    return false
  }
}

/**
 * The synchronous send-time guard: local Windows own host + desktop carrier.
 * Reads fresh state, so a changed capability/connection is revalidated before
 * any API key is sent.
 */
export function isLocalWindowsTauriHost(): boolean {
  return isLocalWindowsOwnHostContext() && isDesktopOwnHostTransport()
}

/**
 * React entry gate over the same predicates. Subscribing to capability changes
 * re-evaluates when the connected host policy resolves or changes.
 */
export function useLocalWindowsTauriHost(): boolean {
  return useSyncExternalStore(
    subscribeServerCapability,
    isLocalWindowsTauriHost,
    isLocalWindowsTauriHost
  )
}
