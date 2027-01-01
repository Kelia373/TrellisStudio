import { useEffect, useState } from 'react'
import { useNotificationClickRouter } from '@/hooks/use-notification-click-router'
import { usePreventDevToolsShortcuts } from '@/hooks/use-prevent-devtools-shortcuts'
import { useWindowState } from '@/hooks/use-window-state'
import { logFrontendError } from '@/lib/log-api'
import { initNotificationPermissions } from '@/lib/tauri-notification-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { getCurrentWindow } from '@/lib/tauri-window'
import { AppShell } from './shell/AppShell'
import { createAppRouter } from './shell/app-router'

// Desktop-only host effects injected into the shared shell. Web mounts its
// own set in App.tsx.
function TauriHostEffects(): null {
  // Windows desktop: resolve notification-clicked targets against live stores.
  useNotificationClickRouter()
  // Block devtools/view-source shortcuts in production on desktop only.
  usePreventDevToolsShortcuts()
  // Initialize desktop notification permissions once at app startup so the
  // OS permission prompt appears early, not on first terminal exit.
  useEffect(() => {
    initNotificationPermissions()
  }, [])
  return null
}

const router = createAppRouter()

export default function TauriApp(): React.JSX.Element {
  const isWindowStateReady = useWindowState()
  // Mount the heavy effects subtree (40+ hooks that fire IPC) only after the
  // hidden window has actually been shown. Child effects run before the
  // parent's effect, so mounting them alongside the hidden window would queue
  // their IPC ahead of `show()` and keep the window invisible for seconds.
  const [appEffectsReady, setAppEffectsReady] = useState(false)

  useEffect(() => {
    if (!isWindowStateReady) return
    let cancelled = false

    // Show window immediately after the geometry restore is ready (only in
    // Tauri context), then release the shared effects.
    const showWindow = async () => {
      if (!isTauriContext()) {
        if (!cancelled) setAppEffectsReady(true)
        return
      }
      try {
        await getCurrentWindow().show()
      } catch (err) {
        console.error('Failed to show window:', err)
        void logFrontendError({
          level: 'error',
          source: 'TauriApp.showWindow',
          message: `Failed to show window: ${err instanceof Error ? err.message : String(err)}`
        })
      } finally {
        if (!cancelled) setAppEffectsReady(true)
      }
    }

    void showWindow()
    return () => {
      cancelled = true
    }
  }, [isWindowStateReady])

  return (
    <AppShell
      router={router}
      whatsNewEnabled
      effectsReady={appEffectsReady}
      hostEffects={<TauriHostEffects />}
    />
  )
}
