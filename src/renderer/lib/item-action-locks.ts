import { useSyncExternalStore } from 'react'

/**
 * Module-level in-flight item action locks. Bot Home and Group Home can
 * unmount/remount independently (group Home is keyed by groupId, Home can be
 * closed and reopened, and the same item can be answered from either panel),
 * so duplicate-submit protection must outlive component state and be keyed by
 * the owned item (`botSlug` + `itemId`) rather than the mounted panel.
 */
const locks = new Map<string, symbol>()
let snapshot: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()

export function itemActionLockKey(botSlug: string, itemId: string): string {
  return `${botSlug}\u0000${itemId}`
}

function emit(): void {
  snapshot = new Set(locks.keys())
  for (const listener of listeners) listener()
}

export function acquireItemActionLock(botSlug: string, itemId: string): symbol | null {
  const key = itemActionLockKey(botSlug, itemId)
  if (locks.has(key)) return null
  const token = Symbol(key)
  locks.set(key, token)
  emit()
  return token
}

export function releaseItemActionLock(botSlug: string, itemId: string, token: symbol): void {
  const key = itemActionLockKey(botSlug, itemId)
  if (locks.get(key) !== token) return
  locks.delete(key)
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): ReadonlySet<string> {
  return snapshot
}

/** Current in-flight item lock keys; re-renders when any lock changes. */
export function useItemActionLocks(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Test-only cleanup so lock state never leaks between test cases. */
export function resetItemActionLocks(): void {
  if (locks.size === 0) return
  locks.clear()
  emit()
}
