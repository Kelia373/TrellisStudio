import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BarChart3 } from '@/components/icons'
import { SettingsEmptyState } from '@/components/settings/SettingsEmptyState'
import { SettingsSection, useSettingsSectionVisible } from '@/components/settings/SettingsLayout'
import { SettingsNotice } from '@/components/settings/SettingsNotice'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useT } from '@/lib/i18n'
import {
  fetchUsageAnalytics,
  setUsageAccountIncluded,
  setUsageAccountsIncluded,
  type UsageAnalyticsResponse,
  type UsageRange
} from '@/lib/usage-analytics'
import {
  aggregateUsageView,
  type UsageScope,
  type UsageSortKey
} from './usage-analytics/aggregation'
import { UsageAccountsCard, UsageDrilldownCards } from './usage-analytics/UsageBreakdownCard'
import { UsageDataPlane } from './usage-analytics/UsageDataPlane'
import { UsageKpiStrip } from './usage-analytics/UsageKpiStrip'
import { UsageToolbar } from './usage-analytics/UsageToolbar'

/**
 * Settings → Usage: historical token analytics across all accounts and
 * providers with zero nested card boxes, live overview toggles, and
 * single-account drill-down.
 */
export function UsageAnalyticsSection(): React.JSX.Element {
  return (
    <SettingsSection id="usage">
      <UsageAnalyticsContent />
    </SettingsSection>
  )
}

