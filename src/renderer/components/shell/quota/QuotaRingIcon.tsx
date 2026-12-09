import type { UsageTone } from '@/lib/claude-usage-format'
import { cn } from '@/lib/utils'

const RING_STROKE: Record<UsageTone | 'muted', string> = {
  normal: 'stroke-primary-fill',
  warning: 'stroke-warning',
  critical: 'stroke-destructive',
  muted: 'stroke-muted-foreground/60'
}

const RADIUS = 5.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/**
 * 14px circular quota gauge for the Rail footer trigger. Draws a subtle track
 * and a semantic arc proportional to `percent` (0–100), or a quiet muted ring
 * when no provider usage has been loaded yet.
 */
export function QuotaRingIcon({
  percent,
  tone,
  size = 14,
  className
}: {
  percent: number | null
  tone: UsageTone | 'muted'
  size?: number
  className?: string
}): React.JSX.Element {
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent))
  const visible = percent !== null && clamped > 0 ? Math.max(6, clamped) : 0
  const dashOffset = CIRCUMFERENCE * (1 - visible / 100)

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      className={cn('shrink-0 -rotate-90', className)}
    >
      <circle cx="7" cy="7" r={RADIUS} strokeWidth="1.75" className="stroke-foreground/15" />
      {percent !== null && visible > 0 && (
        <circle
          cx="7"
          cy="7"
          r={RADIUS}
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          className={cn(
            'transition-[stroke-dashoffset,stroke] duration-200 ease-out motion-reduce:transition-none',
            RING_STROKE[tone]
          )}
        />
      )}
    </svg>
  )
}
