import { useEffect, useRef, useSyncExternalStore } from 'react'
import { logFrontendError } from '@/lib/log-api'
import { cleanupTauriListener, isTauriContext } from '@/lib/tauri-runtime'
import { getCurrentWindow } from '@/lib/tauri-window'
import { visibilityApi } from '@/lib/visibility-api'
import { markVisible } from '@/lib/visibility-signal'
import { reportWindowLifecycleState, type WindowLifecycleState } from '@/lib/window-lifecycle-api'
import { HIDDEN_BUFFER_TRUNCATION_DELAY, useTerminalStore } from '@/stores/terminal-store'

export type { WindowLifecycleState }

/**
 * The app-wide window lifecycle snapshot. `focused` / `blurred` /
 * `minimized` / `hidden` are the four mutually exclusive states; the derived
 * booleans keep the two existing host contracts explicit:
 *
 * - `appVisible` (agent presence): only a visible, focused window counts.
 * - `terminalVisible` (terminal_set_visibility): visible while blurred too;
 *   only `hidden` / `minimized` pause terminal polling and PTY cleanup.
 * - `inactive`: CSS animation pause (index.css) for blurred/hidden/minimized.
 */
export interface WindowLifecycleSnapshot {
  state: WindowLifecycleState
  appVisible: boolean
  terminalVisible: boolean
  inactive: boolean
  ready: boolean
}

interface MonitorRuntime {
  windowFocused: boolean
  minimized: boolean
  querySeq: number
  cleanup: () => void
}

function documentIsHidden(): boolean {
  if (typeof document === 'undefined') return true
  return document.hidden === true || document.visibilityState === 'hidden'
}

function documentHasFocusSafe(): boolean {
  if (typeof document === 'undefined') return false
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true
}

function computeState(
  docHidden: boolean,
  focused: boolean,
  minimized: boolean
): WindowLifecycleState {
  if (minimized) return 'minimized'
  if (docHidden) return 'hidden'
  return focused ? 'focused' : 'blurred'
}

/**
 * Whether the window can paint live UI. Only `minimized` / `hidden` pause
 * heavy renderer updates (streaming panels, canvases, terminal paint); a
 * blurred but visible window keeps rendering. Shared by PaneContent and the
 * transcript flush clock so both read the same four-state lifecycle.
 */
export function windowStateAllowsRender(state: WindowLifecycleState): boolean {
  return state === 'focused' || state === 'blurred'
}

function buildSnapshot(state: WindowLifecycleState, ready: boolean): WindowLifecycleSnapshot {
  return {
    state,
    appVisible: state === 'focused',
    terminalVisible: windowStateAllowsRender(state),
    inactive: state !== 'focused',
    ready
  }
}

function computeInitialState(): WindowLifecycleState {
  return computeState(documentIsHidden(), documentHasFocusSafe(), false)
}

let snapshot: WindowLifecycleSnapshot = buildSnapshot(computeInitialState(), true)
let activeRuntime: MonitorRuntime | null = null
const listeners = new Set<() => void>()

function syncDocumentAttributes(next: WindowLifecycleSnapshot): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (!root) return
  root.dataset.windowState = next.state
  if (next.state !== 'focused') root.dataset.appInactive = 'true'
  else root.removeAttribute('data-app-inactive')
}

function notifyListeners(): void {
  for (const listener of [...listeners]) listener()
}

function publish(state: WindowLifecycleState, ready: boolean): void {
  if (snapshot.state === state && snapshot.ready === ready) return
  snapshot = buildSnapshot(state, ready)
  syncDocumentAttributes(snapshot)
  notifyListeners()
}

function publishFromRuntime(runtime: MonitorRuntime, ready: boolean): void {
  const state = computeState(documentIsHidden(), runtime.windowFocused, runtime.minimized)
  publish(state, ready)
}

