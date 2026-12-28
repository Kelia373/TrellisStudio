import { ChevronLeft, ChevronRight, ChevronsDownUp, RefreshCw } from '@/components/icons'
import { PERCENT_TEXT, StatusDot } from '@/components/settings/provider/account-status'
import { DefaultPill } from '@/components/settings/provider/ClaudeAccountRow'
import { MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from '@/components/ui/menu-styles'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Spinner } from '@/components/ui/spinner'
import { formatUsageChecked, type UsageTone } from '@/lib/claude-usage-format'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { QuotaProviderIcon } from './QuotaProviderIcon'
import {
  barFillPercent,
  displayPercent,
  type ProviderQuotaSummary,
  type QuotaAccountSummary,
  type QuotaDisplayMode
} from './quota-summary'

const BAR_FILL: Record<UsageTone, string> = {
  normal: 'bg-primary-fill',
  warning: 'bg-warning',
  critical: 'bg-destructive'
}

export function QuotaBar({
  usedPercent,
  tone,
  mode,
  label,
  className
}: {
  usedPercent: number
  tone: UsageTone
  mode: QuotaDisplayMode
  label: string
  className?: string
}): React.JSX.Element {
  const shown = displayPercent(usedPercent, mode)
  const fill = barFillPercent(usedPercent, mode)
  const modeWord = mode === 'remaining' ? 'remaining' : 'used'

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={shown}
      aria-valuetext={`${shown}% ${modeWord}`}
      className={cn('h-1 w-full overflow-hidden rounded-full bg-muted', className)}
    >
      <div
        className={cn(
          'h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none',
          BAR_FILL[tone]
        )}
        style={{ width: `${fill}%` }}
      />
    </div>
  )
}

function SavedAccountRow({
  account,
  mode
}: {
  account: QuotaAccountSummary
  mode: QuotaDisplayMode
}): React.JSX.Element {
  const tr = useT()
  const win = account.primaryWindow
  const shownPct = win ? displayPercent(win.usedPercent, mode) : null

  return (
    <div className="flex min-h-8 items-center justify-between gap-2 rounded-md px-2 py-1.5 transition-colors duration-150 ease-out hover:bg-foreground/[0.06]">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <StatusDot tone={account.tone} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="fade-end text-xs font-medium leading-4 text-secondary-foreground">
            {account.name}
          </span>
          {!win && (
            <span className="truncate text-xs leading-4 text-muted-foreground">
              {tr(account.statusLabel)}
            </span>
          )}
        </div>
      </div>

      {win && shownPct !== null ? (
        <div className="flex shrink-0 items-center gap-3 text-xs leading-4 tabular-nums">
          <span className={cn('font-medium', PERCENT_TEXT[win.tone])}>{shownPct}%</span>
          <span className="min-w-12 text-right text-muted-foreground">
            {win.resetLabel ? tr(win.resetLabel) : '—'}
          </span>
        </div>
      ) : null}
    </div>
  )
}

export interface QuotaFlyoutPanelProps {
  provider: ProviderQuotaSummary
  mode: QuotaDisplayMode
  onToggleMode: () => void
  onRefresh: () => void
  onManageAccounts: () => void
  /** Shown on touch/narrow drill-down view to return to the Level-1 list. */
  onBack?: () => void
  /** Hide the footer action when rendered inline inside the Level-1 popover. */
  hideFooter?: boolean
  className?: string
}

/**
 * Level-2 floating detail panel for a single provider: header with plan & last
 * update time, recessed default-account card with full-width 4px meters, saved
 * accounts list, and a Manage accounts… footer action.
 */
