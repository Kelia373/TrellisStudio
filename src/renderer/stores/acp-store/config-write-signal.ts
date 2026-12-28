/**
 * Idle/failure signal for the ACP config write coordinator.
 *
 * Kept dependency-free so the app-close flow can wait for config writes without
 * importing the full ACP store graph.
 */
let busy = false
let failureVersion = 0
let lastFailure: unknown = null
const idleWaiters = new Set<() => void>()

export function markConfigWritesBusy(): void {
  busy = true
}

export function markConfigWritesIdle(): void {
  busy = false
  for (const resolve of [...idleWaiters]) resolve()
  idleWaiters.clear()
}

export function reportConfigWriteFailure(error: unknown): void {
  failureVersion += 1
  lastFailure = error
}

export function isConfigWriteQueueIdle(): boolean {
  return !busy
}

export function waitForConfigWritesIdle(): Promise<void> {
  if (!busy) return Promise.resolve()
  return new Promise((resolve) => {
    idleWaiters.add(resolve)
  })
}

export function captureConfigWriteFailureVersion(): number {
  return failureVersion
}

/**
 * Wait for every currently queued and newly enqueued config write to settle.
 * Rejects if any config write fails during the wait; re-checks idle after each
 * wakeup so a write enqueued in the same microtask batch is still included.
 */
export async function flushAgentConfigWritesForClose(
  failureBaseline = failureVersion
): Promise<void> {
  for (;;) {
    await waitForConfigWritesIdle()
    if (!isConfigWriteQueueIdle()) continue
    if (failureVersion !== failureBaseline) {
      throw lastFailure instanceof Error
        ? lastFailure
        : new Error('Failed to persist agent configuration')
    }
    return
  }
}
