import type { AccountListChange } from './account-list-change'

const listeners = new Set<(change?: AccountListChange) => void>()
let accountListEpoch = 0

/** Monotonic change counter for Command Code account reads/writes. */
export function commandCodeAccountListEpoch(): number {
  return accountListEpoch
}

/** Refresh every mounted Command Code account list after a store change. */
export function subscribeCommandCodeAccountList(
  listener: (change?: AccountListChange) => void
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyCommandCodeAccountListChanged(change: AccountListChange = {}): void {
  accountListEpoch += 1
  for (const listener of listeners) listener(change)
}
