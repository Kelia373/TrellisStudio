/**
 * Generic API account quota display component.
 *
 * - Plan window quotas (e.g. MiniMax Coding Plan 5h / weekly windows) reuse
 *   the exact same `ProviderUsageMeters` progress bars, tones and reset times
 *   as OAuth groups.
 * - Pay-as-you-go balances (e.g. DeepSeek / Moonshot / OpenRouter / SiliconFlow)
 *   render a restrained, tabular balance reading.
 * - `unsupported` or missing quota stays completely silent and occupies zero space.
 */

import type { ClaudeUsageWindow } from '@shared/types/claude-accounts.types'
import { useMemo } from 'react'
import { usageTone } from '@/lib/claude-usage-format'
import type { ApiProviderBalance, ApiProviderQuota } from './api-provider-quota'
import { ProviderUsageMeters, type ProviderUsageMeterWindow } from './ProviderUsageMeters'

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  RMB: '¥',
  EUR: '€',
  GBP: '£',
  JPY: '¥'
}

export function formatBalanceAmount(balance: ApiProviderBalance): string {
  if (balance.formatted?.trim()) return balance.formatted.trim()
  const code = balance.currency.trim().toUpperCase()
  const symbol = CURRENCY_SYMBOLS[code]
  const abs = Math.abs(balance.amount)
  const digits = abs >= 100 ? 2 : abs >= 1 ? 2 : abs > 0 ? 4 : 2
  const formattedNumber = balance.amount.toLocaleString(undefined, {
    minimumFractionDigits: Math.min(2, digits),
    maximumFractionDigits: digits
  })
  if (symbol) return `${symbol}${formattedNumber}`
  return code ? `${formattedNumber} ${code}` : formattedNumber
}

export function ApiProviderQuotaView({
  quota
}: {
  quota?: ApiProviderQuota | null
}): React.JSX.Element | null {
  const meterWindows = useMemo<ProviderUsageMeterWindow[]>(() => {
    if (quota?.status !== 'ok' || !quota.windows?.length) return []
    return quota.windows.map((window) => {
      const barWindow: ClaudeUsageWindow = {
        kind: window.id,
        group: null,
        scope: null,
        percent: window.percent,
        resetsAt: window.resetsAt,
        severity: usageTone(window.percent)
      }
      return {
        id: window.id,
        label: window.label,
        percent: window.percent,
        resetsAt: window.resetsAt,
        barWindow
      }
    })
  }, [quota])

  if (!quota) return null
  if (quota.status === 'unsupported') {
    const note = quota.message?.trim()
    if (!note) return null
    return (
      <p
        data-testid="api-quota-unsupported"
        className="mt-1 text-xs leading-4 text-muted-foreground"
      >
        {note}
      </p>
    )
  }

  if (quota.status === 'error') {
    return (
      <p data-testid="api-quota-error" className="mt-1 text-xs leading-4 text-muted-foreground">
        {quota.message?.trim() || 'Quota is not available right now.'}
      </p>
    )
  }

  const hasWindows = meterWindows.length > 0
  const hasBalance = Boolean(quota.balance)
  if (!hasWindows && !hasBalance) return null

  return (
    <div data-testid="api-quota-view" className="mt-1.5 flex min-w-0 flex-col gap-1.5">
      {hasWindows ? <ProviderUsageMeters windows={meterWindows} /> : null}
      {quota.balance ? (
        <div
          data-testid="api-quota-balance"
          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs leading-4"
        >
          <span className="text-muted-foreground">{quota.balance.label || 'Balance'}</span>
          <span className="font-medium tabular-nums text-foreground">
            {formatBalanceAmount(quota.balance)}
          </span>
          {quota.planName ? (
            <span className="truncate text-muted-foreground">· {quota.planName}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
