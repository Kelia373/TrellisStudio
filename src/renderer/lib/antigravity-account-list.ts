import type { AccountListChange } from './account-list-change'

const listeners = new Set<(change?: AccountListChange) => void>()

/** Refresh every mounted Antigravity account list after a store change. */
export function subscribeAntigravityAccountList(
  listener: (change?: AccountListChange) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyAntigravityAccountListChanged(change: AccountListChange = {}): void {
  for (const listener of listeners) listener(change)
}
