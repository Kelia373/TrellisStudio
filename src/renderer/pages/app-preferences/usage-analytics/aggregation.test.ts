import { describe, expect, it } from 'vitest'
import type { UsageAnalyticsAccount, UsageAnalyticsResponse } from '@/lib/usage-analytics'
import {
  aggregateUsageView,
  formatCompactTokens,
  formatPercent,
  formatRelativeTimeMs,
  formatShortDate,
  formatUsd,
  providerDisplayName,
  providerIconKey,
  sortAccounts
} from './aggregation'

function makeAccount(overrides: Partial<UsageAnalyticsAccount> = {}): UsageAnalyticsAccount {
  return {
    accountId: 'codex:work',
    provider: 'codex',
    accountLabel: 'work@trellis.dev',
    source: 'merged',
    includedInOverview: true,
    sessions: 10,
    turns: 200,
    activeDays: 5,
    workingDurationMs: 3_600_000,
    tokens: {
      cached: 9_000_000,
      freshInput: 1_000_000,
      output: 200_000,
      reasoning: 50_000,
      total: 10_250_000
    },
    cost: {
      cached: 1.0,
      freshInput: 2.0,
      output: 3.0,
      reasoning: 0.5,
      total: 6.5
    },
    cacheSavedCost: 12.0,
    hasUnknownPricing: false,
    estimated: false,
    dailySeries: [
      { date: '2026-12-23', tokens: 2_000_000, cost: 1.5, sessions: 2 },
      { date: '2026-12-25', tokens: 8_250_000, cost: 5.0, sessions: 8 }
    ],
    models: [{ modelId: 'gpt-5.3-codex', tokens: 10_250_000, cacheHitRate: 0.9, cost: 6.5 }],
    projects: [
      {
        projectName: 'TrellisStudio',
        sessions: 10,
        turns: 200,
        tokens: 10_250_000,
        cost: 6.5,
        lastActiveAtMs: Date.UTC(2026, 11, 25, 18, 0)
      }
    ],
    ...overrides
  }
}

describe('aggregateUsageView', () => {
  const nowMs = new Date(2026, 11, 25, 18, 30).getTime()

  it('sums only included accounts in overview mode and computes cache hit rate and peak day', () => {
    const codex = makeAccount()
    const claude = makeAccount({
      accountId: 'claude:personal',
      provider: 'claude',
      accountLabel: 'personal@gmail.com',
      includedInOverview: true,
      sessions: 4,
      turns: 80,
      tokens: {
        cached: 3_000_000,
        freshInput: 1_000_000,
        output: 300_000,
        reasoning: 100_000,
        total: 4_400_000
      },
      cost: { cached: 0.5, freshInput: 1.5, output: 2.5, reasoning: 0.5, total: 5.0 },
      cacheSavedCost: 4.5,
      dailySeries: [{ date: '2026-12-25', tokens: 4_400_000, cost: 5.0, sessions: 4 }]
    })
    const excluded = makeAccount({
      accountId: 'antigravity:dev',
      provider: 'antigravity',
      accountLabel: 'dev@workspace.io',
      includedInOverview: false,
      tokens: { cached: 5_000_000, freshInput: 0, output: 0, reasoning: 0, total: 5_000_000 },
      cost: null,
      hasUnknownPricing: true
    })

    const response: UsageAnalyticsResponse = {
      updatedAtMs: nowMs,
      trackingSince: '2026-11-25',
      range: '30d',
      accounts: [codex, claude, excluded]
    }

    const view = aggregateUsageView(response, 'overview', nowMs)

    expect(view.totalAccounts).toBe(3)
    expect(view.includedAccounts).toBe(2)
    expect(view.hasNoAccounts).toBe(false)
    expect(view.allExcluded).toBe(false)
    expect(view.tokens.total).toBe(14_650_000)
    expect(view.cost?.total).toBeCloseTo(11.5)
    expect(view.cacheSavedCost).toBeCloseTo(16.5)
    expect(view.hasUnknownPricing).toBe(false)
    // 12M cached / 14M input
    expect(view.cacheHitRate).toBeCloseTo((12 / 14) * 100, 3)
    expect(view.sessions).toBe(14)
    expect(view.turns).toBe(280)
    expect(view.activeDays).toBe(2)
    expect(view.peakDay).toEqual({ date: '2026-12-25', tokens: 12_650_000 })
    expect(view.heatmap).toHaveLength(35)
    expect(view.heatmap[view.heatmap.length - 1]).toEqual(
      expect.objectContaining({ date: '2026-12-25', tokens: 12_650_000, level: 4, sessions: 12 })
    )
    expect(view.segments.map((s) => s.key)).toEqual(['cached', 'freshInput', 'output', 'reasoning'])
  })

  it('drills into a single account even when excluded from overview', () => {
    const excluded = makeAccount({
      accountId: 'antigravity:dev',
      provider: 'antigravity',
      includedInOverview: false,
      cost: null,
      cacheSavedCost: null,
      hasUnknownPricing: true,
      dailySeries: [{ date: '2026-12-24', tokens: 1_500_000, cost: null, sessions: 3 }]
    })

    const response: UsageAnalyticsResponse = {
      updatedAtMs: nowMs,
      trackingSince: null,
      range: '7d',
      accounts: [makeAccount(), excluded]
    }

    const view = aggregateUsageView(response, 'antigravity:dev', nowMs)
    expect(view.selectedAccount?.accountId).toBe('antigravity:dev')
    expect(view.allExcluded).toBe(false)
    expect(view.cost).toBeNull()
    expect(view.hasUnknownPricing).toBe(true)
    expect(view.heatmap).toHaveLength(7)
  })

  it('flags allExcluded when accounts exist but none are included in overview', () => {
    const response: UsageAnalyticsResponse = {
      updatedAtMs: nowMs,
      trackingSince: null,
      range: '90d',
      accounts: [makeAccount({ includedInOverview: false })]
    }

    const view = aggregateUsageView(response, 'overview', nowMs)
    expect(view.hasNoAccounts).toBe(false)
    expect(view.allExcluded).toBe(true)
    expect(view.tokens.total).toBe(0)
    expect(view.cost).toBeNull()
    expect(view.cacheHitRate).toBeNull()
    expect(view.heatmap).toHaveLength(91)
  })

  it('flags hasNoAccounts when the account list is empty', () => {
    const response: UsageAnalyticsResponse = {
      updatedAtMs: nowMs,
      trackingSince: null,
      range: 'all',
      accounts: []
    }
    const view = aggregateUsageView(response, 'overview', nowMs)
    expect(view.hasNoAccounts).toBe(true)
    expect(view.allExcluded).toBe(false)
    expect(view.rangeDays).toBeNull()
  })
})

