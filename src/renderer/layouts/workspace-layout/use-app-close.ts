import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { flushEditorPersistence } from '@/hooks/editor-persistence/flush-scheduler'
import { saveTerminalLayout } from '@/hooks/useTerminalAutoSave'
import { flushSessionHistory, waitForPendingSessionIndexWrite } from '@/lib/acp-history-persistence'
import { persistenceApi, windowApi } from '@/lib/api'
import { unmountCanvases } from '@/lib/canvas-unmount-flow'
import { CLOSE_WRITE_TIMEOUT_MS, runCloseWriters } from '@/lib/close-flush'
import { cancelAllAutoSaves } from '@/lib/editor-auto-save'
import { logFrontendError } from '@/lib/log-api'
import { listen, type UnlistenFn } from '@/lib/tauri-event'
import { isTauriContext } from '@/lib/tauri-runtime'
import { getCurrentWindow } from '@/lib/tauri-window'
import {
  captureConfigWriteFailureVersion,
  flushAgentConfigWritesForClose,
  isConfigWriteQueueIdle
} from '@/stores/acp-store/config-write-signal'
import { useEditorStore } from '@/stores/editor-store'
import { useProjectStore } from '@/stores/project-store'

const APP_CLOSE_EDITOR_FLUSH_ERROR_MESSAGE =
  'Unsaved editor changes could not be captured yet. The app is still open; try closing again.'
const APP_CLOSE_CONFIG_FLUSH_ERROR_MESSAGE =
  'Agent configuration changes could not be saved, so the previous configuration was restored. Re-save your configuration changes, then try closing again.'
const APP_CLOSE_CONFIG_FLUSH_TIMEOUT_MESSAGE =
  'Agent configuration changes took too long to save. The app is still open; check your changes and try closing again.'
const CONFIG_FLUSH_TIMEOUT_ERROR_NAME = 'AppCloseConfigFlushTimeoutError'

/**
 * Promise.allSettled only handles rejections, not a synchronous throw while
 * evaluating its arguments. Normalize both into the same settled result so a
 * throwing flush cannot bypass the waits that follow it.
 */
function settleCloseFlush<T>(invoke: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(invoke())
  } catch (error) {
    return Promise.reject(error)
  }
}

