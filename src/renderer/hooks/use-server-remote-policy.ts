import type { RemotePolicy } from '@shared/types/ipc.types'
import { useSyncExternalStore } from 'react'
import { getServerCapabilitySnapshot, subscribeServerCapability } from '@/lib/tauri-runtime'

export const ADMIN_OFF_MESSAGE = 'Turned off by your administrator'
export const ADMIN_VIEW_ONLY_MESSAGE = 'Limited to view-only by your administrator'

export function remotePolicyAdminText(policy: RemotePolicy): string | null {
  if (policy === 'off') return ADMIN_OFF_MESSAGE
  if (policy === 'view-only') return ADMIN_VIEW_ONLY_MESSAGE
  return null
}

/** Administrator remote-access policy reported by the connected troupe-server. */
export function useServerRemotePolicy(): RemotePolicy {
  const { remotePolicy } = useSyncExternalStore(
    subscribeServerCapability,
    getServerCapabilitySnapshot()
  )
  return remotePolicy
}
