import { ChevronRight } from '@/components/icons'
import { SettingsCard } from '@/components/settings/SettingsGroup'
import { QuotaProviderIcon } from '@/components/shell/quota/QuotaProviderIcon'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useT } from '@/lib/i18n'
import type { UsageAnalyticsAccount } from '@/lib/usage-analytics'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'
import {
  formatCompactTokens,
  formatPercent,
  formatRelativeTimeMs,
  formatUsd,
  providerDisplayName,
  providerIconKey,
  sortAccounts,
  type UsageSortKey
} from './aggregation'

interface UsageAccountsCardProps {
  accounts: readonly UsageAnalyticsAccount[]
  includedCount: number
  includedSessions: number
  sortBy: UsageSortKey
  onSortChange: (sort: UsageSortKey) => void
  onSelectAccount: (accountId: string) => void
  onToggleIncluded: (accountId: string, included: boolean) => void
}

/**
 * The sole SettingsCard on the Overview screen: full-width single-column
 * accounts/providers list replacing cramped 2×2 cards.
 */
export function UsageAccountsCard({
  accounts,
  includedCount,
  includedSessions,
  sortBy,
  onSortChange,
  onSelectAccount,
  onToggleIncluded
}: UsageAccountsCardProps): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()

  const sorted = sortAccounts(accounts, sortBy)
  const maxTokens = sorted.reduce((max, acc) => Math.max(max, acc.tokens.total), 0)

  const summaryMeta =
    language === 'zh-CN'
      ? `${includedCount}/${accounts.length} 已计入总览 · ${includedSessions} 个会话`
      : `${includedCount}/${accounts.length} in overview · ${includedSessions} sessions`

  return (
    <section aria-label={t('Accounts & providers')} className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <h3 className="text-sm font-medium text-foreground">{t('Accounts & providers')}</h3>
          <span className="text-xs tabular-nums text-muted-foreground">{summaryMeta}</span>
        </div>

        <fieldset className="flex items-center gap-1 border-0 p-0" aria-label={t('Sort accounts')}>
          {(
            [
              { key: 'tokens', label: t('By tokens') },
              { key: 'cost', label: t('By cost') }
            ] as const
          ).map((option) => (
            <button
              key={option.key}
              type="button"
              aria-pressed={sortBy === option.key}
              onClick={() => onSortChange(option.key)}
              className={cn(
                'rounded px-2 py-1 text-xs font-medium transition-colors duration-150 ease-out',
                FOCUS_RING_CLASS,
                sortBy === option.key
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.03] hover:text-foreground'
              )}
            >
              {option.label}
            </button>
          ))}
        </fieldset>
      </div>

      <SettingsCard>
        {sorted.map((account) => {
          const providerName = providerDisplayName(account.provider)
          const topModel = account.models[0]?.modelId
          const topProject = account.projects[0]?.projectName
          const subtitle = topModel
            ? topProject
              ? `${topModel} · ${topProject}`
              : topModel
            : t('No recorded activity')
          const sharePct =
            maxTokens > 0 && account.tokens.total > 0
              ? Math.max(4, (account.tokens.total / maxTokens) * 100)
              : 0
          const sessionsText =
            language === 'zh-CN'
              ? `${account.sessions} 会话 · ${account.turns} 轮`
              : `${account.sessions} sessions · ${account.turns} turns`

          return (
            <div
              key={account.accountId}
              data-testid={`usage-account-row-${account.accountId}`}
              className={cn(
                'group flex items-center gap-3 px-4 py-2.5 transition-colors duration-150 ease-out hover:bg-foreground/[0.03]',
                !account.includedInOverview && 'text-muted-foreground'
              )}
            >
              <button
                type="button"
                onClick={() => onSelectAccount(account.accountId)}
                className={cn(
                  'grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 text-left @[40rem]/settings:grid-cols-[minmax(0,1fr)_6.5rem_8.5rem_4.5rem]',
                  FOCUS_RING_CLASS,
                  'rounded-md'
                )}
              >
                {/* Identity */}
                <div className="flex min-w-0 items-center gap-2.5">
                  <QuotaProviderIcon
                    iconKey={providerIconKey(account.provider)}
                    name={providerName}
                    className={cn(!account.includedInOverview && 'opacity-50')}
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex min-w-0 items-baseline gap-1.5">
                      <span
                        className={cn(
                          'truncate text-xs font-medium leading-4',
                          account.includedInOverview ? 'text-foreground' : 'text-muted-foreground'
                        )}
                      >
                        {providerName}
                      </span>
                      <span className="fade-end text-xs leading-4 text-muted-foreground">
                        {account.accountLabel}
                      </span>
                    </div>
                    <span className="fade-end text-xs leading-4 text-muted-foreground">
                      {subtitle}
                    </span>
                  </div>
                </div>

                {/* Proportional share bar */}
                <div
                  aria-hidden="true"
                  className="hidden h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06] @[40rem]/settings:block"
                >
                  <div
                    style={{ width: `${sharePct}%` }}
                    className={cn(
                      'h-full rounded-full bg-primary-fill transition-[width,opacity] duration-200 ease-out motion-reduce:transition-none',
                      !account.includedInOverview && 'opacity-20'
                    )}
                  />
                </div>

                {/* Tokens & sessions */}
                <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                  <span
                    className={cn(
                      'text-xs font-medium leading-4',
                      account.includedInOverview ? 'text-foreground' : 'text-muted-foreground'
                    )}
                  >
                    {formatCompactTokens(account.tokens.total)} tokens
                  </span>
                  <span className="text-xs leading-4 text-muted-foreground">{sessionsText}</span>
                </div>

                {/* Cost */}
                <div className="hidden justify-end tabular-nums @[40rem]/settings:flex">
                  {account.cost === null ? (
                    <TooltipProvider delayDuration={180}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="text-xs text-muted-foreground/70">—</span>
                        </TooltipTrigger>
                        <TooltipContent side="top" className="text-xs">
                          {t('Pricing data unavailable for this model')}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  ) : (
                    <span
                      className={cn(
                        'text-xs font-medium',
                        account.includedInOverview
                          ? 'text-secondary-foreground'
                          : 'text-muted-foreground'
                      )}
                    >
                      {formatUsd(account.cost.total, {
                        prefixTilde: account.hasUnknownPricing || account.estimated
                      })}
                    </span>
                  )}
                </div>
              </button>

              {/* Include switch + drilldown chevron */}
              <div className="flex shrink-0 items-center gap-2.5">
                <Switch
                  size="sm"
                  checked={account.includedInOverview}
                  aria-label={
                    language === 'zh-CN'
                      ? `将 ${providerName} ${account.accountLabel} 计入总览`
                      : `Include ${providerName} ${account.accountLabel} in overview`
                  }
                  onCheckedChange={(checked) => onToggleIncluded(account.accountId, checked)}
                />
                <button
                  type="button"
                  aria-label={
                    language === 'zh-CN'
                      ? `查看 ${providerName} ${account.accountLabel} 详情`
                      : `View details for ${providerName} ${account.accountLabel}`
                  }
                  onClick={() => onSelectAccount(account.accountId)}
                  className={cn(
                    'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground/70 transition-colors duration-150 ease-out group-hover:text-foreground hover:bg-foreground/[0.06]',
                    FOCUS_RING_CLASS
                  )}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          )
        })}
      </SettingsCard>
    </section>
  )
}

