import { ArrowLeft, BarChart3, ChevronDown, RefreshCw } from '@/components/icons'
import { type SegmentedOption, SettingsSegmented } from '@/components/settings/SettingsSegmented'
import { QuotaProviderIcon } from '@/components/shell/quota/QuotaProviderIcon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { useT } from '@/lib/i18n'
import type { UsageAnalyticsAccount, UsageRange } from '@/lib/usage-analytics'
import { cn } from '@/lib/utils'
import {
  formatCompactTokens,
  formatUpdatedClock,
  providerDisplayName,
  providerIconKey,
  type UsageScope
} from './aggregation'

interface UsageToolbarProps {
  scope: UsageScope
  selectedAccount: UsageAnalyticsAccount | null
  accounts: readonly UsageAnalyticsAccount[]
  includedCount: number
  range: UsageRange
  updatedAtMs: number | null
  refreshing: boolean
  disabled?: boolean
  onSelectScope: (scope: UsageScope) => void
  onSelectRange: (range: UsageRange) => void
  onRefresh: () => void
  onToggleAccountIncluded: (accountId: string, included: boolean) => void
}

export function UsageToolbar({
  scope,
  selectedAccount,
  accounts,
  includedCount,
  range,
  updatedAtMs,
  refreshing,
  disabled = false,
  onSelectScope,
  onSelectRange,
  onRefresh,
  onToggleAccountIncluded
}: UsageToolbarProps): React.JSX.Element {
  const t = useT()

  const rangeOptions: readonly SegmentedOption<UsageRange>[] = [
    { value: '7d', label: t('7d') },
    { value: '30d', label: t('30d') },
    { value: '90d', label: t('90d') },
    { value: 'all', label: t('All') }
  ]

  const updatedClock = updatedAtMs ? formatUpdatedClock(updatedAtMs) : ''

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      {/* Left: Overview dropdown OR Drilldown breadcrumb + dropdown + include switch */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {selectedAccount && (
          <>
            <button
              type="button"
              onClick={() => onSelectScope('overview')}
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground pointer-coarse:h-11',
                FOCUS_RING_CLASS
              )}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              <span>{t('Overview')}</span>
            </button>
            <span aria-hidden="true" className="select-none text-xs text-muted-foreground/60">
              /
            </span>
          </>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled || accounts.length === 0}
              aria-label={t('Select usage scope')}
              className={cn(
                'inline-flex h-8 max-w-full items-center gap-2 rounded-md bg-card px-2.5 text-xs font-medium text-foreground shadow-control transition-colors duration-150 ease-out hover:bg-muted disabled:pointer-events-none disabled:opacity-50 pointer-coarse:h-11',
                FOCUS_RING_CLASS
              )}
            >
              {selectedAccount ? (
                <>
                  <QuotaProviderIcon
                    iconKey={providerIconKey(selectedAccount.provider)}
                    name={providerDisplayName(selectedAccount.provider)}
                    className="size-4 [&_svg]:size-3"
                  />
                  <span className="truncate">
                    {providerDisplayName(selectedAccount.provider)} · {selectedAccount.accountLabel}
                  </span>
                </>
              ) : (
                <>
                  <BarChart3
                    size={13}
                    aria-hidden="true"
                    className="shrink-0 text-muted-foreground"
                  />
                  <span className="truncate">{t('Overview · All enabled')}</span>
                  {accounts.length > 0 && (
                    <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
                      ({includedCount}/{accounts.length})
                    </span>
                  )}
                </>
              )}
              <ChevronDown
                size={12}
                aria-hidden="true"
                className="shrink-0 text-muted-foreground"
              />
            </button>
          </DropdownMenuTrigger>

          <DropdownMenuContent align="start" className="min-w-72">
            <DropdownMenuItem
              onSelect={() => onSelectScope('overview')}
              className={cn(
                'justify-between gap-3',
                scope === 'overview' && 'bg-foreground/10 text-foreground'
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <BarChart3
                  size={13}
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground"
                />
                <span className="truncate">{t('All enabled accounts')}</span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {includedCount}/{accounts.length}
              </span>
            </DropdownMenuItem>

            {accounts.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('Account drill-down')}</DropdownMenuLabel>
                {accounts.map((account) => {
                  const isActive = scope === account.accountId
                  return (
                    <DropdownMenuItem
                      key={account.accountId}
                      onSelect={() => onSelectScope(account.accountId)}
                      className={cn(
                        'justify-between gap-3',
                        isActive && 'bg-foreground/10 text-foreground'
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <QuotaProviderIcon
                          iconKey={providerIconKey(account.provider)}
                          name={providerDisplayName(account.provider)}
                          className="size-4 [&_svg]:size-3"
                        />
                        <span className="truncate">
                          {providerDisplayName(account.provider)} · {account.accountLabel}
                        </span>
                        {!account.includedInOverview && (
                          <span className="shrink-0 text-xs font-normal text-muted-foreground">
                            {t('Excluded')}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatCompactTokens(account.tokens.total)}
                      </span>
                    </DropdownMenuItem>
                  )
                })}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {selectedAccount && (
          <div className="flex items-center gap-2 border-l-[0.5px] border-border pl-2.5 text-xs text-secondary-foreground">
            <label htmlFor="usage-drilldown-include" className="cursor-pointer select-none">
              {t('Include in overview')}
            </label>
            <Switch
              id="usage-drilldown-include"
              size="sm"
              checked={selectedAccount.includedInOverview}
              onCheckedChange={(checked) =>
                onToggleAccountIncluded(selectedAccount.accountId, checked)
              }
            />
          </div>
        )}
      </div>

      {/* Right: Range segmented control + quiet sync status + borderless refresh button */}
      <div className="flex flex-wrap items-center gap-2.5">
        <SettingsSegmented
          label={t('Time range')}
          size="toolbar"
          options={rangeOptions}
          value={range}
          onValueChange={onSelectRange}
        />

        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {refreshing ? (
            <span className="tabular-nums">{t('Updating…')}</span>
          ) : updatedClock ? (
            <span className="tabular-nums">
              {t('Updated')} {updatedClock}
            </span>
          ) : null}
          <button
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            aria-label={t('Refresh usage analytics')}
            title={t('Refresh usage analytics')}
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-40 pointer-coarse:size-11',
              FOCUS_RING_CLASS
            )}
          >
            <RefreshCw
              size={13}
              aria-hidden="true"
              className={cn(refreshing && 'animate-spin motion-reduce:animate-none')}
            />
          </button>
        </div>
      </div>
    </div>
  )
}
