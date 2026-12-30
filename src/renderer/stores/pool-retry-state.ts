/**
 * Ephemeral orchestration state for routing transient retries (Item #239).
 *
 * The host (`routing::failure`) is the single source of truth for failure
 * classification, the per-logical-turn `transient_retries` budget, cooldowns
 * and the switch decision. This module only owns the renderer's pending retry
 * timer and the logical turn id bridging an automatic retry back to its
 * original failed turn. Cancelling or deleting a chat calls
 * `cancelTransientRetry`, which immediately clears the timer so no late
 * retry can fire.
 */

interface PendingRetry {
  timer: ReturnType<typeof setTimeout>
  turnId: string | null
}

const pendingRetries = new Map<string, PendingRetry>()
const logicalTurnBySession = new Map<string, string>()
const cancelledRetries = new Set<string>()

export function rememberRoutingTurn(sessionId: string, turnId: string | null | undefined): void {
  const trimmed = turnId?.trim()
  if (trimmed) {
    logicalTurnBySession.set(sessionId, trimmed)
    cancelledRetries.delete(sessionId)
  } else {
    logicalTurnBySession.delete(sessionId)
    cancelledRetries.delete(sessionId)
  }
}

export function isRetryCancelled(sessionId: string): boolean {
  return cancelledRetries.has(sessionId)
}

export function routingTurnIdFor(sessionId: string): string | undefined {
  return logicalTurnBySession.get(sessionId)
}

export function hasPendingTransientRetry(sessionId: string): boolean {
  return pendingRetries.has(sessionId)
}

export function scheduleTransientRetry(
  sessionId: string,
  turnId: string | null | undefined,
  backoffMs: number,
  run: () => void
): boolean {
  if (pendingRetries.has(sessionId)) return false
  if (turnId?.trim()) logicalTurnBySession.set(sessionId, turnId.trim())
  const timer = setTimeout(
    () => {
      const current = pendingRetries.get(sessionId)
      if (current?.timer !== timer) return
      pendingRetries.delete(sessionId)
      run()
    },
    Math.max(0, backoffMs)
  )
  pendingRetries.set(sessionId, { timer, turnId: turnId?.trim() || null })
  return true
}

export function cancelTransientRetry(sessionId: string): void {
  const pending = pendingRetries.get(sessionId)
  if (pending) clearTimeout(pending.timer)
  pendingRetries.delete(sessionId)
  logicalTurnBySession.delete(sessionId)
  cancelledRetries.add(sessionId)
}

/** A successful turn ends the automatic retry chain. */
export function clearRoutingTurnOnSuccess(sessionId: string): void {
  if (!pendingRetries.has(sessionId)) logicalTurnBySession.delete(sessionId)
}

/** Test-only: clear timers and logical turn bookkeeping between tests. */
export function resetPoolRetryState(): void {
  for (const pending of pendingRetries.values()) clearTimeout(pending.timer)
  pendingRetries.clear()
  logicalTurnBySession.clear()
  cancelledRetries.clear()
}
