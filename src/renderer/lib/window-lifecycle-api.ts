/**
 * Desktop host lifecycle reporter (Item #266).
 *
 * `use-visibility-state.ts` is the single renderer source of the four-state
 * window lifecycle. This adapter forwards each settled state to the Tauri
 * host, which owns the 30-second WebView2 `MemoryUsageTargetLevel.Low`
 * scheduling. Non-Tauri (web) builds are a safe no-op; a failed/unsupported
 * invoke is swallowed so window visibility never throws or blocks rendering.
 */

import type { IpcResult } from '@shared/types/ipc.types'
import { invokeIpc } from './ipc/tauri'
import { isTauriContext } from './tauri-runtime'

export type WindowLifecycleState = 'focused' | 'blurred' | 'minimized' | 'hidden'

export const WINDOW_SET_LIFECYCLE_STATE = 'window_set_lifecycle_state'

export async function reportWindowLifecycleState(
  state: WindowLifecycleState
): Promise<IpcResult<void>> {
  if (!isTauriContext()) {
    return { success: true, data: undefined }
  }
  const result = await invokeIpc<void>(WINDOW_SET_LIFECYCLE_STATE, { state })
  if (!result.success && import.meta.env.DEV) {
    console.debug('[WindowLifecycle] Host lifecycle report failed:', result.error)
  }
  return result
}
