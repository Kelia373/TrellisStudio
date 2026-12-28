/**
 * One account-list refresh trigger. A successful sign-in carries the provider
 * and account whose login finished so every mounted reader refreshes identity
 * and plan usage without mixing stale replies from another request.
 */
export interface AccountListChange {
  reason?: 'sign-in'
  /** The account whose sign-in finished, when the caller knows it. */
  accountId?: string
}
