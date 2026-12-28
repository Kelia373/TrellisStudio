/**
 * One Command Code sign-in request at a time, owned outside any one mounted
 * settings surface. The request is bound to the provider, the Account and a
 * fresh request id: a second click cannot pop another login entry, a timeout
 * clears the wait even if the host call is stuck, and a late reply from an
 * older request can never hijack the retry or another Account.
 */

import type { AccountListChange } from './account-list-change'
import { syncProviderAgentConfig } from './agents/provider-agent-sync'
import { notifyCommandCodeAccountListChanged } from './commandcode-account-list'
import { commandCodeAccountsApi } from './commandcode-accounts-api'

/** How often the accounts are re-read while the CLI login runs. */
export const COMMANDCODE_SIGN_IN_POLL_MS = 2000
/** Give up waiting for the browser five minutes after the request starts. */
export const COMMANDCODE_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000

export interface ActiveCommandCodeSignIn {
  requestId: number
  accountId: string
  phase: 'starting' | 'waiting' | 'api-key'
  kind: 'oauth' | 'api-key'
}

const listeners = new Set<() => void>()
let active: ActiveCommandCodeSignIn | null = null
let nextRequestId = 0
let pollTimer: ReturnType<typeof setInterval> | null = null
let deadlineTimer: ReturnType<typeof setTimeout> | null = null
let pollingRequestId: number | null = null
let apiKeyTimeoutReject: ((error: Error) => void) | null = null

function emit(): void {
  for (const listener of listeners) listener()
}

function stopTimers(): void {
  if (pollTimer) clearInterval(pollTimer)
  if (deadlineTimer) clearTimeout(deadlineTimer)
  pollTimer = null
  deadlineTimer = null
  pollingRequestId = null
}

function setActive(next: ActiveCommandCodeSignIn | null): void {
  active = next
  emit()
}

function clearActive(requestId: number): boolean {
  if (active?.requestId !== requestId) return false
  stopTimers()
  setActive(null)
  return true
}

async function poll(requestId: number): Promise<void> {
  const current = active
  if (!current || current.requestId !== requestId || current.phase !== 'waiting') return
  if (pollingRequestId === requestId) return
  pollingRequestId = requestId
  const accountId = current.accountId
  try {
    const snapshot = await commandCodeAccountsApi.list()
    const currentAfter = active
    if (!currentAfter || currentAfter.requestId !== requestId || currentAfter.phase !== 'waiting') {
      return
    }
    const signedIn = snapshot.accounts.some(
      (account) => account.id === accountId && account.signedIn === true
    )
    if (!signedIn) return
    if (!clearActive(requestId)) return
    const change: AccountListChange = { reason: 'sign-in', accountId }
    notifyCommandCodeAccountListChanged(change)
    await syncProviderAgentConfig('commandcode', { refresh: true })
  } catch {
    // The facade logs the failure. Keep polling until the request times out.
  } finally {
    if (pollingRequestId === requestId) pollingRequestId = null
  }
}

function armTimers(requestId: number): void {
  stopTimers()
  deadlineTimer = setTimeout(() => {
    clearActive(requestId)
  }, COMMANDCODE_SIGN_IN_TIMEOUT_MS)
  pollTimer = setInterval(() => {
    void poll(requestId)
  }, COMMANDCODE_SIGN_IN_POLL_MS)
}

async function runApiKeySignIn(
  accountId: string,
  apiKey: string,
  request: ActiveCommandCodeSignIn
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    apiKeyTimeoutReject = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    deadlineTimer = setTimeout(() => {
      if (active?.requestId !== request.requestId) return
      const rejectTimeout = apiKeyTimeoutReject
      apiKeyTimeoutReject = null
      deadlineTimer = null
      clearActive(request.requestId)
      rejectTimeout?.(new Error('The sign-in timed out.'))
    }, COMMANDCODE_SIGN_IN_TIMEOUT_MS)
    void Promise.resolve(commandCodeAccountsApi.startLogin(accountId, apiKey)).then(
      () => {
        if (settled) return
        settled = true
        if (deadlineTimer) {
          clearTimeout(deadlineTimer)
          deadlineTimer = null
        }
        apiKeyTimeoutReject = null
        if (active?.requestId !== request.requestId) {
          resolve()
          return
        }
        clearActive(request.requestId)
        notifyCommandCodeAccountListChanged({ reason: 'sign-in', accountId })
        void syncProviderAgentConfig('commandcode', { refresh: true }).finally(() => resolve())
      },
      (error) => {
        if (settled) return
        settled = true
        if (deadlineTimer) {
          clearTimeout(deadlineTimer)
          deadlineTimer = null
        }
        apiKeyTimeoutReject = null
        if (active?.requestId === request.requestId) clearActive(request.requestId)
        reject(error)
      }
    )
  })
}

/**
 * Start the CLI's browser OAuth login for one Account (default), or with an
 * explicit `apiKey` use the key-only host branch. A request already running is
 * left alone for OAuth (no concurrent login entries) and refused for API-key
 * submission; late replies from timed-out requests are ignored.
 */
export async function startCommandCodeSignIn(accountId: string, apiKey?: string): Promise<void> {
  const trimmedKey = apiKey?.trim()
  if (apiKey !== undefined && !trimmedKey) {
    throw new Error('Enter a Command Code API key.')
  }
  const key = trimmedKey === undefined ? undefined : trimmedKey
  if (active) {
    if (key !== undefined) throw new Error('Another Command Code sign-in is already running.')
    return
  }
  const request: ActiveCommandCodeSignIn = {
    requestId: ++nextRequestId,
    accountId,
    phase: key === undefined ? 'starting' : 'api-key',
    kind: key === undefined ? 'oauth' : 'api-key'
  }
  setActive(request)
  if (key !== undefined) {
    await runApiKeySignIn(accountId, key, request)
    return
  }
  armTimers(request.requestId)
  try {
    await commandCodeAccountsApi.startLogin(accountId)
  } catch (error) {
    if (getCommandCodeSignInSnapshot()?.requestId !== request.requestId) return
    clearActive(request.requestId)
    throw error
  }
  const current = getCommandCodeSignInSnapshot()
  if (!current || current.requestId !== request.requestId) return
  setActive({ ...current, phase: 'waiting' })
  void poll(request.requestId)
}

export function getCommandCodeSignInSnapshot(): ActiveCommandCodeSignIn | null {
  return active
}

/** Keep the folder's wait alive while at least one surface can show it. */
export function subscribeCommandCodeSignIn(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      stopTimers()
      if (active) setActive(null)
      const rejectApiKey = apiKeyTimeoutReject
      apiKeyTimeoutReject = null
      rejectApiKey?.(new Error('The sign-in was cancelled.'))
    }
  }
}

/** Test helper: forget a request left behind by a failed assertion. */
export function resetCommandCodeSignInForTesting(): void {
  stopTimers()
  active = null
  apiKeyTimeoutReject = null
  nextRequestId = 0
}
