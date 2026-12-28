import { type ButtonHTMLAttributes, forwardRef } from 'react'
import { Pin } from '@/components/icons'
import type { AccountTone } from '@/components/settings/provider/account-status'
import { StatusDot } from '@/components/settings/provider/account-status'
import { Spinner } from '@/components/ui/spinner'
import type { UsageTone } from '@/lib/claude-usage-format'
import { cn } from '@/lib/utils'

const TONE_TEXT: Record<UsageTone, string> = {
  normal: 'text-secondary-foreground',
  warning: 'text-warning',
  critical: 'text-destructive'
}

/** One short quota reading on an account chip, e.g. `5h 2%` or `82%`. */
export interface AccountChipSegment {
  /** Short window label (`5h`, `Wk`, …); omitted for a bare percentage. */
  short?: string
  percent: number
  tone: UsageTone
}

export interface AccountChipButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'aria-label'> {
  /** Stable test hook for provider-specific assertions. */
  testId?: string
  ariaLabel: string
  name: string
  segments: readonly AccountChipSegment[]
  /** Status dot tone (readiness or the tightest quota's tone). */
  dotTone: AccountTone
  switching?: boolean
  pinned?: boolean
  pinnedLabel?: string
}

/**
 * The one visual template every composer account/quota chip uses: status dot,
 * a width-capped truncating account name, and short one-line quota readings.
 * The name may shorten on a narrow composer; nothing wraps or overlaps.
 */
export const AccountChipButton = forwardRef<HTMLButtonElement, AccountChipButtonProps>(
  function AccountChipButton(
    {
      testId,
      ariaLabel,
      name,
      segments,
      dotTone,
      switching = false,
      pinned = false,
      pinnedLabel,
      ...rest
    },
    ref
  ): React.JSX.Element {
    return (
      <button
        {...rest}
        ref={ref}
        type="button"
        disabled={switching}
        aria-busy={switching}
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn(
          'relative flex h-8 min-w-0 max-w-full shrink-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-md px-1.5 text-2xs text-muted-foreground transition-colors ease-out',
          "after:absolute after:-inset-1 after:content-['']",
          'hover:text-foreground data-[state=open]:text-foreground disabled:opacity-60'
        )}
      >
        {switching ? <Spinner size={10} decorative /> : <StatusDot tone={dotTone} />}
        <span className="min-w-0 max-w-[140px] truncate">{name}</span>
        {pinned && (
          <Pin
            size={11}
            className="shrink-0 text-muted-foreground"
            aria-label={pinnedLabel}
            aria-hidden={pinnedLabel ? undefined : true}
          />
        )}
        {segments.map((segment, index) => (
          <span
            key={segment.short ?? `usage-${segment.percent}`}
            className="flex max-w-[96px] shrink-0 items-center gap-1 truncate whitespace-nowrap tabular-nums"
          >
            {index > 0 && (
              <span aria-hidden className="shrink-0">
                ·
              </span>
            )}
            <span className={cn('min-w-0 truncate', TONE_TEXT[segment.tone])}>
              {segment.short ? `${segment.short} ` : ''}
              {segment.percent}%
            </span>
          </span>
        ))}
      </button>
    )
  }
)
