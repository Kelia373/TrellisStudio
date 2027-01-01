/**
 * Lazy directory-availability probe for placement candidates.
 *
 * The project registry lists a project even after its folder was removed from
 * disk. A Bot placement candidate is checked with the host filesystem facade
 * once; a path whose probe reports it missing is skipped by the placement
 * resolver so the chat gracefully falls through to the next priority. A probe
 * that cannot run (unavailable API, network error) stays unknown and is treated
 * as available: a transport outage must never strand the user at the Bot root.
 */

import { create } from 'zustand'
import { filesystemApi } from '@/lib/api'
import { normalizePath } from '@/lib/working-copy'

export type PathAvailability = 'available' | 'missing' | 'unknown'

interface PathAvailabilityState {
  statusByPath: Record<string, PathAvailability>
}

export const usePathAvailabilityStore = create<PathAvailabilityState>(() => ({
  statusByPath: {}
}))

const inFlight = new Map<string, Promise<void>>()

function keyOf(path: string): string {
  return normalizePath(path.trim())
}

function setStatus(key: string, status: PathAvailability): void {
  if (!key) return
  const current = usePathAvailabilityStore.getState().statusByPath[key]
  if (current === status) return
  usePathAvailabilityStore.setState((state) => ({
    statusByPath: { ...state.statusByPath, [key]: status }
  }))
}

/** Probe a directory once; repeated calls share the in-flight/settled result. */
export function probePathAvailability(path: string): void {
  const key = keyOf(path)
  if (!key) return
  const current = usePathAvailabilityStore.getState().statusByPath[key]
  if (current && current !== 'unknown') return
  if (inFlight.has(key)) return
  const probe = (filesystemApi as { getFileInfo?: unknown }).getFileInfo
  if (typeof probe !== 'function') return
  const task = (async () => {
    try {
      const result = await (
        filesystemApi as {
          getFileInfo: (path: string) => Promise<{
            success: boolean
            data?: { type?: string }
            code?: string
          }>
        }
      ).getFileInfo(path)
      if (result.success) {
        setStatus(key, result.data?.type === 'directory' ? 'available' : 'missing')
      } else {
        // STAT_ERROR / NOT_FOUND: the path is not a usable directory right now.
        setStatus(key, 'missing')
      }
    } catch {
      // No usable transport: keep the candidate rather than degrade wrongly.
      setStatus(key, 'unknown')
    } finally {
      inFlight.delete(key)
    }
  })()
  inFlight.set(key, task)
}

/** Non-react check used by the placement resolver. */
export function isPathKnownMissing(path: string): boolean {
  const key = keyOf(path)
  return Boolean(key && usePathAvailabilityStore.getState().statusByPath[key] === 'missing')
}

export function _resetPathAvailabilityForTests(): void {
  inFlight.clear()
  usePathAvailabilityStore.setState({ statusByPath: {} })
}
