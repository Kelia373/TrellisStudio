/**
 * Lazy directory-availability probe for placement candidates.
 *
 * The project registry lists a project even after its folder was removed from
 * disk. A Bot placement candidate is checked with the host filesystem facade
 * once; a path whose probe explicitly reports it missing (`NOT_FOUND` /
 * `ENOENT`) is skipped by the placement resolver so the chat gracefully falls
 * through to the next priority. Permission failures (`FORBIDDEN`) or other
 * transient `STAT_ERROR` results stay retryable (`unknown`) and count as
 * available: a transport or permission outage must never silently move the
 * user to another folder.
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
/** Bumped per key so a late response from an invalidated probe is ignored. */
const generation = new Map<string, number>()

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

function invalidateKey(key: string): void {
  if (!key) return
  generation.set(key, (generation.get(key) ?? 0) + 1)
  inFlight.delete(key)
  if (key in usePathAvailabilityStore.getState().statusByPath) {
    usePathAvailabilityStore.setState((state) => {
      const { [key]: _dropped, ...statusByPath } = state.statusByPath
      return { statusByPath }
    })
  }
}

/**
 * Probe a directory. Settled `available` / `missing` results are reused until
 * the candidate is explicitly invalidated; `unknown` (transient/permission
 * failure) is always retried. `{ force: true }` invalidates first and starts a
 * fresh probe, ignoring any older in-flight response.
 */
export function probePathAvailability(path: string, options: { force?: boolean } = {}): void {
  const key = keyOf(path)
  if (!key) return
  if (options.force) {
    invalidateKey(key)
  } else {
    const current = usePathAvailabilityStore.getState().statusByPath[key]
    if (current && current !== 'unknown') return
    if (inFlight.has(key)) return
  }
  const probe = (filesystemApi as { getFileInfo?: unknown }).getFileInfo
  if (typeof probe !== 'function') return
  const expectedGeneration = generation.get(key) ?? 0
  const task = (async () => {
    try {
      const result = await (
        filesystemApi as {
          getFileInfo: (path: string) => Promise<{
            success: boolean
            data?: { type?: string }
            code?: string
            error?: string
          }>
        }
      ).getFileInfo(path)
      if (expectedGeneration !== (generation.get(key) ?? 0)) return
      if (result.success) {
        setStatus(key, result.data?.type === 'directory' ? 'available' : 'missing')
      } else if (result.code === 'NOT_FOUND' || result.code === 'ENOENT') {
        setStatus(key, 'missing')
      } else {
        // FORBIDDEN / STAT_ERROR / unknown failures stay retryable and are
        // never recorded as missing.
        setStatus(key, 'unknown')
      }
    } catch {
      if (expectedGeneration !== (generation.get(key) ?? 0)) return
      // No usable transport: keep the candidate rather than degrade wrongly.
      setStatus(key, 'unknown')
    } finally {
      if (expectedGeneration === (generation.get(key) ?? 0)) inFlight.delete(key)
    }
  })()
  inFlight.set(key, task)
}

/** Drop a settled status so the next probe re-checks the real directory. */
export function invalidatePathAvailability(path: string): void {
  invalidateKey(keyOf(path))
}

/**
 * Drop every cached status (launcher reopen / project or worktree directory
 * change). In-flight probes from before the invalidation are ignored.
 */
export function invalidateAllPathAvailability(): void {
  const keys = new Set<string>([
    ...Object.keys(usePathAvailabilityStore.getState().statusByPath),
    ...inFlight.keys(),
    ...generation.keys()
  ])
  for (const key of keys) {
    generation.set(key, (generation.get(key) ?? 0) + 1)
  }
  inFlight.clear()
  usePathAvailabilityStore.setState({ statusByPath: {} })
}

/** Non-react check used by the placement resolver. */
export function isPathKnownMissing(path: string): boolean {
  const key = keyOf(path)
  return Boolean(key && usePathAvailabilityStore.getState().statusByPath[key] === 'missing')
}

export function isPathStatusUnknown(path: string): boolean {
  const key = keyOf(path)
  return Boolean(key && usePathAvailabilityStore.getState().statusByPath[key] === 'unknown')
}

export function _resetPathAvailabilityForTests(): void {
  inFlight.clear()
  generation.clear()
  usePathAvailabilityStore.setState({ statusByPath: {} })
}
