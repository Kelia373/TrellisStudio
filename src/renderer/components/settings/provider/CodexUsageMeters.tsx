import type { CodexUsageWindow } from '@shared/types/codex-accounts.types'
import { codexBarWindow, codexWindowLabel } from '@/lib/codex-usage-format'
import { ProviderUsageMeters, type ProviderUsageMeterWindow } from './ProviderUsageMeters'

/** 5-hour and weekly bars for one Codex Account. */
export function CodexUsageMeters({
  windows
}: {
  windows: readonly CodexUsageWindow[]
}): React.JSX.Element | null {
  return (
    <ProviderUsageMeters
      windows={windows.map(
        (window): ProviderUsageMeterWindow => ({
          id: window.kind,
          label: codexWindowLabel(window),
          percent: window.percent,
          resetsAt: window.resetsAt,
          barWindow: codexBarWindow(window)
        })
      )}
    />
  )
}
