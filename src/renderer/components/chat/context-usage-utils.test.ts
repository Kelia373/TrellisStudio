import { afterAll, describe, expect, it, vi } from 'vitest'

// This desktop suite pins English expectations to the en-US locale it asserts,
// instead of depending on the Windows host language. Scoped to this file and
// restored after the suite.
const restoreIntl = vi.hoisted(() => {
  const OriginalNumberFormat = Intl.NumberFormat
  const OriginalDateTimeFormat = Intl.DateTimeFormat
  function LocaleNumberFormat(locales?: string | string[], options?: Intl.NumberFormatOptions) {
    return new OriginalNumberFormat(locales === undefined ? 'en-US' : locales, options)
  }
  function LocaleDateTimeFormat(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
    return new OriginalDateTimeFormat(locales === undefined ? 'en-US' : locales, options)
  }
  Intl.NumberFormat = LocaleNumberFormat as unknown as typeof Intl.NumberFormat
  Intl.DateTimeFormat = LocaleDateTimeFormat as unknown as typeof Intl.DateTimeFormat
  return () => {
    Intl.NumberFormat = OriginalNumberFormat
    Intl.DateTimeFormat = OriginalDateTimeFormat
  }
})
afterAll(() => restoreIntl())

import {
  contextUsageBreakdown,
  contextUsagePercent,
  conversationUsageMetrics,
  displayedUsagePercent,
  formatReportedCost,
  formatTokenCount,
  isDisplayableSessionUsage,
  nextContextWarning,
  shouldShowSessionUsage
} from './context-usage-utils'

const bootstrapUsage = {
  used: 22_258,
  size: 200_000,
  baselineUsed: 22_258,
  updatedAt: 1,
  source: 'reported' as const
}

describe('context-usage-utils', () => {
  it('formats compact token counts', () => {
    expect(formatTokenCount(842)).toBe('842')
    expect(formatTokenCount(31_400)).toMatch(/31[.,]4K/)
    expect(formatTokenCount(31_400)).toBe('31.4K')
    expect(formatTokenCount(1_200_000)).toBe('1.2M')
  })

  it('formats reported cost in USD for the en-US desktop expectations', () => {
    expect(formatReportedCost(0.42, 'USD')).toBe('$0.42')
  })

  it('computes capped percentage', () => {
    expect(contextUsagePercent(50_000, 200_000)).toBe(25)
    expect(contextUsagePercent(250_000, 200_000)).toBe(100)
  })

  it('subtracts bootstrap from ACP used totals', () => {
    const metrics = conversationUsageMetrics({
      ...bootstrapUsage,
      used: 22_300
    })
    expect(metrics.conversationUsed).toBe(42)
    expect(metrics.conversationSize).toBe(200_000 - 22_258)
    expect(metrics.percent).toBeLessThan(1)
  })

  it('hides OpenCode-style bootstrap-only empty chats', () => {
    expect(shouldShowSessionUsage(bootstrapUsage, [])).toBeNull()
    expect(shouldShowSessionUsage(bootstrapUsage, [{ role: 'assistant', blocks: [] }])).toBeNull()
  })

  it('shows any conversation growth above the baseline, even below 1%', () => {
    // Command Code reports its first usage after turn one (baseline 0), and a
    // small first conversation on a large window is still real usage.
    const commandCode = {
      used: 600,
      size: 1_000_000,
      baselineUsed: 0,
      updatedAt: 1,
      source: 'reported' as const
    }
    const messages = [{ role: 'user', blocks: [{ type: 'text', text: 'hi' }], timestamp: 1 }]
    expect(shouldShowSessionUsage(commandCode, messages)).toEqual(commandCode)

    // A bootstrap baseline that grew by any positive delta is also shown now.
    const grown = { ...bootstrapUsage, used: 22_280 }
    expect(shouldShowSessionUsage(grown, messages)).toEqual(grown)
  })

  it('shows when conversation fill reaches 1%', () => {
    const usage = {
      ...bootstrapUsage,
      used: 22_258 + Math.ceil(0.01 * (200_000 - 22_258))
    }
    expect(shouldShowSessionUsage(usage, [{ role: 'user', blocks: [], timestamp: 1 }])).toEqual(
      usage
    )
  })

  it('accepts valid reported usage only', () => {
    expect(isDisplayableSessionUsage(bootstrapUsage)).toBe(true)
    expect(isDisplayableSessionUsage(null)).toBe(false)
    expect(
      isDisplayableSessionUsage({
        used: 1,
        size: 0,
        baselineUsed: 0,
        updatedAt: 1,
        source: 'reported'
      })
    ).toBe(false)
  })
})

describe('nextContextWarning', () => {
  it('turns on at 80, holds between 78 and 80, and clears below 78, on the rounded percent', () => {
    expect(nextContextWarning(false, 79.4)).toBe(false)
    expect(nextContextWarning(false, 79.5)).toBe(true)
    expect(nextContextWarning(true, 77.5)).toBe(true)
    expect(nextContextWarning(true, 77.4)).toBe(false)
  })
})

describe('contextUsageBreakdown', () => {
  it('splits used tokens into setup and conversation and reports tokens left', () => {
    const result = contextUsageBreakdown({
      used: 50_000,
      size: 200_000,
      baselineUsed: 10_000,
      updatedAt: 1,
      source: 'reported'
    })
    expect(result).toEqual({
      setupTokens: 10_000,
      conversationTokens: 40_000,
      setupFraction: 0.05,
      conversationFraction: 0.2,
      left: 150_000
    })
  })

  it('clamps a baseline above used and used above size', () => {
    const result = contextUsageBreakdown({
      used: 250_000,
      size: 200_000,
      baselineUsed: 300_000,
      updatedAt: 1,
      source: 'reported'
    })
    expect(result.setupTokens).toBe(200_000)
    expect(result.conversationTokens).toBe(0)
    expect(result.left).toBe(0)
  })
})

describe('displayedUsagePercent', () => {
  it('counts setup tokens, so it matches the bar', () => {
    expect(
      displayedUsagePercent({
        used: 50_000,
        size: 200_000,
        baselineUsed: 10_000,
        updatedAt: 1,
        source: 'reported'
      })
    ).toBe(25)
  })

  it('is 0 for an empty window and caps at 100', () => {
    expect(
      displayedUsagePercent({
        used: 10,
        size: 0,
        baselineUsed: 0,
        updatedAt: 1,
        source: 'reported'
      })
    ).toBe(0)
    expect(
      displayedUsagePercent({
        used: 250_000,
        size: 200_000,
        baselineUsed: 0,
        updatedAt: 1,
        source: 'reported'
      })
    ).toBe(100)
  })
})