describe('sortAccounts and formatters', () => {
  it('sorts accounts by tokens or cost with null costs last', () => {
    const highTokensNoPrice = makeAccount({
      accountId: 'a',
      tokens: { cached: 0, freshInput: 50_000_000, output: 0, reasoning: 0, total: 50_000_000 },
      cost: null
    })
    const pricey = makeAccount({
      accountId: 'b',
      tokens: { cached: 0, freshInput: 5_000_000, output: 0, reasoning: 0, total: 5_000_000 },
      cost: { cached: 0, freshInput: 25, output: 0, reasoning: 0, total: 25 }
    })

    expect(sortAccounts([pricey, highTokensNoPrice], 'tokens').map((a) => a.accountId)).toEqual([
      'a',
      'b'
    ])
    expect(sortAccounts([highTokensNoPrice, pricey], 'cost').map((a) => a.accountId)).toEqual([
      'b',
      'a'
    ])
  })

  it('formats tokens, costs, percentages, dates, and provider metadata cleanly', () => {
    expect(formatCompactTokens(0)).toBe('0')
    expect(formatCompactTokens(46_200)).toBe('46.2k')
    expect(formatCompactTokens(52_600_000)).toBe('52.6M')
    expect(formatCompactTokens(1_240_000_000)).toBe('1.24B')

    expect(formatUsd(null)).toBe('—')
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(0.002)).toBe('<$0.01')
    expect(formatUsd(14.82, { prefixTilde: true })).toBe('~$14.82')

    expect(formatPercent(null)).toBe('—')
    expect(formatPercent(96.24)).toBe('96.2%')
    expect(formatPercent(99.97)).toBe('99.97%')
    expect(formatPercent(100)).toBe('100.0%')

    expect(formatShortDate('2026-12-18', 'zh-CN')).toBe('12月18日')
    expect(formatShortDate('2026-12-18', 'en')).toBe('Dec 18')

    const now = Date.UTC(2026, 11, 25, 18, 0)
    expect(formatRelativeTimeMs(now - 5 * 60_000, 'zh-CN', now)).toBe('5 分钟前')
    expect(formatRelativeTimeMs(now - 2 * 3_600_000, 'en', now)).toBe('2h ago')

    expect(providerDisplayName('claude')).toBe('Claude')
    expect(providerDisplayName('opencode')).toBe('OpenCode')
    expect(providerIconKey('codex')).toBe('acp:codex-acp')
    expect(providerIconKey('antigravity')).toBe('acp:antigravity-acp')
  })
})