interface UsageDrilldownCardsProps {
  account: UsageAnalyticsAccount
  nowMs: number
}

/**
 * Single-account drilldown attribution: Models breakdown + Active projects
 * attribution, each rendered as a flat native SettingsCard (never nested).
 */
export function UsageDrilldownCards({
  account,
  nowMs
}: UsageDrilldownCardsProps): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()

  const maxModelTokens = account.models.reduce((max, item) => Math.max(max, item.tokens), 0)
  const maxProjectTokens = account.projects.reduce((max, item) => Math.max(max, item.tokens), 0)

  const modelsMeta =
    language === 'zh-CN' ? `${account.models.length} 个模型` : `${account.models.length} models`
  const projectsMeta =
    language === 'zh-CN'
      ? `${account.projects.length} 个项目`
      : `${account.projects.length} projects`

  return (
    <div className="flex flex-col gap-6">
      {/* Models breakdown */}
      <section aria-label={t('Model breakdown')} className="flex flex-col gap-2.5">
        <div className="flex items-baseline gap-2.5">
          <h3 className="text-sm font-medium text-foreground">{t('Model breakdown')}</h3>
          <span className="text-xs tabular-nums text-muted-foreground">{modelsMeta}</span>
        </div>

        <SettingsCard>
          {account.models.length === 0 ? (
            <div className="px-4 py-5 text-xs text-muted-foreground">
              {t('No model activity recorded in this time range.')}
            </div>
          ) : (
            account.models.map((model) => {
              const sharePct =
                maxModelTokens > 0 && model.tokens > 0
                  ? Math.max(4, (model.tokens / maxModelTokens) * 100)
                  : 0
              const cacheLabel =
                model.cacheHitRate !== null
                  ? language === 'zh-CN'
                    ? `缓存命中率 ${formatPercent(model.cacheHitRate * 100)}`
                    : `Cache hit ${formatPercent(model.cacheHitRate * 100)}`
                  : t('No cache data')

              return (
                <div
                  key={model.modelId}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-2.5 transition-colors duration-150 ease-out hover:bg-foreground/[0.03] @[40rem]/settings:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_4.5rem]"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate font-mono text-xs font-medium leading-4 text-foreground">
                      {model.modelId}
                    </span>
                    <span className="text-xs leading-4 tabular-nums text-muted-foreground">
                      {cacheLabel}
                    </span>
                  </div>

                  <div
                    aria-hidden="true"
                    className="hidden h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06] @[40rem]/settings:block"
                  >
                    <div
                      style={{ width: `${sharePct}%` }}
                      className="h-full rounded-full bg-primary-fill"
                    />
                  </div>

                  <span className="text-right text-xs font-medium tabular-nums text-foreground">
                    {formatCompactTokens(model.tokens)} tokens
                  </span>

                  <span className="hidden text-right text-xs font-medium tabular-nums text-secondary-foreground @[40rem]/settings:block">
                    {formatUsd(model.cost)}
                  </span>
                </div>
              )
            })
          )}
        </SettingsCard>
      </section>

      {/* Active projects attribution */}
      <section aria-label={t('Active projects')} className="flex flex-col gap-2.5">
        <div className="flex items-baseline gap-2.5">
          <h3 className="text-sm font-medium text-foreground">{t('Active projects')}</h3>
          <span className="text-xs tabular-nums text-muted-foreground">{projectsMeta}</span>
        </div>

        <SettingsCard>
          {account.projects.length === 0 ? (
            <div className="px-4 py-5 text-xs text-muted-foreground">
              {t('No project sessions recorded in this time range.')}
            </div>
          ) : (
            account.projects.map((project) => {
              const sharePct =
                maxProjectTokens > 0 && project.tokens > 0
                  ? Math.max(4, (project.tokens / maxProjectTokens) * 100)
                  : 0
              const lastActive =
                language === 'zh-CN'
                  ? `最后活跃 ${formatRelativeTimeMs(project.lastActiveAtMs, language, nowMs)}`
                  : `Last active ${formatRelativeTimeMs(project.lastActiveAtMs, language, nowMs)}`
              const sessTurns =
                language === 'zh-CN'
                  ? `${project.sessions} 会话 · ${project.turns} 轮`
                  : `${project.sessions} sessions · ${project.turns} turns`

              return (
                <div
                  key={project.projectName}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-2.5 transition-colors duration-150 ease-out hover:bg-foreground/[0.03] @[40rem]/settings:grid-cols-[minmax(0,1fr)_6.5rem_8.5rem_4.5rem]"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-xs font-medium leading-4 text-foreground">
                      {project.projectName}
                    </span>
                    <span className="text-xs leading-4 tabular-nums text-muted-foreground">
                      {lastActive}
                    </span>
                  </div>

                  <div
                    aria-hidden="true"
                    className="hidden h-1 w-full overflow-hidden rounded-full bg-foreground/[0.06] @[40rem]/settings:block"
                  >
                    <div
                      style={{ width: `${sharePct}%` }}
                      className="h-full rounded-full bg-primary-fill"
                    />
                  </div>

                  <div className="flex flex-col items-end gap-0.5 tabular-nums">
                    <span className="text-xs font-medium leading-4 text-foreground">
                      {formatCompactTokens(project.tokens)} tokens
                    </span>
                    <span className="text-xs leading-4 text-muted-foreground">{sessTurns}</span>
                  </div>

                  <span className="hidden text-right text-xs font-medium tabular-nums text-secondary-foreground @[40rem]/settings:block">
                    {formatUsd(project.cost)}
                  </span>
                </div>
              )
            })
          )}
        </SettingsCard>
      </section>
    </div>
  )
}
