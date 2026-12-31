/**
 * Window-focus facade. Desktop (Tauri) reports the native window gaining focus;
 * the web client (browser tab, remote/phone) reports the document becoming
 * visible. Callers get one transport-neutral "the user came back" signal and
 * never touch `@tauri-apps/api/window` or `visibilitychange` directly.
 *
 * Item #266: this is now a thin subscriber over the single window lifecycle
 * source in `use-visibility-state.ts`; it no longer registers its own
 * duplicate Tauri/DOM listeners.
 */

import {
  getWindowLifecycleSnapshot,
  subscribeWindowLifecycle,
  type WindowLifecycleState
} from '@/hooks/use-visibility-state'

function isHiddenState(state: WindowLifecycleState): boolean {
  return state === 'hidden' || state === 'minimized'
}

/**
 * Calls `callback` each time the app window regains focus (desktop) or the
 * document becomes visible (web). Returns an idempotent unsubscribe function.
 */
export function onWindowFocus(callback: () => void): () => void {
  let previous = getWindowLifecycleSnapshot().state
  return subscribeWindowLifecycle(() => {
    const next = getWindowLifecycleSnapshot().state
    if (next === previous) return
    const wasHidden = isHiddenState(previous)
    previous = next
    if (next === 'focused' || (next === 'blurred' && wasHidden)) callback()
  })
}
