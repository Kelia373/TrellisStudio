import type { ClaudeUsageWindow } from '@shared/types/claude-accounts.types'
import { formatUsageReset, usageTone } from '@/lib/claude-usage-format'
import { cn } from '@/lib/utils'
import { PERCENT_TEXT, UsageBar } from './account-status'

export interface ProviderUsageMeterWindow {
  id: string
  label: string
  percent: number
  resetsAt: string | null
  /** Shape the shared UsageBar accepts. */
  barWindow: ClaudeUsageWindow
}

function valueText(window: ProviderUsageMeterWindow): string {
  const reset = formatUsageReset(window.resetsAt)
  return reset
    ? `${Math.round(window.percent)}% used, ${reset}`
    : `${Math.round(window.percent)}% used`
}

/** Usage bars shared by Codex, Antigravity and Command Code account rows. */
export function ProviderUsageMeters({
  windows
}: {
  windows: readonly ProviderUsageMeterWindow[]
}): React.JSX.Element | null {
  if (windows.length === 0) return null
  return (
    <div className="flex flex-col gap-2">
      {windows.map((window) => {
        const reset = formatUsageReset(window.resetsAt)
        const tone = usageTone(window.percent)
        const titleText = tone === 'critical' ? `${window.label} limit reached` : window.label
        return (
          <div key={window.id} className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 items-baseline gap-2 text-xs leading-4">
              <span
                title={titleText}
                className={cn(
                  'min-w-0 truncate font-medium',
                  tone === 'critical' ? 'text-destructive' : 'text-secondary-foreground'
                )}
              >
                {titleText}
              </span>
              <span className={cn('ml-auto shrink-0 font-medium tabular-nums', PERCENT_TEXT[tone])}>
                {Math.round(window.percent)}%
              </span>
              {reset && (
                <span className="shrink-0 whitespace-nowrap text-muted-foreground">{reset}</span>
              )}
            </div>
            <UsageBar
              window={window.barWindow}
              label={`${window.label} usage`}
              valueText={valueText(window)}
            />
          </div>
        )
      })}
    </div>
  )
}
