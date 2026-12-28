import { useId, useMemo, useRef, useState } from 'react'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { useT } from '@/lib/i18n'
import type { UsageRange } from '@/lib/usage-analytics'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'
import {
  type AggregatedUsageView,
  formatCompactTokens,
  formatShortDate,
  formatUsd,
  type HeatmapCell,
  type TokenSegmentKey
} from './aggregation'

interface UsageDataPlaneProps {
  view: AggregatedUsageView
  range: UsageRange
}

const HEAT_LEVEL_CLASS: Record<HeatmapCell['level'], string> = {
  0: 'bg-foreground/[0.08]',
  1: 'bg-primary-fill/35',
  2: 'bg-primary-fill/55',
  3: 'bg-primary-fill/80',
  4: 'bg-primary-fill'
}

const LEGEND_BAR_HEIGHT_CLASS: Record<HeatmapCell['level'], string> = {
  0: 'h-1',
  1: 'h-1.5',
  2: 'h-2',
  3: 'h-2.5',
  4: 'h-3'
}

const SEGMENT_COLOR_CLASS: Record<TokenSegmentKey, string> = {
  cached: 'bg-primary-fill',
  freshInput: 'bg-connection',
  output: 'bg-success',
  reasoning: 'bg-done'
}

const SEGMENT_LABEL_KEY: Record<TokenSegmentKey, string> = {
  cached: 'Cached read',
  freshInput: 'Fresh input',
  output: 'Output',
  reasoning: 'Reasoning'
}

export type IntensityDensityTier = 'week' | 'month' | 'quarter' | 'extended'

interface DensityConfig {
  tier: IntensityDensityTier
  slotPaddingClass: string
  barWidthClass: string
  barRadiusClass: string
  zeroBarClass: string
}

/**
 * Selects spacing and bar geometry strictly from the rendered day count so
 * 7d, 30d, 90d, and all-time spans always fill 100% of the left column width
 * without trailing whitespace or horizontal scrolling. Spacing lives inside
 * each button slot (zero inter-slot dead zones) for flicker-free scrubbing.
 */
export function resolveIntensityDensity(dayCount: number): DensityConfig {
  if (dayCount <= 7) {
    return {
      tier: 'week',
      slotPaddingClass: 'px-1.5',
      barWidthClass: 'w-full max-w-9',
      barRadiusClass: 'rounded-t-[5px]',
      zeroBarClass: 'h-[3px] rounded-full'
    }
  }
  if (dayCount <= 45) {
    return {
      tier: 'month',
      slotPaddingClass: 'px-[1.5px]',
      barWidthClass: 'w-full',
      barRadiusClass: 'rounded-t-[3px]',
      zeroBarClass: 'h-[3px] rounded-[1.5px]'
    }
  }
  if (dayCount <= 105) {
    return {
      tier: 'quarter',
      slotPaddingClass: 'px-px',
      barWidthClass: 'w-full',
      barRadiusClass: 'rounded-t-[2px]',
      zeroBarClass: 'h-[2px] rounded-[1px]'
    }
  }
  return {
    tier: 'extended',
    slotPaddingClass: 'px-[0.5px]',
    barWidthClass: 'w-full min-w-px',
    barRadiusClass: 'rounded-t-[1px]',
    zeroBarClass: 'h-[2px] rounded-[1px]'
  }
}

/**
 * Perceptual power-curve height scaling (exponent 0.58, 12% floor for non-zero
 * days) so single-day token spikes never flatten normal active days into
 * invisible slivers while preserving strict monotonic ordering.
 */
export function computeIntensityBarHeightPct(tokens: number, maxTokens: number): number {
  if (tokens <= 0 || maxTokens <= 0) return 0
  const ratio = Math.min(1, tokens / maxTokens)
  const scaled = ratio ** 0.58
  return Math.max(12, Math.min(100, Math.round(scaled * 100)))
}

/**
 * Picks evenly distributed date anchor labels across the full chart width.
 */
export function resolveAxisDateTicks(cells: readonly HeatmapCell[]): HeatmapCell[] {
  const count = cells.length
  if (count === 0) return []
  if (count <= 7) return [...cells]
  if (count < 20) return [cells[0], cells[count - 1]]
  if (count < 60) {
    return [cells[0], cells[Math.floor((count - 1) / 2)], cells[count - 1]]
  }
  return [
    cells[0],
    cells[Math.round((count - 1) / 3)],
    cells[Math.round(((count - 1) * 2) / 3)],
    cells[count - 1]
  ]
}

