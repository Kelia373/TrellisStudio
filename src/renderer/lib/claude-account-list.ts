import type { AccountListChange } from './account-list-change'

const listeners = new Set<(change?: AccountListChange) => void>()

/** Refresh every mounted Claude account list after a store change. */
export function subscribeClaudeAccountList(
  listener: (change?: AccountListChange) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyClaudeAccountListChanged(change: AccountListChange = {}): void {
  for (const listener of listeners) listener(change)
}