export function QuotaFlyoutPanel({
  provider,
  mode,
  onToggleMode,
  onRefresh,
  onManageAccounts,
  onBack,
  hideFooter = false,
  className
}: QuotaFlyoutPanelProps): React.JSX.Element {
  const tr = useT()
  const active = provider.activeAccount
  const modeLabel = mode === 'remaining' ? tr('Remaining') : tr('Used')
  const updatedText = provider.lastChecked ? formatUsageChecked(provider.lastChecked) : null

  return (
    <div
      data-testid={`quota-flyout-${provider.id}`}
      className={cn('flex w-[340px] flex-col text-xs leading-4', className)}
    >
      {/* Provider Header */}
      <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-2.5">
        <div className="flex min-w-0 items-center gap-2">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label={tr('Back to all agents')}
              className={cn(
                'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              <ChevronLeft size={14} />
            </button>
          )}
          <QuotaProviderIcon iconKey={provider.iconKey} name={provider.name} />
          <span className="truncate font-medium text-foreground">{provider.name}</span>
          {active?.plan && (
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs font-medium leading-none text-secondary-foreground">
              {active.plan}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {provider.refreshing ? (
            <span className="flex items-center gap-1 text-muted-foreground">
              <Spinner size={11} decorative />
              {tr('Updating…')}
            </span>
          ) : updatedText ? (
            <span className="tabular-nums text-muted-foreground">{tr(updatedText)}</span>
          ) : null}
          <button
            type="button"
            disabled={provider.refreshing}
            onClick={onRefresh}
            aria-label={tr(`Refresh ${provider.name} usage`)}
            className={cn(
              'inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-40',
              FOCUS_RING_CLASS
            )}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* Recessed Active Account Card */}
      <div className="px-2 pb-2">
        <div className="rounded-lg border-[0.5px] border-border bg-card/80 p-2.5">
          {active ? (
            <>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="fade-end font-medium text-foreground">{active.name}</span>
                  {active.isDefault && <DefaultPill accountName={active.name} />}
                </div>
                <button
                  type="button"
                  onClick={onToggleMode}
                  aria-label={
                    mode === 'remaining'
                      ? tr('Switch to used percentage')
                      : tr('Switch to remaining percentage')
                  }
                  className={cn(
                    'inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-foreground/[0.04] px-1.5 text-xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground',
                    FOCUS_RING_CLASS
                  )}
                >
                  <span>{modeLabel}</span>
                  <ChevronsDownUp size={11} className="text-muted-foreground" />
                </button>
              </div>

              {active.windows.length > 0 ? (
                <div className="mt-2.5 flex flex-col gap-2.5">
                  {active.windows.map((win) => {
                    const shownPct = displayPercent(win.usedPercent, mode)
                    return (
                      <div key={win.id} className="flex flex-col gap-1.5">
                        <div className="flex items-baseline justify-between gap-2">
                          <div className="flex min-w-0 items-baseline gap-1">
                            <span
                              className={cn(
                                'truncate font-medium',
                                win.tone === 'critical'
                                  ? 'text-destructive'
                                  : win.tone === 'warning'
                                    ? 'text-warning'
                                    : 'text-foreground'
                              )}
                            >
                              {tr(win.label)}
                            </span>
                            {win.resetLabel && (
                              <span className="shrink-0 tabular-nums text-muted-foreground">
                                · {tr(win.resetLabel)}
                              </span>
                            )}
                          </div>
                          <span
                            className={cn(
                              'shrink-0 font-semibold tabular-nums',
                              PERCENT_TEXT[win.tone]
                            )}
                          >
                            {shownPct}%
                          </span>
                        </div>
                        <QuotaBar
                          usedPercent={win.usedPercent}
                          tone={win.tone}
                          mode={mode}
                          label={`${win.label} ${mode}`}
                        />
                      </div>
                    )
                  })}
                </div>
              ) : active.usageStatus === 'loading' ? (
                <div className="mt-2.5 flex flex-col gap-2" aria-hidden="true">
                  <div className="h-2 w-2/3 rounded bg-muted" />
                  <div className="h-1 w-full rounded-full bg-muted" />
                </div>
              ) : (
                <p className="mt-2.5 text-muted-foreground">{tr(active.statusLabel)}</p>
              )}
            </>
          ) : (
            <p className="text-muted-foreground">{tr(provider.statusLabel)}</p>
          )}
        </div>
      </div>

      {/* Saved Accounts Section */}
      {provider.savedAccounts.length > 0 && (
        <div className="flex flex-col gap-0.5 px-1 pb-1.5">
          <div className="flex items-center justify-between px-2 py-1 text-muted-foreground">
            <span className="truncate">{tr(`Saved ${provider.name} accounts`)}</span>
            <div className="flex shrink-0 items-center gap-3">
              <span>{modeLabel}</span>
              <span className="min-w-12 text-right">{tr('Reset')}</span>
            </div>
          </div>
          {provider.savedAccounts.map((account) => (
            <SavedAccountRow key={account.id} account={account} mode={mode} />
          ))}
        </div>
      )}

      {/* Footer Action */}
      {!hideFooter && (
        <>
          <div className={cn(MENU_SEPARATOR_CLASS, 'mx-0 my-0')} />
          <div className="p-1">
            <button
              type="button"
              onClick={onManageAccounts}
              className={cn(
                MENU_ITEM_CLASS,
                'w-full justify-between text-secondary-foreground hover:bg-foreground/[0.06] hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              <span>{tr('Manage accounts…')}</span>
              <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
            </button>
          </div>
        </>
      )}
    </div>
  )
}
