/**
 * Desktop notification click listener.
 *
 * Mounted once by the desktop root (`TauriApp`). Windows main emits
 * `notification-clicked` with `{ target }` for a body click on a targeted
 * notification; other platforms and the web root keep their existing click
 * behavior and never register this listener.
 */
import { useEffect } from 'react'
import { logFrontendError } from '@/lib/log-api'
import { createNotificationClickRouter } from '@/lib/notification-click-router'
import { isWindows } from '@/lib/platform'
import { listen, type UnlistenFn } from '@/lib/tauri-event'
import { isTauriContext } from '@/lib/tauri-runtime'

const SOURCE = 'useNotificationClickRouter'

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extractTarget(event: unknown): unknown {
  if (!event || typeof event !== 'object') return undefined
  const payload = 'payload' in event ? (event as { payload?: unknown }).payload : event
  if (!payload || typeof payload !== 'object') return undefined
  return 'target' in payload ? (payload as { target?: unknown }).target : undefined
}

export function useNotificationClickRouter(): void {
  useEffect(() => {
    if (!isTauriContext() || !isWindows) return
    const router = createNotificationClickRouter()
    let unlisten: UnlistenFn | undefined
    let disposed = false

    const subscribe = listen<unknown>('notification-clicked', (event) => {
      if (disposed) return
      void router.handle(extractTarget(event)).catch((error: unknown) => {
        void logFrontendError({
          level: 'warn',
          source: SOURCE,
          message: describeError(error)
        })
      })
    })

    subscribe
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlisten = fn
        }
      })
      .catch((error) => {
        void logFrontendError({
          level: 'warn',
          source: SOURCE,
          message: `Failed to register notification click listener: ${describeError(error)}`
        })
      })

    return () => {
      disposed = true
      router.dispose()
      unlisten?.()
    }
  }, [])
}