function resolveFloatingTooltipPlacement(
  activeIndex: number,
  total: number
): { className: string; style?: React.CSSProperties } {
  if (total <= 1) return { className: 'left-0' }
  const ratio = (activeIndex + 0.5) / total
  if (ratio <= 0.18) return { className: 'left-0' }
  if (ratio >= 0.82) return { className: 'right-0' }
  return {
    className: '-translate-x-1/2',
    style: { left: `${ratio * 100}%` }
  }
}

/**
 * Borderless 2-column visual analysis plane: left full-width adaptive daily
 * intensity bar chart (7d / 30d / 90d / all fill 100% of column width with
 * dual height + semantic-opacity encoding and a single zero-jank floating
 * inspector), right segmented token composition bar with a zero-truncation
 * 4-row vertical breakdown.
 */
export function UsageDataPlane({ view, range }: UsageDataPlaneProps): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()
  const tooltipId = useId()
  const [hoveredSegment, setHoveredSegment] = useState<TokenSegmentKey | null>(null)
  const [activeDate, setActiveDate] = useState<string | null>(null)
  const [rovingDate, setRovingDate] = useState<string | null>(null)
  const barRefs = useRef<Array<HTMLButtonElement | null>>([])

  const empty = view.allExcluded || view.hasNoAccounts
  const cells = view.heatmap
  const isSevenDay = range === '7d' || cells.length <= 7
  const density = resolveIntensityDensity(cells.length)

  const maxTokens = useMemo(() => {
    let peak = 0
    for (const cell of cells) {
      if (cell.tokens > peak) peak = cell.tokens
    }
    return peak
  }, [cells])

  const activeIndex = useMemo(
    () => (activeDate ? cells.findIndex((cell) => cell.date === activeDate) : -1),
    [activeDate, cells]
  )
  const activeCell = activeIndex >= 0 ? (cells[activeIndex] ?? null) : null

  const axisTicks = useMemo(() => resolveAxisDateTicks(cells), [cells])

  const defaultRovingDate = cells[cells.length - 1]?.date ?? null
  const effectiveRovingDate =
    rovingDate && cells.some((cell) => cell.date === rovingDate) ? rovingDate : defaultRovingDate

  const inspectedReadout = activeCell
    ? language === 'zh-CN'
      ? `${formatShortDate(activeCell.date, language)} · ${formatCompactTokens(activeCell.tokens)} tokens · ${formatUsd(activeCell.cost)} · ${activeCell.sessions} 会话`
      : `${formatShortDate(activeCell.date, language)} · ${formatCompactTokens(activeCell.tokens)} tokens · ${formatUsd(activeCell.cost)} · ${activeCell.sessions} sessions`
    : null

  const tooltipPlacement =
    activeIndex >= 0 ? resolveFloatingTooltipPlacement(activeIndex, cells.length) : null

  const handleBarKeyDown = (index: number, event: React.KeyboardEvent<HTMLButtonElement>): void => {
    if (cells.length <= 1) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowLeft') {
      nextIndex = Math.max(0, index - 1)
    } else if (event.key === 'ArrowRight') {
      nextIndex = Math.min(cells.length - 1, index + 1)
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = cells.length - 1
    }

    if (nextIndex === null || nextIndex === index) return
    event.preventDefault()
    const targetCell = cells[nextIndex]
    if (!targetCell) return
    setRovingDate(targetCell.date)
    setActiveDate(targetCell.date)
    barRefs.current[nextIndex]?.focus()
  }

  return (
    <section
      aria-label={t('Usage activity and token breakdown')}
      className="grid grid-cols-1 gap-7 @[48rem]/settings:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] @[48rem]/settings:gap-0"
    >
      {/* Left: Adaptive full-width daily intensity chart */}
      <div className="flex min-w-0 flex-col gap-3.5 @[48rem]/settings:pr-8">
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-sm font-medium text-foreground">{t('Daily intensity')}</h3>
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>{t('Less')}</span>
            <span className="inline-flex items-end gap-[2.5px]" aria-hidden="true">
              {([0, 1, 2, 3, 4] as const).map((level) => (
                <span
                  key={level}
                  className={cn(
                    'w-1 rounded-[1px]',
                    LEGEND_BAR_HEIGHT_CLASS[level],
                    HEAT_LEVEL_CLASS[level]
                  )}
                />
              ))}
            </span>
            <span>{t('More')}</span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="relative h-[110px] w-full border-b-[0.5px] border-border/70 pt-1">
            {/* Quiet horizontal reference guides */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-1 border-t-[0.5px] border-dashed border-border/45"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-1/2 border-t-[0.5px] border-dashed border-border/30"
            />

            {/* Single floating inspector tooltip (zero portal churn across 90d/182d scrubs) */}
            {activeCell && tooltipPlacement && (
              <div
                id={tooltipId}
                role="tooltip"
                data-testid="usage-heatmap-tooltip"
                style={tooltipPlacement.style}
                className={cn(
                  'pointer-events-none absolute bottom-[calc(100%+8px)] z-30 rounded-lg border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md',
                  tooltipPlacement.className
                )}
              >
                <HeatmapTooltipBody cell={activeCell} language={language} />
              </div>
            )}

            <section
              aria-label={t('Daily intensity')}
              data-testid={isSevenDay ? 'usage-heatmap-7d' : 'usage-heatmap-matrix'}
              data-density={density.tier}
              onMouseLeave={() => setActiveDate(null)}
              className="relative flex h-full w-full items-end"
            >
              {cells.map((cell, index) => {
                const dateLabel = formatShortDate(cell.date, language)
                const heightPct = empty ? 0 : computeIntensityBarHeightPct(cell.tokens, maxTokens)
                const isActive = activeCell?.date === cell.date
                const isDimmed = activeCell !== null && !isActive
                const ariaSummary =
                  language === 'zh-CN'
                    ? `${dateLabel}：${formatCompactTokens(cell.tokens)} tokens，${formatUsd(cell.cost)}，${cell.sessions} 会话`
                    : `${dateLabel}: ${formatCompactTokens(cell.tokens)} tokens, ${formatUsd(cell.cost)}, ${cell.sessions} sessions`

                return (
                  <button
                    key={cell.date}
                    ref={(node) => {
                      barRefs.current[index] = node
                    }}
                    type="button"
                    tabIndex={cell.date === effectiveRovingDate ? 0 : -1}
                    data-heatmap-cell={cell.date}
                    data-level={cell.level}
                    aria-label={ariaSummary}
                    aria-describedby={isActive ? tooltipId : undefined}
                    onMouseEnter={() => setActiveDate(cell.date)}
                    onFocus={() => {
                      setRovingDate(cell.date)
                      setActiveDate(cell.date)
                    }}
                    onBlur={() =>
                      setActiveDate((current) => (current === cell.date ? null : current))
                    }
                    onKeyDown={(event) => handleBarKeyDown(index, event)}
                    className={cn(
                      'group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end rounded-t-sm transition-colors duration-150 ease-out motion-reduce:transition-none',
                      density.slotPaddingClass,
                      isActive && 'bg-foreground/[0.045]',
                      FOCUS_RING_CLASS
                    )}
                  >
                    <span
                      aria-hidden="true"
                      style={heightPct > 0 ? { height: `${heightPct}%` } : undefined}
                      className={cn(
                        'block transition-[height,background-color,opacity,box-shadow] duration-200 ease-out motion-reduce:transition-none',
                        density.barWidthClass,
                        heightPct > 0
                          ? cn(density.barRadiusClass, HEAT_LEVEL_CLASS[cell.level])
                          : cn(
                              density.zeroBarClass,
                              isActive ? 'bg-foreground/35' : HEAT_LEVEL_CLASS[0]
                            ),
                        isActive && heightPct > 0 && 'ring-1 ring-foreground/55',
                        isDimmed && 'opacity-45'
                      )}
                    />
                  </button>
                )
              })}
            </section>
          </div>

          {/* Bottom axis ticks (default) or live single-day readout (hover/focus) */}
          <div className="flex h-4 items-center text-xs leading-4 tabular-nums text-muted-foreground">
            {inspectedReadout && activeCell ? (
              <span
                data-testid="usage-heatmap-readout"
                className="flex min-w-0 items-center gap-1.5 truncate text-secondary-foreground"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    activeCell.level > 0 ? HEAT_LEVEL_CLASS[activeCell.level] : 'bg-foreground/35'
                  )}
                />
                <span className="truncate">{inspectedReadout}</span>
              </span>
            ) : isSevenDay && cells.length > 0 ? (
              <div
                data-testid="usage-heatmap-axis"
                className="grid w-full text-center"
                style={{ gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))` }}
              >
                {cells.map((cell) => (
                  <span key={cell.date} className="truncate px-1">
                    {formatShortDate(cell.date, language)}
                  </span>
                ))}
              </div>
            ) : (
              <div
                data-testid="usage-heatmap-axis"
                className="flex w-full items-center justify-between gap-2"
              >
                {axisTicks.map((tick) => (
                  <span key={tick.date} className="truncate">
                    {formatShortDate(tick.date, language)}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right: Token composition breakdown (segmented bar + 4-row vertical list) */}
      <div className="flex min-w-0 flex-col gap-3.5 border-t-[0.5px] border-border/70 pt-6 @[48rem]/settings:border-l-[0.5px] @[48rem]/settings:border-t-0 @[48rem]/settings:pl-8 @[48rem]/settings:pt-0">
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-sm font-medium text-foreground">{t('Token breakdown')}</h3>
          <span className="text-xs tabular-nums text-muted-foreground">
            {empty
              ? '—'
              : language === 'zh-CN'
                ? `总计 ${formatCompactTokens(view.tokens.total)}`
                : `Total ${formatCompactTokens(view.tokens.total)}`}
          </span>
        </div>

        {/* Single segmented proportional bar with clean 2px gaps */}
        <div
          role="img"
          aria-label={t('Token composition bar')}
          className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-foreground/[0.045]"
        >
          {view.segments.map((segment) => {
            if (segment.tokens <= 0) return null
            const widthPct = Math.max(segment.ratio * 100, 1.5)
            const dimmed = hoveredSegment !== null && hoveredSegment !== segment.key
            return (
              <button
                key={segment.key}
                type="button"
                tabIndex={-1}
                aria-label={`${t(SEGMENT_LABEL_KEY[segment.key])}: ${formatCompactTokens(segment.tokens)}`}
                data-segment={segment.key}
                onMouseEnter={() => setHoveredSegment(segment.key)}
                onMouseLeave={() => setHoveredSegment(null)}
                style={{ width: `${widthPct}%` }}
                className={cn(
                  'h-full rounded-[2px] transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none',
                  SEGMENT_COLOR_CLASS[segment.key],
                  dimmed && 'opacity-25'
                )}
              />
            )
          })}
        </div>

        {/* 4-row vertical breakdown list — zero truncation, tabular columns */}
        <div className="flex flex-col" data-testid="token-breakdown-list">
          {view.segments.map((segment) => {
            const dimmed = hoveredSegment !== null && hoveredSegment !== segment.key
            const highlighted = hoveredSegment === segment.key
            const pctText = view.tokens.total > 0 ? `${(segment.ratio * 100).toFixed(1)}%` : '0%'
            return (
              <button
                key={segment.key}
                type="button"
                data-segment-row={segment.key}
                onMouseEnter={() => setHoveredSegment(segment.key)}
                onMouseLeave={() => setHoveredSegment(null)}
                onFocus={() => setHoveredSegment(segment.key)}
                onBlur={() => setHoveredSegment(null)}
                className={cn(
                  '-mx-2 grid grid-cols-[minmax(0,1fr)_4.5rem_3.25rem_4.25rem] items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-[background-color,opacity] duration-150 ease-out',
                  FOCUS_RING_CLASS,
                  highlighted && 'bg-foreground/[0.03]',
                  dimmed && 'opacity-45'
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn('size-2 shrink-0 rounded-full', SEGMENT_COLOR_CLASS[segment.key])}
                  />
                  <span className="truncate font-medium text-secondary-foreground">
                    {t(SEGMENT_LABEL_KEY[segment.key])}
                  </span>
                </span>
                <span className="text-right font-medium tabular-nums text-foreground">
                  {empty ? '—' : formatCompactTokens(segment.tokens)}
                </span>
                <span className="text-right tabular-nums text-muted-foreground">
                  {empty ? '—' : pctText}
                </span>
                <span className="text-right tabular-nums text-muted-foreground">
                  {empty ? '—' : formatUsd(segment.cost)}
                </span>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function HeatmapTooltipBody({
  cell,
  language
}: {
  cell: HeatmapCell
  language: 'en' | 'zh-CN'
}): React.JSX.Element {
  const t = useT()
  return (
    <div className="flex min-w-36 flex-col gap-1">
      <p className="font-medium text-foreground">{formatShortDate(cell.date, language)}</p>
      <div className="flex items-center justify-between gap-4 text-muted-foreground">
        <span>{t('Tokens')}</span>
        <span className="font-medium tabular-nums text-foreground">
          {formatCompactTokens(cell.tokens)}
        </span>
      </div>
      <div className="flex items-center justify-between gap-4 text-muted-foreground">
        <span>{t('Cost')}</span>
        <span className="font-medium tabular-nums text-foreground">{formatUsd(cell.cost)}</span>
      </div>
      <div className="flex items-center justify-between gap-4 text-muted-foreground">
        <span>{t('Sessions')}</span>
        <span className="font-medium tabular-nums text-foreground">{cell.sessions}</span>
      </div>
    </div>
  )
}
