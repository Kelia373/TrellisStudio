/**
 * Tiered flush clock for the transcript coalescing buffer (Conventions ›
 * Render clocks):
 *
 * - the WATCHED session (on screen in a visible window) flushes at most every
 *   {@link WATCHED_FLUSH_MS} on `requestAnimationFrame`;
 * - every BACKGROUND session (another tab / a visible but unwatched pane)
 *   flushes on a {@link BACKGROUND_FLUSH_MS} timer;
 * - while the window is minimized/hidden (the shared `use-visibility-state`
 *   lifecycle is the sole window-state source) rAF/background UI cadence is
 *   paused and only the {@link FLUSH_BACKSTOP_MS} timer drains the buffer, so
 *   ingestion stays bounded while panels receive no live updates;
 * - the same {@link FLUSH_BACKSTOP_MS} timer also drains everything when rAF is
 *   suspended in a visible window (an occluded WebView keeps the callback armed
 *   but never fires it — without it a streaming session buffers unboundedly);
 * - approvals/questions, errors, turn completion, disconnect and window restore
 *   flush immediately through the owner's `flushNow` (see `transcript.ts`),
 *   which also cancels this clock.
 *
 * The clock owns scheduling only: what is buffered, and how a flush applies it,
 * stays with the host.
 */

import { getWindowLifecycleSnapshot } from '@/hooks/use-visibility-state'

export type FlushTier = 'watched' | 'background' | 'all'

export const WATCHED_FLUSH_MS = 30
/** Background tabs / non-watched sessions coalesce in the 500–1000 ms range. */
export const BACKGROUND_FLUSH_MS = 750
export const FLUSH_BACKSTOP_MS = 250

export interface FlushClockHost {
  /** True while `sessionId` is the session on screen. Re-evaluated at fire time. */
  isWatched: (sessionId: string) => boolean
  /** Apply and remove the buffered updates of `tier`. */
  flush: (tier: FlushTier) => void
  /** True while buffered updates of `tier` remain. */
  hasPending: (tier: FlushTier) => boolean
  /**
   * True while the window can paint live UI (focused/blurred); defaults to the
   * shared window lifecycle snapshot (`use-visibility-state.ts`). Tests may
   * supply an explicit source without touching DOM/Tauri listeners.
   */
  isWindowVisible?: () => boolean
}

export interface FlushClock {
  /** An update for `sessionId` was buffered: arm the clock for its tier. */
  note: (sessionId: string) => void
  /** Re-evaluate all armed timers after a sync flush or visibility/view change. */
  refresh: () => void
  /** Cancel every armed timer/frame (the owner is flushing synchronously). */
  cancel: () => void
  /** True while any frame or timer is armed. */
  isArmed: () => boolean
  /** Test-only: cancel everything and forget the last watched flush time. */
  resetForTesting: () => void
}

export function createFlushClock(host: FlushClockHost): FlushClock {
  let rafId: number | null = null
  let watchedTimerId: ReturnType<typeof setTimeout> | undefined
  let backgroundTimerId: ReturnType<typeof setTimeout> | undefined
  let backstopTimerId: ReturnType<typeof setTimeout> | undefined
  let lastWatchedFlushAt = Number.NEGATIVE_INFINITY

  const hasRaf = (): boolean => typeof requestAnimationFrame === 'function'
  const nowMs = (): number => performance.now()
  const isWindowVisible = (): boolean =>
    host.isWindowVisible ? host.isWindowVisible() : getWindowLifecycleSnapshot().terminalVisible

  function cancelWatched(): void {
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    clearTimeout(watchedTimerId)
    watchedTimerId = undefined
  }

  function cancelBackground(): void {
    clearTimeout(backgroundTimerId)
    backgroundTimerId = undefined
  }

  function cancelBackstop(): void {
    clearTimeout(backstopTimerId)
    backstopTimerId = undefined
  }

  function cancel(): void {
    cancelWatched()
    cancelBackground()
    cancelBackstop()
  }

  /** Re-arm whatever the buffer still needs after any flush; drop the rest. */
  function rearm(): void {
    if (!isWindowVisible()) {
      // Minimized/hidden: no rAF or background paint cadence. The 250 ms
      // backstop drains everything so the receive buffer stays bounded.
      cancelWatched()
      cancelBackground()
      if (host.hasPending('all')) armBackstop()
      else cancelBackstop()
      return
    }
    if (host.hasPending('watched')) armWatched()
    else cancelWatched()
    if (host.hasPending('background')) armBackground()
    else cancelBackground()
    // The backstop guards watched rAF only; background sessions keep their own
    // (slower) timer instead of being drained early at 250 ms.
    if (host.hasPending('watched')) armBackstop()
    else cancelBackstop()
  }

  function runFlush(tier: FlushTier): void {
    if (tier === 'all') cancel()
    else if (tier === 'watched') cancelWatched()
    else cancelBackground()
    if (tier !== 'background') lastWatchedFlushAt = nowMs()
    host.flush(tier)
    rearm()
  }

  function onFrame(): void {
    rafId = null
    if (!isWindowVisible()) {
      rearm()
      return
    }
    // ≥ 30 ms since the last watched flush, else wait for another frame.
    if (nowMs() - lastWatchedFlushAt < WATCHED_FLUSH_MS) {
      rafId = requestAnimationFrame(onFrame)
      return
    }
    runFlush('watched')
  }

  function armWatched(): void {
    if (rafId !== null || watchedTimerId !== undefined) return
    if (hasRaf()) {
      rafId = requestAnimationFrame(onFrame)
    } else {
      // No rAF (non-browser host): replicate the cadence with a timer.
      const wait = Math.max(0, lastWatchedFlushAt + WATCHED_FLUSH_MS - nowMs())
      watchedTimerId = setTimeout(() => {
        watchedTimerId = undefined
        runFlush('watched')
      }, wait)
    }
  }

  function armBackground(): void {
    if (backgroundTimerId !== undefined) return
    backgroundTimerId = setTimeout(() => {
      backgroundTimerId = undefined
      runFlush('background')
    }, BACKGROUND_FLUSH_MS)
  }

  function armBackstop(): void {
    if (backstopTimerId !== undefined) return
    backstopTimerId = setTimeout(() => {
      backstopTimerId = undefined
      runFlush('all')
    }, FLUSH_BACKSTOP_MS)
  }

  return {
    note(sessionId) {
      if (!isWindowVisible()) {
        armBackstop()
        return
      }
      if (host.isWatched(sessionId)) {
        armWatched()
        armBackstop()
      } else {
        armBackground()
      }
    },
    refresh() {
      rearm()
    },
    cancel,
    resetForTesting() {
      cancel()
      lastWatchedFlushAt = Number.NEGATIVE_INFINITY
    },
    isArmed: () =>
      rafId !== null ||
      watchedTimerId !== undefined ||
      backgroundTimerId !== undefined ||
      backstopTimerId !== undefined
  }
}
