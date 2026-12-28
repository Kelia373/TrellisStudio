import { useEffect } from 'react'
import { startBotWatchSync } from '@/lib/bot-watch-sync'
import { initAcpEventListeners } from '@/stores/acp-store'
import { startStartupBotPrewarm } from '@/stores/bot-workspace-store'

/**
 * Wire the ACP store to backend events exactly once for the app lifetime.
 * Transport-agnostic (Story 1.6): Tauri IPC on desktop, WS on web — both go
 * through `acpApi.onEvent` / `getAcpTransport().onEvent`.
 */
export function useAcpListeners(): void {
  useEffect(() => {
    const teardown = initAcpEventListeners()
    const stopBotsWatch = startBotWatchSync()
    const stopStartupPrewarm = startStartupBotPrewarm()
    return () => {
      stopStartupPrewarm()
      stopBotsWatch()
      teardown()
    }
  }, [])
}
