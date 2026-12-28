/**
 * Usage analytics API client (settings → usage monitoring).
 *
 * The host merges two read-only sources (Trellis' persisted sessions and local
 * CLI logs) into per-account slices. The caller can show the overview KPIs by
 * summing accounts where `includedInOverview` is true, and drill into any one
 * account without another request.
 *
 * Responses use the repo's `IpcBody` envelope, so these helpers resolve to
 * `IpcResult<...>` exactly like the other `web-*-api` facets.
 */

import type { IpcResult } from '@shared/types/ipc.types'
import { getJson, putJson } from './ipc/http'
import { invokeIpc } from './ipc/tauri'
import { isTauriContext } from './tauri-runtime'

export type UsageRange = '7d' | '30d' | '90d' | 'all'

export type UsageAnalyticsSource = 'trellis' | 'cli' | 'merged'

export interface UsageAnalyticsTokens {
  cached: number
  freshInput: number
  output: number
  reasoning: number
  total: number
}

export interface UsageAnalyticsCost {
  cached: number
  freshInput: number
  output: number
  reasoning: number
  total: number
}

export interface UsageDailyPoint {
  date: string
  tokens: number
  cost: number | null
  sessions: number
}

export interface UsageModelUsage {
  modelId: string
  tokens: number
  cacheHitRate: number | null
  cost: number | null
}

export interface UsageProjectUsage {
  projectName: string
  sessions: number
  turns: number
  tokens: number
  cost: number | null
  lastActiveAtMs: number
}

export interface UsageAnalyticsAccount {
  accountId: string
  provider: string
  accountLabel: string
  source: UsageAnalyticsSource
  includedInOverview: boolean
  sessions: number
  turns: number
  activeDays: number
  workingDurationMs: number
  tokens: UsageAnalyticsTokens
  cost: UsageAnalyticsCost | null
  cacheSavedCost: number | null
  hasUnknownPricing: boolean
  estimated: boolean
  dailySeries: UsageDailyPoint[]
  models: UsageModelUsage[]
  projects: UsageProjectUsage[]
}

export interface UsageAnalyticsResponse {
  updatedAtMs: number
  trackingSince: string | null
  range: UsageRange
  accounts: UsageAnalyticsAccount[]
}

export interface UsageAnalyticsPreference {
  accountId: string
  includedInOverview: boolean
}

/**
 * Fetch the per-account usage slices for `range`. The host caches the
 * aggregation for 60 seconds; pass `force=true` to rescan immediately.
 */
export function fetchUsageAnalytics(
  range: UsageRange = '30d',
  force = false
): Promise<IpcResult<UsageAnalyticsResponse>> {
  if (isTauriContext()) {
    return invokeIpc<UsageAnalyticsResponse>('usage_analytics_get', { range, force })
  }
  const query = `range=${encodeURIComponent(range)}${force ? '&force=true' : ''}`
  return getJson<UsageAnalyticsResponse>(`/api/usage-analytics?${query}`)
}

/**
 * Persist whether `accountId` counts toward the overview KPIs. The next
 * `fetchUsageAnalytics` (or an optimistic local update) reflects the toggle;
 * the 60-second cache does not need to be invalidated.
 */
export function setUsageAccountIncluded(
  accountId: string,
  included: boolean
): Promise<IpcResult<UsageAnalyticsPreference>> {
  if (isTauriContext()) {
    return invokeIpc<UsageAnalyticsPreference>('usage_analytics_set_preference', {
      accountId,
      includedInOverview: included
    })
  }
  return putJson<UsageAnalyticsPreference>('/api/usage-analytics/preferences', {
    accountId,
    includedInOverview: included
  })
}

/**
 * Persist several accounts' `includedInOverview` flags in one atomic batch
 * write, used by "Restore all" so concurrent single writes cannot overwrite
 * each other.
 */
export function setUsageAccountsIncluded(
  preferences: UsageAnalyticsPreference[]
): Promise<IpcResult<UsageAnalyticsPreference[]>> {
  if (isTauriContext()) {
    return invokeIpc<UsageAnalyticsPreference[]>('usage_analytics_set_preferences', {
      preferences
    })
  }
  return putJson<UsageAnalyticsPreference[]>('/api/usage-analytics/preferences/batch', {
    preferences
  })
}
