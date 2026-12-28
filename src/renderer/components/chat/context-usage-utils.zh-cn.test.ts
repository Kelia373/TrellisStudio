import { afterAll, describe, expect, it, vi } from 'vitest'

// Real Chinese-host expectations for the same desktop values as the en-US
// suite. Pin only this companion test file to zh-CN and restore afterwards.
const restoreIntl = vi.hoisted(() => {
  const OriginalNumberFormat = Intl.NumberFormat
  const OriginalDateTimeFormat = Intl.DateTimeFormat
  function LocaleNumberFormat(locales?: string | string[], options?: Intl.NumberFormatOptions) {
    return new OriginalNumberFormat(locales === undefined ? 'zh-CN' : locales, options)
  }
  function LocaleDateTimeFormat(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
    return new OriginalDateTimeFormat(locales === undefined ? 'zh-CN' : locales, options)
  }
  Intl.NumberFormat = LocaleNumberFormat as unknown as typeof Intl.NumberFormat
  Intl.DateTimeFormat = LocaleDateTimeFormat as unknown as typeof Intl.DateTimeFormat
  return () => {
    Intl.NumberFormat = OriginalNumberFormat
    Intl.DateTimeFormat = OriginalDateTimeFormat
  }
})
afterAll(() => restoreIntl())

import { formatReportedCost, formatTokenCount } from './context-usage-utils'

describe('context-usage-utils (zh-CN desktop host)', () => {
  it('formats the same compact token counts with real zh-CN units', () => {
    expect(formatTokenCount(842)).toBe('842')
    expect(formatTokenCount(31_400)).toBe('3.1万')
    expect(formatTokenCount(1_200_000)).toBe('120万')
  })

  it('formats the same USD cost in the zh-CN currency style', () => {
    expect(formatReportedCost(0.42, 'USD')).toBe('US$0.42')
  })
})
