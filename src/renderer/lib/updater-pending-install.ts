/**
 * Small localStorage marker written right before the Windows installer is
 * launched. On the next launch the updater compares the running version with
 * the marker: if the installer never completed (UAC denied, cancelled, or
 * failed), the user gets a gentle recovery hint; if the new version is
 * running, the marker is cleared silently.
 */
export const PENDING_UPDATE_INSTALL_KEY = 'pending-update-install'

export interface PendingUpdateInstall {
  targetVersion: string
  startedAt: string
}

function installStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function recordPendingUpdateInstall(
  targetVersion: string,
  startedAt: string = new Date().toISOString()
): void {
  const storage = installStorage()
  if (!storage) return
  const normalized = targetVersion.trim()
  if (!normalized) return
  try {
    storage.setItem(
      PENDING_UPDATE_INSTALL_KEY,
      JSON.stringify({ targetVersion: normalized, startedAt } satisfies PendingUpdateInstall)
    )
  } catch {
    // Storage can be unavailable/full; the installer still works without the marker.
  }
}

export function readPendingUpdateInstall(): PendingUpdateInstall | null {
  const storage = installStorage()
  if (!storage) return null
  try {
    const raw = storage.getItem(PENDING_UPDATE_INSTALL_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PendingUpdateInstall> | null
    if (!parsed || typeof parsed.targetVersion !== 'string' || !parsed.targetVersion.trim()) {
      return null
    }
    return {
      targetVersion: parsed.targetVersion.trim(),
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : ''
    }
  } catch {
    return null
  }
}

export function clearPendingUpdateInstall(): void {
  const storage = installStorage()
  if (!storage) return
  try {
    storage.removeItem(PENDING_UPDATE_INSTALL_KEY)
  } catch {
    // Ignore storage failures.
  }
}