function startMonitor(): void {
  if (activeRuntime) return
  const tauri = isTauriContext()
  const runtime: MonitorRuntime = {
    windowFocused: documentHasFocusSafe(),
    minimized: false,
    querySeq: 0,
    cleanup: () => {}
  }
  activeRuntime = runtime
  const initialState = computeState(documentIsHidden(), runtime.windowFocused, false)
  const ready = !tauri
  snapshot = buildSnapshot(initialState, ready)
  syncDocumentAttributes(snapshot)

  let focusUnlisten: Promise<() => void> | undefined

  const refreshMinimized = async (): Promise<void> => {
    if (activeRuntime !== runtime) return
    const seq = ++runtime.querySeq
    let minimized: boolean | null = null
    try {
      minimized = Boolean(await getCurrentWindow().isMinimized())
    } catch {
      // Unsupported/absent window API: fall back to DOM visibility only.
      minimized = runtime.minimized
    }
    if (activeRuntime !== runtime || seq !== runtime.querySeq) return
    if (minimized !== null) runtime.minimized = minimized
    publishFromRuntime(runtime, true)
  }

  const handleDomEvent = (focusedOverride?: boolean): void => {
    if (activeRuntime !== runtime) return
    if (focusedOverride !== undefined) {
      runtime.windowFocused = focusedOverride
    } else if (documentIsHidden()) {
      runtime.windowFocused = false
    } else {
      runtime.windowFocused = documentHasFocusSafe()
    }
    if (!tauri) {
      publishFromRuntime(runtime, true)
      return
    }
    // Reflect DOM state immediately, then refine hidden <-> minimized with the
    // real Tauri window state. Both inactive states share the same backend
    // low-memory timer, so this transient refinement never resets the timer.
    publishFromRuntime(runtime, true)
    void refreshMinimized()
  }

  const handleVisibilityChange = (): void => handleDomEvent()
  const handleFocus = (): void => handleDomEvent(true)
  const handleBlur = (): void => handleDomEvent(false)

  document.addEventListener('visibilitychange', handleVisibilityChange)
  window.addEventListener('focus', handleFocus)
  window.addEventListener('blur', handleBlur)

  if (tauri) {
    try {
      focusUnlisten = getCurrentWindow().onFocusChanged(({ payload }) => {
        handleDomEvent(payload)
      })
      if (focusUnlisten && typeof focusUnlisten.catch === 'function') {
        void focusUnlisten.catch((error: unknown) => {
          void logFrontendError({
            level: 'warn',
            message: `[window-focus] focus listener failed: ${error instanceof Error ? error.message : String(error)}`,
            source: 'window-focus-api'
          })
        })
      }
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        message: `[window-focus] focus listener unavailable: ${error instanceof Error ? error.message : String(error)}`,
        source: 'window-focus-api'
      })
    }
    // Resolve the real initial minimized state before side effects broadcast.
    void refreshMinimized()
  }

  runtime.cleanup = () => {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    window.removeEventListener('focus', handleFocus)
    window.removeEventListener('blur', handleBlur)
    cleanupTauriListener(focusUnlisten)
    focusUnlisten = undefined
  }
}

function stopMonitor(): void {
  const runtime = activeRuntime
  if (!runtime) return
  activeRuntime = null
  runtime.cleanup()
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    root?.removeAttribute('data-app-inactive')
    root?.removeAttribute('data-window-state')
  }
  snapshot = buildSnapshot(computeInitialState(), !isTauriContext())
}

export function getWindowLifecycleSnapshot(): WindowLifecycleSnapshot {
  return snapshot
}

export function subscribeWindowLifecycle(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) startMonitor()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) stopMonitor()
  }
}

/** Four-state window lifecycle selector for any renderer consumer. */
export function useWindowLifecycleState(): WindowLifecycleState {
  return useSyncExternalStore(
    subscribeWindowLifecycle,
    () => snapshot.state,
    () => snapshot.state
  )
}

export function useWindowLifecycleSnapshot(): WindowLifecycleSnapshot {
  return useSyncExternalStore(
    subscribeWindowLifecycle,
    getWindowLifecycleSnapshot,
    getWindowLifecycleSnapshot
  )
}

function debugLogMemoryStats(): void {
  if (!import.meta.env.DEV) return

  const store = useTerminalStore.getState()
  const terminals = store.terminals
  if (!terminals || terminals.length === 0) return

  let totalTranscriptChars = 0
  let totalDetachedChars = 0
  let totalScrollbackLines = 0

  for (const t of terminals) {
    totalTranscriptChars += t.transcript?.length ?? 0
    totalDetachedChars += t.detachedOutput?.length ?? 0
    totalScrollbackLines += t.pendingScrollback?.length ?? 0
  }

  console.debug(
    `[MemTrack] terminals=${terminals.length} ` +
      `transcript=${(totalTranscriptChars / 1024).toFixed(0)}KB ` +
      `detachedOutput=${(totalDetachedChars / 1024).toFixed(0)}KB ` +
      `scrollbackLines=${totalScrollbackLines}`
  )
}

