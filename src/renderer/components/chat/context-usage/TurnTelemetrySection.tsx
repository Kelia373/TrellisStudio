import { useId, useState } from 'react'
import { ChevronDown } from '@/components/icons'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { formatTokenCount } from '../context-usage-utils'
import type { TimeSpan, TurnTelemetrySnapshot } from '../turn-telemetry'
import {
  type CacheMetricsSource,
  formatCacheHitRate,
  formatDurationMs,
  formatTps,
  resolveFirstCacheHitMetrics
} from './formatters'

interface TrackRow {
  key: 'model' | 'tool' | 'other'
  label: string
  durationMs: number
  spans: readonly TimeSpan[]
  barClass: string
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function MetricCell({
  label,
  value,
  title,
  testId
}: {
  label: string
  value: string
  title?: string
  testId?: string
}): React.JSX.Element {
  const unavailable = value === '—'
  return (
    <div className="min-w-0 space-y-0.5" title={title} data-testid={testId}>
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'truncate text-xs font-medium tabular-nums',
          unavailable ? 'text-muted-foreground' : 'text-foreground'
        )}
      >
        {value}
      </dd>
    </div>
  )
}

/**
 * Collapsible per-turn performance metrics and 3-track (Model / Tool / Other)
 * runtime distribution timeline. Flat layout with hairline separators — no
 * nested boxes.
 */
export function TurnTelemetrySection({
  telemetry,
  fallbackCacheSource,
  defaultExpanded = true,
  className,
  style
}: {
  telemetry: TurnTelemetrySnapshot
  fallbackCacheSource?: CacheMetricsSource | null
  defaultExpanded?: boolean
  className?: string
  style?: React.CSSProperties
}): React.JSX.Element {
  const t = useT()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const contentId = useId()
  const isLive = telemetry.endedAt === null
  const cache = resolveFirstCacheHitMetrics(telemetry, fallbackCacheSource)

  const ttftDisplay = telemetry.ttftMs !== null ? t(formatDurationMs(telemetry.ttftMs)) : '—'
  const modelTpsDisplay = t(formatTps(telemetry.modelTps))
  const e2eTpsDisplay = t(formatTps(telemetry.endToEndTps))
  const e2eDurationDisplay =
    telemetry.endToEndMs > 0 ? t(formatDurationMs(telemetry.endToEndMs)) : '—'
  const cacheHitDisplay = formatCacheHitRate(cache.ratePercent)
  const outputDisplay = telemetry.outputTokens > 0 ? formatTokenCount(telemetry.outputTokens) : '—'

  const cacheTitle =
    cache.cacheReadTokens !== null
      ? t(`${formatTokenCount(cache.cacheReadTokens)} cached`)
      : undefined

  const tracks: readonly TrackRow[] = [
    {
      key: 'model',
      label: t('Model'),
      durationMs: telemetry.modelActiveMs,
      spans: telemetry.spans.model,
      barClass: 'bg-foreground/80'
    },
    {
      key: 'tool',
      label: t('Tool'),
      durationMs: telemetry.toolActiveMs,
      spans: telemetry.spans.tool,
      barClass: 'bg-connection'
    },
    {
      key: 'other',
      label: t('Other'),
      durationMs: telemetry.otherMs,
      spans: telemetry.spans.other,
      barClass: 'bg-foreground/30'
    }
  ]

  const collapsedSummaryParts = [
    telemetry.ttftMs !== null ? ttftDisplay : null,
    telemetry.modelTps !== null && telemetry.modelTps > 0 ? modelTpsDisplay : null
  ].filter(Boolean)

  return (
    <section
      aria-label={t('Turn performance')}
      data-testid="turn-telemetry-section"
      className={cn('border-t-[0.5px] border-border/70 pt-2.5', className)}
      style={style}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded((prev) => !prev)}
        className={cn(
          '-mx-1.5 flex w-[calc(100%+0.75rem)] min-h-7 pointer-coarse:min-h-11 items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors duration-150 ease-out',
          'hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring motion-reduce:transition-none'
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          {isLive && (
            <span className="size-1.5 shrink-0 rounded-full bg-connection" aria-hidden="true" />
          )}
          <span className="truncate">{t(isLive ? 'Current turn' : 'Latest turn')}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
          {!expanded && collapsedSummaryParts.length > 0 && (
            <span className="tabular-nums">{collapsedSummaryParts.join(' · ')}</span>
          )}
          <ChevronDown
            className={cn(
              'size-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
              expanded && 'rotate-180'
            )}
            aria-hidden="true"
          />
        </span>
      </button>

      <div
        id={contentId}
        data-expanded={expanded}
        className={cn(
          'grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          expanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
        )}
      >
        <div className="overflow-hidden">
          <div className="space-y-3 pt-2.5">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2" data-testid="turn-telemetry-metrics">
              <MetricCell
                label={t('First token (TTFT)')}
                value={ttftDisplay}
                testId="telemetry-ttft"
              />
              <MetricCell
                label={t('Generation speed')}
                value={modelTpsDisplay}
                testId="telemetry-model-tps"
              />
              <MetricCell
                label={t('End-to-end speed')}
                value={e2eTpsDisplay}
                testId="telemetry-e2e-tps"
              />
              <MetricCell
                label={t('Total duration')}
                value={e2eDurationDisplay}
                testId="telemetry-e2e-ms"
              />
              <MetricCell
                label={t('Cache hit rate')}
                value={cacheHitDisplay}
                title={cacheTitle}
                testId="telemetry-cache-hit"
              />
              <MetricCell
                label={t('Output tokens')}
                value={outputDisplay}
                testId="telemetry-output-tokens"
              />
            </dl>

            <div
              className="space-y-1.5 border-t-[0.5px] border-border/50 pt-2.5"
              data-testid="turn-telemetry-tracks"
            >
              <p className="text-xs font-medium text-secondary-foreground">
                {t('Runtime distribution')}
              </p>
              <div className="space-y-1.5">
                {tracks.map((track) => (
                  <div
                    key={track.key}
                    data-track={track.key}
                    className="grid grid-cols-[2.75rem_1fr_auto] items-center gap-2"
                  >
                    <span className="truncate text-xs text-muted-foreground">{track.label}</span>
                    <div
                      className="relative h-2 w-full overflow-hidden rounded-full bg-foreground/[0.07]"
                      aria-hidden="true"
                    >
                      {track.spans.map((span, index) => {
                        const start = clampUnit(span.start)
                        const end = clampUnit(span.end)
                        if (end <= start) return null
                        const leftPct = start * 100
                        const widthPct = (end - start) * 100
                        return (
                          <span
                            key={`${track.key}-${index}-${span.start}`}
                            data-track-span={track.key}
                            className={cn(
                              'absolute inset-y-0 min-w-[3px] rounded-full',
                              track.barClass
                            )}
                            style={{
                              left: `${leftPct}%`,
                              width: `${widthPct}%`
                            }}
                          />
                        )
                      })}
                    </div>
                    <span className="min-w-[3rem] text-right text-xs tabular-nums text-muted-foreground">
                      {track.durationMs > 0 ? t(formatDurationMs(track.durationMs)) : '—'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
