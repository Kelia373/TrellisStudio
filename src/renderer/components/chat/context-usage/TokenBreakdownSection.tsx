import { useMemo, useState } from 'react'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import type { ContextTokenBreakdown, ContextTokenSegmentKey } from '../context-usage-estimator'
import { formatTokenCount } from '../context-usage-utils'
import { formatSegmentPercent } from './formatters'

interface SegmentVisualSpec {
  label: string
  swatchClass: string
  strokeClass: string
}

/**
 * Semantic OKLCH token mapping for the 7 context token segments.
 * Hues are spaced across the OKLCH wheel (blue / purple / orange / green /
 * cyan / yellow / pink) so adjacent arcs stay distinct in both termul dark
 * and termul-light themes with zero hardcoded colors.
 */
export const TOKEN_SEGMENT_META: Record<ContextTokenSegmentKey, SegmentVisualSpec> = {
  systemAndTools: {
    label: 'System & tools',
    swatchClass: 'bg-project-blue',
    strokeClass: 'text-project-blue'
  },
  injectedContext: {
    label: 'Injected context',
    swatchClass: 'bg-project-purple',
    strokeClass: 'text-project-purple'
  },
  skills: {
    label: 'Skill injection',
    swatchClass: 'bg-project-orange',
    strokeClass: 'text-project-orange'
  },
  userMessages: {
    label: 'User messages',
    swatchClass: 'bg-project-green',
    strokeClass: 'text-project-green'
  },
  toolCalls: {
    label: 'Tool calls',
    swatchClass: 'bg-project-cyan',
    strokeClass: 'text-project-cyan'
  },
  thinking: {
    label: 'Model thinking',
    swatchClass: 'bg-project-yellow',
    strokeClass: 'text-project-yellow'
  },
  assistantReply: {
    label: 'Assistant reply',
    swatchClass: 'bg-project-pink',
    strokeClass: 'text-project-pink'
  }
}

const DONUT_SIZE = 84
const DONUT_STROKE = 7
const DONUT_RADIUS = (DONUT_SIZE - DONUT_STROKE) / 2
const DONUT_CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS
/** Crisp hairline gap between adjacent donut arcs when multiple segments are active. */
const ARC_GAP_PX = 1.5

interface DonutArc {
  key: ContextTokenSegmentKey
  strokeClass: string
  dashLength: number
  dashOffset: number
}

/**
 * Multi-segment token donut + aligned active-segment legend.
 * Renders only segments with `tokens > 0` to keep the popover calm and scannable.
 */
export function TokenBreakdownSection({
  breakdown,
  className,
  style
}: {
  breakdown: ContextTokenBreakdown
  className?: string
  style?: React.CSSProperties
}): React.JSX.Element | null {
  const t = useT()
  const [hoveredKey, setHoveredKey] = useState<ContextTokenSegmentKey | null>(null)

  const activeSegments = useMemo(
    () => breakdown.segments.filter((segment) => segment.tokens > 0),
    [breakdown.segments]
  )

  const arcs = useMemo<DonutArc[]>(() => {
    if (activeSegments.length === 0 || breakdown.totalTokens <= 0) return []
    const hasGap = activeSegments.length > 1
    let consumed = 0
    return activeSegments.map((segment) => {
      const fraction = Math.max(0, Math.min(1, segment.tokens / breakdown.totalTokens))
      const rawLength = fraction * DONUT_CIRCUMFERENCE
      const gap = hasGap && rawLength > ARC_GAP_PX * 1.6 ? ARC_GAP_PX : 0
      const dashLength = Math.max(1.5, rawLength - gap)
      const dashOffset = -consumed
      consumed += rawLength
      return {
        key: segment.key,
        strokeClass: TOKEN_SEGMENT_META[segment.key].strokeClass,
        dashLength,
        dashOffset
      }
    })
  }, [activeSegments, breakdown.totalTokens])

  if (activeSegments.length === 0 || breakdown.totalTokens <= 0) return null

  const tokenPrefix = breakdown.estimated ? '≈' : ''

  return (
    <section
      aria-label={t('Token breakdown')}
      data-testid="token-breakdown-section"
      className={cn('space-y-2.5 border-t-[0.5px] border-border/70 pt-3', className)}
      style={style}
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium text-foreground">{t('Token breakdown')}</h3>
        <span className="text-xs tabular-nums text-muted-foreground">
          {tokenPrefix}
          {formatTokenCount(breakdown.totalTokens)}
        </span>
      </div>

      <div className="flex items-center gap-3.5">
        <div
          className="relative flex size-[84px] shrink-0 items-center justify-center"
          data-testid="token-breakdown-donut"
        >
          <svg
            width={DONUT_SIZE}
            height={DONUT_SIZE}
            viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`}
            className="-rotate-90"
            role="img"
            aria-label={t(`Token distribution, ${formatTokenCount(breakdown.totalTokens)} total`)}
          >
            <circle
              cx={DONUT_SIZE / 2}
              cy={DONUT_SIZE / 2}
              r={DONUT_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeWidth={DONUT_STROKE}
              className="text-foreground/[0.08]"
            />
            {arcs.map((arc) => {
              const dimmed = hoveredKey !== null && hoveredKey !== arc.key
              return (
                <circle
                  key={arc.key}
                  data-segment-arc={arc.key}
                  cx={DONUT_SIZE / 2}
                  cy={DONUT_SIZE / 2}
                  r={DONUT_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={DONUT_STROKE}
                  strokeLinecap="butt"
                  strokeDasharray={`${arc.dashLength} ${DONUT_CIRCUMFERENCE}`}
                  strokeDashoffset={arc.dashOffset}
                  className={cn(
                    arc.strokeClass,
                    'transition-[opacity,stroke-dasharray,stroke-dashoffset] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                    dimmed ? 'opacity-25' : 'opacity-100'
                  )}
                />
              )
            })}
          </svg>
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center leading-tight">
            <span className="text-xs font-semibold tabular-nums text-foreground">
              {formatTokenCount(breakdown.totalTokens)}
            </span>
            <span className="text-2xs text-muted-foreground">{t('Total')}</span>
          </div>
        </div>

        <ul className="min-w-0 flex-1 space-y-1 tabular-nums" data-testid="token-breakdown-legend">
          {activeSegments.map((segment) => {
            const meta = TOKEN_SEGMENT_META[segment.key]
            const dimmed = hoveredKey !== null && hoveredKey !== segment.key
            return (
              <li key={segment.key}>
                <button
                  type="button"
                  data-segment-row={segment.key}
                  onMouseEnter={() => setHoveredKey(segment.key)}
                  onMouseLeave={() => setHoveredKey(null)}
                  onFocus={() => setHoveredKey(segment.key)}
                  onBlur={() => setHoveredKey(null)}
                  className={cn(
                    '-mx-1 flex w-[calc(100%+0.5rem)] items-center justify-between gap-2 rounded-sm px-1 py-0.5 text-left text-xs transition-colors duration-150 ease-out hover:bg-foreground/[0.05] focus-visible:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring motion-reduce:transition-none',
                    dimmed && 'opacity-55'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-secondary-foreground">
                    <span
                      className={cn('size-2 shrink-0 rounded-[2px]', meta.swatchClass)}
                      aria-hidden="true"
                    />
                    <span className="truncate">{t(meta.label)}</span>
                  </span>
                  <span className="flex shrink-0 items-baseline gap-1.5">
                    <span className="font-medium text-foreground">
                      {formatSegmentPercent(segment.percent)}
                    </span>
                    <span className="text-muted-foreground">
                      {tokenPrefix}
                      {formatTokenCount(segment.tokens)}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