function applyAppHiddenState(isVisible: boolean): void {
  // Signal the visibility gate so terminal restore and other spawn-sensitive
  // hooks can proceed. In production builds the Tauri window starts with
  // `visible: false`; this fires once `showWindow()` resolves and the first
  // visibility sync determines the window is shown.
  if (isVisible) {
    markVisible()
  }

  const store = useTerminalStore.getState()
  store.setAppHidden(!isVisible)

  if (import.meta.env.DEV) {
    console.debug(
      `[Visibility] App ${isVisible ? 'visible' : 'hidden'} — logging memory stats before transition`
    )
    debugLogMemoryStats()
  }

  // NOTE: Do NOT call truncateHiddenTerminalBuffers() here — the
  // eligibility check requires appHiddenSince to be older than
  // HIDDEN_BUFFER_TRUNCATION_DELAY, so an immediate call is always
  // a no-op. Actual truncation happens in scheduleHiddenMaintenance().
}

/**
 * Sole window-state driver for the app roots. Tracks the four-state lifecycle
 * through `use-visibility-state`'s shared monitor (DOM visibility + focus and
 * Tauri `isMinimized` / `onFocusChanged`), then applies the host contracts:
 * terminal visibility broadcast / hidden maintenance and the desktop
 * low-memory lifecycle report.
 */
export function useVisibilityState(): WindowLifecycleState {
  const current = useWindowLifecycleSnapshot()
  const isBroadcastingRef = useRef(false)
  const pendingVisibilityRef = useRef<boolean | null>(null)
  const lastAppliedVisibilityRef = useRef<boolean | null>(null)
  const hiddenMaintenanceTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hiddenMaintenanceIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const lastReportedLifecycleRef = useRef<WindowLifecycleState | null>(null)

  useEffect(() => {
    const clearHiddenMaintenance = (): void => {
      if (hiddenMaintenanceTimeoutRef.current) {
        clearTimeout(hiddenMaintenanceTimeoutRef.current)
        hiddenMaintenanceTimeoutRef.current = null
      }
      if (hiddenMaintenanceIntervalRef.current) {
        clearInterval(hiddenMaintenanceIntervalRef.current)
        hiddenMaintenanceIntervalRef.current = null
      }
    }

    const scheduleHiddenMaintenance = (): void => {
      if (hiddenMaintenanceTimeoutRef.current || hiddenMaintenanceIntervalRef.current) {
        return
      }

      hiddenMaintenanceTimeoutRef.current = setTimeout(() => {
        useTerminalStore.getState().truncateHiddenTerminalBuffers()
        hiddenMaintenanceTimeoutRef.current = null
        hiddenMaintenanceIntervalRef.current = setInterval(() => {
          useTerminalStore.getState().truncateHiddenTerminalBuffers()
        }, HIDDEN_BUFFER_TRUNCATION_DELAY)
      }, HIDDEN_BUFFER_TRUNCATION_DELAY)
    }

    const broadcastVisibility = (isVisible: boolean): void => {
      if (isBroadcastingRef.current) {
        pendingVisibilityRef.current = isVisible
        return
      }

      isBroadcastingRef.current = true
      visibilityApi
        .setVisibilityState(isVisible)
        .catch((err) => {
          console.warn('[Visibility] Failed to broadcast visibility state:', err)
        })
        .finally(() => {
          isBroadcastingRef.current = false

          if (pendingVisibilityRef.current === null || pendingVisibilityRef.current === isVisible) {
            pendingVisibilityRef.current = null
            return
          }

          const pendingVisibility = pendingVisibilityRef.current
          pendingVisibilityRef.current = null
          broadcastVisibility(pendingVisibility)
        })
    }

    // Apply the current snapshot synchronously from the monitor notification
    // (not only from a React commit): DOM events must broadcast terminal
    // visibility and schedule maintenance before the next paint.
    const applySnapshot = (next: WindowLifecycleSnapshot): void => {
      if (!next.ready) return

      if (lastReportedLifecycleRef.current !== next.state) {
        lastReportedLifecycleRef.current = next.state
        if (import.meta.env.DEV) {
          console.debug('[Visibility] Window lifecycle state:', next.state)
        }
        void reportWindowLifecycleState(next.state)
      }

      const isVisible = next.terminalVisible
      if (lastAppliedVisibilityRef.current === isVisible) return
      lastAppliedVisibilityRef.current = isVisible
      applyAppHiddenState(isVisible)

      if (isVisible) {
        clearHiddenMaintenance()
      } else {
        scheduleHiddenMaintenance()
      }

      broadcastVisibility(isVisible)
    }

    applySnapshot(getWindowLifecycleSnapshot())
    const unsubscribe = subscribeWindowLifecycle(() => {
      applySnapshot(getWindowLifecycleSnapshot())
    })

    return () => {
      unsubscribe()
      clearHiddenMaintenance()
    }
  }, [])

  return current.state
}
