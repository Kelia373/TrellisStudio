import { afterAll, describe, expect, it, vi } from 'vitest'

// Real zh-CN cross-year expectations for the same dates as the en-US desktop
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

import { formatDateTime } from './automation-format'

describe('formatDateTime (zh-CN desktop host)', () => {
  it('names the year only for the same dates outside the current year', () => {
    vi.useFakeTimers({ now: new Date(2026, 9, 31, 12, 0), toFake: ['Date'] })
    try {
      expect(formatDateTime(new Date(2026, 10, 2, 9, 0).getTime())).toBe('11月2日周一 9:00')
      expect(formatDateTime(new Date(2027, 0, 4, 9, 0).getTime())).toBe('2027年1月4日周一 9:00')
    } finally {
      vi.useRealTimers()
    }
  })
})
