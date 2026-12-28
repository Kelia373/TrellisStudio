import { Info } from '@/components/icons'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'
import {
  type AggregatedUsageView,
  formatCompactTokens,
  formatPercent,
  formatShortDate,
  formatUsd
} from './aggregation'

interface UsageKpiStripProps {
  view: AggregatedUsageView
}

/**
 * Borderless 4-column KPI strip bounded only by 0.5px hairlines. Zero nested
 * cards, zero boxed icon squares — tabular typography carries the hierarchy.
 */
export function UsageKpiStrip({ view }: UsageKpiStripProps): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()

  const empty = view.allExcluded || view.hasNoAccounts
  const isDrilldown = view.selectedAccount !== null
  const showEstimateMark = (view.hasUnknownPricing || view.estimated) && (view.cost?.total ?? 0) > 0

  const totalInput = view.tokens.cached + view.tokens.freshInput

  const activeDaysValue = empty
    ? '—'
    : view.rangeDays !== null
      ? language === 'zh-CN'
        ? `${view.activeDays} / ${view.rangeDays} 天`
        : `${view.activeDays} / ${view.rangeDays}d`
      : language === 'zh-CN'
        ? `${view.activeDays} 天`
        : `${view.activeDays}d`

  const peakSubtitle =
    !empty && view.peakDay
      ? language === 'zh-CN'
        ? `峰值 ${formatShortDate(view.peakDay.date, language)} · ${formatCompactTokens(view.peakDay.tokens)}`
        : `Peak ${formatShortDate(view.peakDay.date, language)} · ${formatCompactTokens(view.peakDay.tokens)}`
      : '—'

  const drilldownSessionsValue =
    language === 'zh-CN' ? `${view.sessions} 会话` : `${view.sessions} sessions`

  const drilldownSessionsSub =
    language === 'zh-CN'
      ? `${view.turns} 轮对话 · 活跃 ${view.activeDays} 天`
      : `${view.turns} turns · ${view.activeDays} active days`

  const dailyAvgSub = empty
    ? t('No accounts included in overview')
    : language === 'zh-CN'
      ? `活跃日均 ${formatCompactTokens(view.dailyAverageTokens)}`
      : `Daily avg ${formatCompactTokens(view.dailyAverageTokens)}`

  const cacheSub = empty
    ? '—'
    : totalInput > 0
      ? language === 'zh-CN'
        ? `${formatCompactTokens(view.tokens.cached)} 命中 / ${formatCompactTokens(totalInput)} 输入`
        : `${formatCompactTokens(view.tokens.cached)} cached / ${formatCompactTokens(totalInput)} in`
      : t('No input tokens yet')

  const savedSub =
    !empty && view.cacheSavedCost !== null && view.cacheSavedCost > 0
      ? language === 'zh-CN'
        ? `缓存节省 ~${formatUsd(view.cacheSavedCost)}`
        : `Saved ~${formatUsd(view.cacheSavedCost)} via cache`
      : null

  return (
    <section
      aria-label={t('Key usage metrics')}
      className="grid grid-cols-2 gap-y-5 border-y-[0.5px] border-border py-5 @[44rem]/settings:grid-cols-4 @[44rem]/settings:gap-y-0 @[44rem]/settings:divide-x-[0.5px] @[44rem]/settings:divide-border/70"
    >
      {/* 1. Total tokens */}
      <div className="flex min-w-0 flex-col gap-1 pr-4 @[44rem]/settings:pr-5">
        <span className="text-xs font-medium leading-4 text-muted-foreground">
          {t('Total tokens')}
        </span>
        <span
          data-testid="kpi-total-tokens"
          className="text-2xl font-semibold leading-tight tracking-tight tabular-nums text-foreground"
        >
          {empty ? '—' : formatCompactTokens(view.tokens.total)}
        </span>
        <span className="truncate text-xs leading-4 tabular-nums text-muted-foreground">
          {dailyAvgSub}
        </span>
      </div>

      {/* 2. Estimated cost */}
      <div className="flex min-w-0 flex-col gap-1 pl-4 @[44rem]/settings:px-5">
        <div className="flex items-center gap-1.5 text-xs font-medium leading-4 text-muted-foreground">
          <span>{t('Estimated cost')}</span>
          {!empty && (view.hasUnknownPricing || view.estimated) && (
            <TooltipProvider delayDuration={180}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('Pricing estimate details')}
                    className={cn(
                      'inline-flex size-4 items-center justify-center rounded text-muted-foreground/80 transition-colors duration-150 ease-out hover:text-foreground',
                      FOCUS_RING_CLASS
                    )}
                  >
                    <Info size={12} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-56 text-xs leading-relaxed">
                  {view.hasUnknownPricing
                    ? t(
                        'Some models have no published unit price. Estimated cost reflects priced models only.'
                      )
                    : t('Estimated from published model token rates.')}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
        </div>
        <span
          data-testid="kpi-estimated-cost"
          className="text-2xl font-semibold leading-tight tracking-tight tabular-nums text-foreground"
        >
          {empty ? '—' : formatUsd(view.cost?.total ?? null, { prefixTilde: showEstimateMark })}
        </span>
        <span
          className={cn(
            'truncate text-xs leading-4 tabular-nums',
            savedSub ? 'font-medium text-success' : 'text-muted-foreground'
          )}
        >
          {empty ? '—' : (savedSub ?? (view.hasUnknownPricing ? t('Partial model pricing') : '—'))}
        </span>
      </div>

      {/* 3. Cache hit rate */}
      <div className="flex min-w-0 flex-col gap-1 pr-4 @[44rem]/settings:px-5">
        <span className="text-xs font-medium leading-4 text-muted-foreground">
          {t('Cache hit rate')}
        </span>
        <span
          data-testid="kpi-cache-rate"
          className="text-2xl font-semibold leading-tight tracking-tight tabular-nums text-foreground"
        >
          {empty ? '—' : formatPercent(view.cacheHitRate)}
        </span>
        <span className="truncate text-xs leading-4 tabular-nums text-muted-foreground">
          {cacheSub}
        </span>
      </div>

      {/* 4. Active days (overview) OR Sessions & turns (drilldown) */}
      <div className="flex min-w-0 flex-col gap-1 pl-4 @[44rem]/settings:pl-5">
        <span className="text-xs font-medium leading-4 text-muted-foreground">
          {isDrilldown ? t('Sessions & turns') : t('Active days')}
        </span>
        <span
          data-testid="kpi-activity"
          className="text-2xl font-semibold leading-tight tracking-tight tabular-nums text-foreground"
        >
          {isDrilldown ? drilldownSessionsValue : activeDaysValue}
        </span>
        <span className="truncate text-xs leading-4 tabular-nums text-muted-foreground">
          {isDrilldown ? drilldownSessionsSub : peakSubtitle}
        </span>
      </div>
    </section>
  )
}
