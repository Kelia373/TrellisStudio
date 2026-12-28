import type { AntigravityUsageWindow } from '@shared/types/antigravity-accounts.types'
import { antigravityBarWindow, antigravityWindowLabel } from '@/lib/antigravity-usage-format'
import { ProviderUsageMeters, type ProviderUsageMeterWindow } from './ProviderUsageMeters'

/** One bar per model quota of an Antigravity Account, most used first. */
export function AntigravityUsageMeters({
  windows
}: {
  windows: readonly AntigravityUsageWindow[]
}): React.JSX.Element | null {
  return (
    <ProviderUsageMeters
      windows={windows.map(
        (window): ProviderUsageMeterWindow => ({
          id: window.modelId,
          label: antigravityWindowLabel(window),
          percent: window.percent,
          resetsAt: window.resetsAt,
          barWindow: antigravityBarWindow(window)
        })
      )}
    />
  )
}
