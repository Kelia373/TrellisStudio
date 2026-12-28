import type { AntigravityAccountUsage } from '@shared/types/antigravity-accounts.types'
import { describe, expect, it } from 'vitest'
import {
  antigravityChipUsage,
  antigravityResetSeconds,
  antigravityWindowLabel,
  primaryAntigravityWindow
} from './antigravity-usage-format'

const usage = (windows: AntigravityAccountUsage['windows']): AntigravityAccountUsage => ({
  accountId: 'default',
  status: 'ok',
  planType: 'Google AI Pro',
  windows,
  checkedAt: 1,
  message: null
})

const model = (
  modelId: string,
  percent: number,
  resetsAt: string | null = null,
  label = ''
): AntigravityAccountUsage['windows'][number] => ({
  kind: 'model',
  label,
  modelId,
  percent,
  resetsAt
})

describe('antigravity usage format', () => {
  it('names a window after its model, else its id', () => {
    expect(antigravityWindowLabel(model('gemini-3-pro', 1, null, 'Gemini 3 Pro'))).toBe(
      'Gemini 3 Pro'
    )
    expect(antigravityWindowLabel(model('gemini-3-flash', 1))).toBe('gemini-3-flash')
  })

  it('compacts long host window labels into group and cadence', () => {
    expect(
      antigravityWindowLabel(
        model('3p-weekly', 1, null, 'Claude and GPT models · Weekly Limit Remaining')
      )
    ).toBe('Claude / GPT · Weekly')
    expect(
      antigravityWindowLabel(model('claude-5h', 1, null, 'Claude and GPT models · 5-hour limit'))
    ).toBe('Claude / GPT · 5-hour')
    expect(
      antigravityWindowLabel(
        model('gemini-weekly', 1, null, 'Gemini Models · Weekly Limit Remaining')
      )
    ).toBe('Gemini · Weekly')
    expect(
      antigravityWindowLabel(
        model('gemini-5h', 1, null, 'Gemini Models · Five Hour Limit Remaining')
      )
    ).toBe('Gemini · 5-hour')
    expect(antigravityWindowLabel(model('gemini-weekly', 1, null, 'Gemini · Weekly'))).toBe(
      'Gemini · Weekly'
    )
  })

  it('picks the most used model', () => {
    const read = usage([model('flash', 40, null, 'Flash'), model('pro', 91, null, 'Pro')])
    expect(primaryAntigravityWindow(read)?.modelId).toBe('pro')
    expect(antigravityChipUsage(read)?.main).toMatchObject({
      short: '',
      label: 'Pro',
      percent: 91
    })
    expect(antigravityChipUsage(read)?.other).toBeNull()
  })

  it('uses a short cadence tag for five-hour and weekly windows', () => {
    for (const window of [
      model('gemini-5h', 12, null, 'Gemini Models · Five Hour Limit Remaining'),
      model('claude-5h', 12, null, 'Claude and GPT models · 5-hour limit'),
      model('five_hour', 12)
    ]) {
      const main = antigravityChipUsage(usage([window]))?.main
      expect(main?.short).toBe('5h')
      expect(main?.percent).toBe(12)
    }

    for (const window of [
      model('3p-weekly', 50, null, 'Claude and GPT models · Weekly Limit Remaining'),
      model('gemini-weekly', 50, null, 'Weekly'),
      model('custom-week', 50),
      model('gemini-7d', 50)
    ]) {
      const main = antigravityChipUsage(usage([window]))?.main
      expect(main?.short).toBe('Wk')
      expect(main?.percent).toBe(50)
    }
  })

  it('keeps the full model label out of the chip and falls back to a bare percent', () => {
    const read = usage([
      model('gemini-pro', 60, null, 'Claude and GPT models · Weekly Limit Remaining')
    ])
    const main = antigravityChipUsage(read)?.main
    expect(main?.short).not.toContain('Claude')
    expect(main?.label).toBe('Claude / GPT · Weekly')
    expect(antigravityChipUsage(usage([model('daily', 60, null, 'Daily')]))?.main).toMatchObject({
      short: '',
      percent: 60
    })
  })

  it('skips a model whose quota has already reset', () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const future = new Date(Date.now() + 3_600_000).toISOString()
    const read = usage([model('pro', 100, past), model('flash', 80, future)])
    expect(primaryAntigravityWindow(read)?.modelId).toBe('flash')
    expect(antigravityResetSeconds(read.windows[1])).toBe(Math.floor(Date.parse(future) / 1000))
  })

  it('has no window when the read is not ok or empty', () => {
    expect(primaryAntigravityWindow({ ...usage([]), status: 'signed_out' })).toBeNull()
    expect(antigravityChipUsage(usage([]))).toBeNull()
  })
})