function createConfigFlushDeadline(): { promise: Promise<never>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Agent configuration flush timed out before close')
      error.name = CONFIG_FLUSH_TIMEOUT_ERROR_NAME
      reject(error)
    }, CLOSE_WRITE_TIMEOUT_MS)
  })
  return {
    promise,
    clear: () => {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/**
 * A tray/menu Quit request can arrive while the main window is hidden or
 * minimized. Reveal it before the unsaved-files prompt so the user can answer
 * Cancel / Don't Save / Save All instead of an invisible modal blocking exit.
 */
async function revealAppClosePrompt(): Promise<void> {
  if (!isTauriContext()) return
  const window = getCurrentWindow()
  try {
    await window.show()
    await window.unminimize()
    await window.setFocus()
  } catch (error) {
    void logFrontendError({
      source: 'use-app-close',
      message: `Failed to reveal the window for the unsaved-files prompt: ${error instanceof Error ? error.message : String(error)}`
    })
  }
}

/** App-close interception: unsaved-files dialog state, canvas unmount,
 * persistence flush, tray quit. */
export function useAppClose() {
  const [isAppCloseDialogOpen, setIsAppCloseDialogOpen] = useState(false)
  const [appCloseDirtyCount, setAppCloseDirtyCount] = useState(0)
  const closeInFlightRef = useRef(false)
  const destroyRequestedRef = useRef(false)

  const closeAppWithPersistenceFlush = useCallback(
    async (options?: { discardEditorDrafts?: boolean; restoreDialogOnFailure?: boolean }) => {
      if (closeInFlightRef.current || destroyRequestedRef.current) return
      closeInFlightRef.current = true
      try {
        const failureBaseline = captureConfigWriteFailureVersion()
        // Canvases save through their editors before anything shuts down (AD-31);
        // a canvas the user keeps editing cancels the quit.
        setIsAppCloseDialogOpen(false)
        if (!(await unmountCanvases())) {
          windowApi.respondToClose('cancel')
          return
        }
        // Persist the CURRENT editor/workspace state now (this also cancels
        // the 500 ms coalescing timer). "Don't Save" persists clean records
        // without draft content so discarded edits never resurrect. A failed
        // normal flush must stop the close: destroying the window would lose the
        // live draft that could not be captured. Keep the app open, surface a
        // visible retryable error, and reopen the unsaved-files dialog so the
        // user can retry Save All or choose Don't Save.
        try {
          await flushEditorPersistence(
            options?.discardEditorDrafts ? { discardDrafts: true } : undefined
          )
        } catch (error) {
          console.error('Failed to persist editor state before close:', error)
          windowApi.respondToClose('cancel')
          void revealAppClosePrompt()
          toast.error(APP_CLOSE_EDITOR_FLUSH_ERROR_MESSAGE)
          const remaining = useEditorStore.getState().getDirtyFileCount()
          if (remaining > 0) setAppCloseDirtyCount(remaining)
          if (remaining > 0 || options?.restoreDialogOnFailure) {
            setIsAppCloseDialogOpen(true)
          }
          return
        }
        let shouldClose = true
        try {
          // TM-3: flush the active project's terminal layout (output/transcript)
          // and await it before the window is destroyed, so a crash/non-clean
          // close cannot lose the terminal history written after the last
          // structural change.
          const terminalLayoutFlush = settleCloseFlush(() => {
            const activeProjectId = useProjectStore.getState().activeProjectId
            return activeProjectId !== '' ? saveTerminalLayout(activeProjectId) : Promise.resolve()
          })
          const [
            pendingPersistenceResult,
            pendingSessionIndexResult,
            historyFlushResult,
            terminalLayoutFlushResult
          ] = await Promise.allSettled([
            settleCloseFlush(() => persistenceApi.flushPendingWrites()),
            settleCloseFlush(() => waitForPendingSessionIndexWrite()),
            settleCloseFlush(() => flushSessionHistory()),
            terminalLayoutFlush,
            settleCloseFlush(() => runCloseWriters())
          ])

          if (terminalLayoutFlushResult.status === 'rejected') {
            console.error(
              'Failed to flush terminal layout before close:',
              terminalLayoutFlushResult.reason
            )
          }

          // Note: waitForPendingSessionIndexWrite swallows rejections internally
          // (trackPendingIndexWrite catches and logs them), so this branch is
          // effectively dead code; kept as a defensive guard in case the
          // swallowing behavior changes.
          if (pendingSessionIndexResult.status === 'rejected') {
            console.error(
              'Failed to wait for session index persistence before close:',
              pendingSessionIndexResult.reason
            )
          }

          if (historyFlushResult.status === 'rejected') {
            console.error('Failed to flush ACP history before close:', historyFlushResult.reason)
          }

          if (pendingPersistenceResult.status === 'fulfilled') {
            if (!pendingPersistenceResult.value.success) {
              console.error(
                'Failed to flush pending persistence writes before close:',
                pendingPersistenceResult.value.error
              )
            }
          } else {
            console.error(
              'Failed to flush pending persistence writes before close:',
              pendingPersistenceResult.reason
            )
          }

          // Wait for the #142 config write queue (current and queued save /
          // delete / migration writes, including ones enqueued while the other
          // close flushes were running). A failed write or timeout keeps the
          // app open instead of destroying the window with config writes lost.
          const configDeadline = createConfigFlushDeadline()
          try {
            for (;;) {
              await Promise.race([
                flushAgentConfigWritesForClose(failureBaseline),
                configDeadline.promise
              ])
              if (isConfigWriteQueueIdle()) break
            }
          } catch (error) {
            shouldClose = false
            console.error('Failed to flush agent configurations before close:', error)
            windowApi.respondToClose('cancel')
            void revealAppClosePrompt()
            toast.error(
              error instanceof Error && error.name === CONFIG_FLUSH_TIMEOUT_ERROR_NAME
                ? APP_CLOSE_CONFIG_FLUSH_TIMEOUT_MESSAGE
                : APP_CLOSE_CONFIG_FLUSH_ERROR_MESSAGE
            )
            return
          } finally {
            configDeadline.clear()
          }
        } finally {
          if (shouldClose) {
            destroyRequestedRef.current = true
            windowApi.respondToClose('close')
            setIsAppCloseDialogOpen(false)
          }
        }
      } finally {
        closeInFlightRef.current = false
      }
    },
    []
  )

  // Intercept app close to check for unsaved files
  useEffect(() => {
    return windowApi.onCloseRequested(() => {
      const dirtyCount = useEditorStore.getState().getDirtyFileCount()
      if (dirtyCount > 0) {
        void revealAppClosePrompt()
        setAppCloseDirtyCount(dirtyCount)
        setIsAppCloseDialogOpen(true)
      } else {
        void closeAppWithPersistenceFlush()
      }

      return Promise.resolve(false)
    })
  }, [closeAppWithPersistenceFlush])

  // Tray Quit and the Windows File menu Exit item are explicit app-quit
  // requests. They reuse the renderer's existing dirty-file prompt and
  // persistence flush instead of bypassing it with a native app.exit(0).
  useEffect(() => {
    let unlisten: UnlistenFn | undefined
    let disposed = false
    listen<void>('tray:quit-requested', () => {
      const dirtyCount = useEditorStore.getState().getDirtyFileCount()
      if (dirtyCount > 0) {
        void revealAppClosePrompt()
        setAppCloseDirtyCount(dirtyCount)
        setIsAppCloseDialogOpen(true)
      } else {
        void closeAppWithPersistenceFlush()
      }
    })
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch((error) => {
        console.error('Failed to register tray quit listener:', error)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [closeAppWithPersistenceFlush])

  // App close dialog handlers
  const handleSaveAllAndClose = useCallback(async () => {
    try {
      await useEditorStore.getState().saveAllDirty()
    } catch (error) {
      console.error('Failed to save all dirty files before close:', error)
      const remaining = useEditorStore.getState().getDirtyFileCount()
      if (remaining > 0) setAppCloseDirtyCount(remaining)
      void revealAppClosePrompt()
      setIsAppCloseDialogOpen(true)
      toast.error('Some files failed to save. Please try again or discard changes.')
      return
    }
    const remaining = useEditorStore.getState().getDirtyFileCount()
    if (remaining > 0) {
      setAppCloseDirtyCount(remaining)
      void revealAppClosePrompt()
      setIsAppCloseDialogOpen(true)
      toast.error('Some files failed to save. Please try again or discard changes.')
      return
    }
    await closeAppWithPersistenceFlush({ restoreDialogOnFailure: true })
  }, [closeAppWithPersistenceFlush])

  const handleDiscardAllAndClose = useCallback(() => {
    // Don't Save is final: stop pending auto-save timers and persist clean
    // records with no draft content before flushing/closing.
    cancelAllAutoSaves()
    void closeAppWithPersistenceFlush({ discardEditorDrafts: true })
  }, [closeAppWithPersistenceFlush])

  const handleCancelAppClose = useCallback(() => {
    windowApi.respondToClose('cancel')
    setIsAppCloseDialogOpen(false)
  }, [])

  return {
    isAppCloseDialogOpen,
    appCloseDirtyCount,
    handleSaveAllAndClose,
    handleDiscardAllAndClose,
    handleCancelAppClose
  }
}
