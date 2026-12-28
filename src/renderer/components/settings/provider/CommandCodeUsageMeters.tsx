import type { CommandCodeUsageWindow } from '@shared/types/commandcode-accounts.types'
import { commandCodeBarWindow, commandCodeWindowLabel } from '@/lib/commandcode-usage-format'
import { ProviderUsageMeters, type ProviderUsageMeterWindow } from './ProviderUsageMeters'

/** Credit window bars for one Command Code Account. */
export function CommandCodeUsageMeters({
  windows
}: {
  windows: readonly CommandCodeUsageWindow[]
}): React.JSX.Element | null {
  return (
    <ProviderUsageMeters
      windows={windows.map(
        (window, index): ProviderUsageMeterWindow => ({
          id: `${window.kind}:${index}`,
          label: commandCodeWindowLabel(window),
          percent: window.percent,
          resetsAt: window.resetsAt,
          barWindow: commandCodeBarWindow(window)
        })
      )}
    />
  )
}