function UsageAnalyticsContent(): React.JSX.Element {
  const t = useT()
  const visible = useSettingsSectionVisible()

  const [range, setRange] = useState<UsageRange>('30d')
  const [scope, setScope] = useState<UsageScope>('overview')
  const [sortBy, setSortBy] = useState<UsageSortKey>('tokens')

  const [response, setResponse] = useState<UsageAnalyticsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const requestIdRef = useRef(0)
  const hasLoadedRangeRef = useRef<UsageRange | null>(null)

  const loadAnalytics = useCallback(
    async (targetRange: UsageRange, options?: { force?: boolean; preserveExisting?: boolean }) => {
      const requestId = ++requestIdRef.current
      const force = options?.force ?? false
      const keepOld = options?.preserveExisting ?? response !== null

      if (keepOld) {
        setRefreshing(true)
      } else {
        setLoading(true)
      }
      setError(null)

      try {
        const result = await fetchUsageAnalytics(targetRange, force)
        if (requestId !== requestIdRef.current) return
        if (!result.success) {
          const message = result.error ?? t('Could not load usage analytics.')
          if (keepOld) {
            toast.error(message)
          } else {
            setError(message)
          }
          return
        }
        hasLoadedRangeRef.current = targetRange
        setResponse(result.data)
      } catch (err) {
        if (requestId !== requestIdRef.current) return
        const message = err instanceof Error ? err.message : t('Could not load usage analytics.')
        if (keepOld) {
          toast.error(message)
        } else {
          setError(message)
        }
      } finally {
        if (requestId === requestIdRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [response, t]
  )

  // Fetch lazily when the Usage tab becomes visible or when the time range changes.
  useEffect(() => {
    if (!visible) return
    if (hasLoadedRangeRef.current === range && response !== null) return
    void loadAnalytics(range, { preserveExisting: response !== null })
  }, [visible, range, response, loadAnalytics])

  // Escape in single-account drill-down returns to Overview before closing SettingsWindow.
  useEffect(() => {
    if (!visible || scope === 'overview') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (event.defaultPrevented) return
      // Let an open dropdown/popover handle its own Escape first.
      if (document.querySelector('[data-radix-popper-content-wrapper]')) return
      event.preventDefault()
      event.stopPropagation()
      setScope('overview')
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true })
  }, [visible, scope])

  const view = useMemo(
    () => (response ? aggregateUsageView(response, scope) : null),
    [response, scope]
  )

  // If the previously drilled-in account disappeared after a refresh/range switch, return cleanly.
  useEffect(() => {
    if (scope !== 'overview' && response && !view?.selectedAccount) {
      setScope('overview')
    }
  }, [scope, response, view?.selectedAccount])

  const handleToggleIncluded = useCallback(
    async (accountId: string, included: boolean) => {
      let previousIncluded: boolean | null = null
      setResponse((current) => {
        if (!current) return current
        return {
          ...current,
          accounts: current.accounts.map((account) => {
            if (account.accountId !== accountId) return account
            previousIncluded = account.includedInOverview
            return { ...account, includedInOverview: included }
          })
        }
      })

      try {
        const result = await setUsageAccountIncluded(accountId, included)
        if (!result.success) {
          throw new Error(result.error ?? t('Could not save overview preference.'))
        }
      } catch (err) {
        if (previousIncluded !== null) {
          const rollbackValue = previousIncluded
          setResponse((current) => {
            if (!current) return current
            return {
              ...current,
              accounts: current.accounts.map((account) =>
                account.accountId === accountId
                  ? { ...account, includedInOverview: rollbackValue }
                  : account
              )
            }
          })
        }
        toast.error(err instanceof Error ? err.message : t('Could not save overview preference.'))
      }
    },
    [t]
  )

  const handleRestoreAll = useCallback(async () => {
    if (!response) return
    const excludedIds = response.accounts
      .filter((account) => !account.includedInOverview)
      .map((account) => account.accountId)
    if (excludedIds.length === 0) return

    setResponse((current) => {
      if (!current) return current
      return {
        ...current,
        accounts: current.accounts.map((account) => ({ ...account, includedInOverview: true }))
      }
    })

    try {
      const result = await setUsageAccountsIncluded(
        excludedIds.map((accountId) => ({ accountId, includedInOverview: true }))
      )
      if (!result.success) {
        throw new Error(result.error ?? t('Could not restore some accounts.'))
      }
    } catch (err) {
      const failedSet = new Set(excludedIds)
      setResponse((current) => {
        if (!current) return current
        return {
          ...current,
          accounts: current.accounts.map((account) =>
            failedSet.has(account.accountId) ? { ...account, includedInOverview: false } : account
          )
        }
      })
      toast.error(err instanceof Error ? err.message : t('Could not restore some accounts.'))
    }
  }, [response, t])

  const handleRangeChange = useCallback((nextRange: UsageRange) => {
    setRange(nextRange)
  }, [])

  const handleRefresh = useCallback(() => {
    void loadAnalytics(range, { force: true, preserveExisting: response !== null })
  }, [loadAnalytics, range, response])

  return (
    <div id="setting-usage-analytics" className="flex flex-col gap-6">
      <UsageToolbar
        scope={view?.scope ?? 'overview'}
        selectedAccount={view?.selectedAccount ?? null}
        accounts={response?.accounts ?? []}
        includedCount={view?.includedAccounts ?? 0}
        range={range}
        updatedAtMs={response?.updatedAtMs ?? null}
        refreshing={refreshing}
        disabled={loading && !response}
        onSelectScope={setScope}
        onSelectRange={handleRangeChange}
        onRefresh={handleRefresh}
        onToggleAccountIncluded={(accountId, included) => {
          void handleToggleIncluded(accountId, included)
        }}
      />

      {loading && !response ? (
        <UsageLoadingSkeleton />
      ) : error && !response ? (
        <SettingsNotice tone="warning">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span>{error}</span>
            <Button type="button" size="xs" variant="secondary" onClick={handleRefresh}>
              {t('Try again')}
            </Button>
          </div>
        </SettingsNotice>
      ) : view?.hasNoAccounts ? (
        <SettingsEmptyState
          icon={<BarChart3 size={22} />}
          title={t('No usage recorded yet')}
          description={t(
            'Start an agent chat or run a supported CLI and historical token consumption and cost analytics will appear here.'
          )}
          action={
            <Button type="button" size="xs" variant="secondary" onClick={handleRefresh}>
              {t('Refresh')}
            </Button>
          }
        />
      ) : view && response ? (
        <>
          {view.allExcluded && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border-[0.5px] border-border bg-foreground/[0.02] px-3.5 py-2.5 text-xs text-secondary-foreground"
            >
              <span>{t('No accounts are currently included in the overview.')}</span>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                onClick={() => void handleRestoreAll()}
              >
                {t('Restore all')}
              </Button>
            </div>
          )}

          <UsageKpiStrip view={view} />

          <UsageDataPlane view={view} range={response.range} />

          {view.selectedAccount ? (
            <UsageDrilldownCards
              account={view.selectedAccount}
              nowMs={response.updatedAtMs || Date.now()}
            />
          ) : (
            <UsageAccountsCard
              accounts={response.accounts}
              includedCount={view.includedAccounts}
              includedSessions={view.sessions}
              sortBy={sortBy}
              onSortChange={setSortBy}
              onSelectAccount={setScope}
              onToggleIncluded={(accountId, included) => {
                void handleToggleIncluded(accountId, included)
              }}
            />
          )}
        </>
      ) : null}
    </div>
  )
}

function UsageLoadingSkeleton(): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6" aria-hidden="true" data-testid="usage-loading-skeleton">
      <div className="grid grid-cols-2 gap-5 border-y-[0.5px] border-border py-5 @[44rem]/settings:grid-cols-4">
        {[0, 1, 2, 3].map((slot) => (
          <div key={slot} className="flex flex-col gap-2">
            <Skeleton className="h-3.5 w-20" />
            <Skeleton className="h-7 w-24" />
            <Skeleton className="h-3.5 w-32" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-7 @[48rem]/settings:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-28 w-full" />
        </div>
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-2 w-full rounded-full" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-full" />
        </div>
      </div>
      <div className="flex flex-col gap-2.5">
        <Skeleton className="h-4 w-36" />
        <Skeleton className="h-40 w-full rounded-lg" />
      </div>
    </div>
  )
}
