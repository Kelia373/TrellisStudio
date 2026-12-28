import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionUsage } from '@/lib/acp-api'
import { useAppSettingsStore } from '@/stores/app-settings-store'

// Real zh-CN desktop-host expectations for the same values as the en-US
// component suite. Pin only this companion test file to zh-CN.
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

const mobileShellRef = vi.hoisted(() => ({ current: false }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => mobileShellRef.current
}))

import { ContextUsageIndicator } from './ContextUsageIndicator'

function usage(overrides: Partial<SessionUsage> = {}): SessionUsage {
  return {
    used: 50_000,
    size: 200_000,
    baselineUsed: 10_000,
    updatedAt: 1,
    source: 'reported',
    ...overrides
  }
}

const MESSAGES = [{ role: 'user' }, { role: 'assistant' }]

beforeEach(() => {
  mobileShellRef.current = false
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

afterEach(() => {
  cleanup()
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

describe('ContextUsageIndicator (zh-CN desktop host)', () => {
  it('uses real zh-CN token units for the same context values and USD cost', () => {
    render(
      <ContextUsageIndicator
        usage={usage({ cost: { amount: 0.42, currency: 'USD' } })}
        messages={MESSAGES}
      />
    )

    const ring = screen.getByRole('button', {
      name: 'Context 25%, 5万 of 20万 tokens'
    })
    fireEvent.click(ring)

    const popover = screen.getByRole('dialog')
    expect(within(popover).getByText('25% used')).toBeInTheDocument()
    expect(within(popover).getByTestId('context-left')).toHaveTextContent('15万 left')
    expect(within(popover).getByText('Reported cost')).toBeInTheDocument()
    expect(within(popover).getByText('US$0.42')).toBeInTheDocument()
  })

  it('keeps zh-CN token units in the 80% warning label', () => {
    render(<ContextUsageIndicator usage={usage({ used: 160_000 })} messages={MESSAGES} />)

    expect(
      screen.getByRole('button', {
        name: 'Context 80%, 16万 of 20万 tokens, nearing the limit'
      })
    ).toHaveAttribute('data-warning', 'true')
  })

  it('formats token breakdown counts in zh-CN units and keeps estimation honest', () => {
    render(
      <ContextUsageIndicator
        usage={null}
        effectiveUsage={usage({ used: 50_000, size: 200_000, estimated: true })}
        tokenBreakdown={{
          totalTokens: 50_000,
          estimated: true,
          segments: [
            { key: 'systemAndTools', tokens: 20_000, percent: 40 },
            { key: 'injectedContext', tokens: 0, percent: 0 },
            { key: 'skills', tokens: 0, percent: 0 },
            { key: 'userMessages', tokens: 10_000, percent: 20 },
            { key: 'toolCalls', tokens: 20_000, percent: 40 },
            { key: 'thinking', tokens: 0, percent: 0 },
            { key: 'assistantReply', tokens: 0, percent: 0 }
          ]
        }}
        messages={MESSAGES}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Context 25%, 5万 of 20万 tokens' }))
    const popover = screen.getByRole('dialog')
    expect(within(popover).getByTestId('context-estimated-badge')).toHaveTextContent('Estimated')
    expect(within(popover).getByTestId('token-breakdown-donut')).toHaveTextContent('5万')
    expect(popover.querySelector('[data-segment-row="toolCalls"]')).toHaveTextContent('≈2万')
  })
})

describe('ContextUsageIndicator (zh-CN UI language)', () => {
  beforeEach(() => {
    useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
  })

  it('localizes ring aria-label, used percent, remaining tokens, and popover copy without leftover English', () => {
    render(
      <ContextUsageIndicator
        usage={usage({
          cost: { amount: 0.42, currency: 'USD' },
          cacheReadTokens: 40_000,
          uncachedInputTokens: 10_000,
          cacheHitRate: 0.8
        })}
        messages={MESSAGES}
        onCompact={vi.fn()}
      />
    )

    const ring = screen.getByRole('button', {
      name: '上下文 25%，已用 5万 / 20万 Token'
    })
    fireEvent.click(ring)

    const popover = screen.getByRole('dialog')
    expect(within(popover).getByText('上下文窗口')).toBeInTheDocument()
    expect(within(popover).getByText('已用 25%')).toBeInTheDocument()
    expect(within(popover).getByTestId('context-left')).toHaveTextContent('剩余 15万')
    expect(within(popover).getByText('缓存命中率')).toBeInTheDocument()
    expect(within(popover).getByText('报告费用')).toBeInTheDocument()
    expect(within(popover).getByRole('button', { name: '压缩上下文' })).toBeInTheDocument()

    // Ensure RollingText's visible spans and the entire popover contain no leftover English labels.
    const text = popover.textContent ?? ''
    expect(text).not.toContain('% used')
    expect(text).not.toContain('left')
    expect(text).not.toContain('Context window')
    expect(text).not.toContain('Reported cost')
    expect(text).not.toContain('Cache hit rate')
  })

  it('handles 0%, high-usage warning (>=80%), and 100% (0 left) boundary states in zh-CN', () => {
    const zeroView = render(
      <ContextUsageIndicator
        usage={usage({ used: 100, size: 200_000, baselineUsed: 0 })}
        messages={MESSAGES}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '上下文 0%，已用 100 / 20万 Token' }))
    const zeroPopover = screen.getByRole('dialog')
    expect(within(zeroPopover).getByText('已用 0%')).toBeInTheDocument()
    expect(within(zeroPopover).getByTestId('context-left')).toHaveTextContent('剩余 20万')
    expect(zeroPopover.textContent ?? '').not.toMatch(/% used|\bleft\b/)
    zeroView.unmount()

    const warnView = render(
      <ContextUsageIndicator usage={usage({ used: 170_000, size: 200_000 })} messages={MESSAGES} />
    )
    const warnRing = screen.getByRole('button', {
      name: '上下文 85%，已用 17万 / 20万 Token，接近上限'
    })
    expect(warnRing).toHaveAttribute('data-warning', 'true')
    fireEvent.click(warnRing)
    const warnPopover = screen.getByRole('dialog')
    expect(within(warnPopover).getByText('已用 85%')).toBeInTheDocument()
    expect(within(warnPopover).getByTestId('context-left')).toHaveTextContent('接近上限 · 剩余 3万')
    expect(warnPopover.textContent ?? '').not.toMatch(/% used|\bleft\b|Nearing the limit/)
    warnView.unmount()

    render(
      <ContextUsageIndicator usage={usage({ used: 200_000, size: 200_000 })} messages={MESSAGES} />
    )
    const fullRing = screen.getByRole('button', {
      name: '上下文 100%，已用 20万 / 20万 Token，接近上限'
    })
    fireEvent.click(fullRing)
    const fullPopover = screen.getByRole('dialog')
    expect(within(fullPopover).getByText('已用 100%')).toBeInTheDocument()
    expect(within(fullPopover).getByTestId('context-left')).toHaveTextContent('接近上限 · 剩余 0')
    expect(fullPopover.textContent ?? '').not.toMatch(/% used|\bleft\b|Nearing the limit/)
  })

  it('localizes mobile bottom sheet title, used percent, and remaining tokens in zh-CN', () => {
    mobileShellRef.current = true
    render(
      <ContextUsageIndicator
        usage={null}
        effectiveUsage={usage({ used: 50_000, size: 200_000, estimated: true })}
        messages={MESSAGES}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '上下文 25%，已用 5万 / 20万 Token' }))
    const sheet = screen.getByRole('dialog', { name: '上下文窗口' })
    expect(within(sheet).getByText('已用 25%')).toBeInTheDocument()
    expect(within(sheet).getByTestId('context-estimated-badge')).toHaveTextContent('估算')
    expect(within(sheet).getByTestId('context-left')).toHaveTextContent('剩余 15万')
    expect(sheet.textContent ?? '').not.toMatch(/% used|\bleft\b/)
  })

  it('localizes token breakdown, turn telemetry metrics, cache tooltip, tracks, and collapsed summary in zh-CN', () => {
    render(
      <ContextUsageIndicator
        usage={null}
        effectiveUsage={usage({ used: 50_000, size: 200_000, estimated: true })}
        tokenBreakdown={{
          totalTokens: 50_000,
          estimated: true,
          segments: [
            { key: 'systemAndTools', tokens: 20_000, percent: 40 },
            { key: 'injectedContext', tokens: 0, percent: 0 },
            { key: 'skills', tokens: 0, percent: 0 },
            { key: 'userMessages', tokens: 10_000, percent: 20 },
            { key: 'toolCalls', tokens: 20_000, percent: 40 },
            { key: 'thinking', tokens: 0, percent: 0 },
            { key: 'assistantReply', tokens: 0, percent: 0 }
          ]
        }}
        turnTelemetry={{
          startedAt: 1_000,
          firstTokenAt: 2_500,
          endedAt: 11_000,
          ttftMs: 1_500,
          endToEndMs: 10_000,
          outputTokens: 600,
          modelActiveMs: 3_000,
          toolActiveMs: 5_500,
          otherMs: 1_500,
          modelTps: 200,
          endToEndTps: 60,
          cacheHitRate: 0.85,
          cacheReadTokens: 40_000,
          spans: {
            model: [{ start: 0.15, end: 0.45 }],
            tool: [{ start: 0.45, end: 1 }],
            other: [{ start: 0, end: 0.15 }]
          }
        }}
        messages={MESSAGES}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: '上下文 25%，已用 5万 / 20万 Token' }))
    const popover = screen.getByRole('dialog')

    expect(within(popover).getByTestId('context-estimated-note')).toHaveTextContent(
      '该智能体未上报精确用量，当前为本地估算。'
    )
    expect(within(popover).getByTestId('token-breakdown-section')).toHaveAttribute(
      'aria-label',
      'Token 结构'
    )
    expect(within(popover).getByRole('img', { name: 'Token 分布，共 5万' })).toBeInTheDocument()
    expect(within(popover).getByText('系统与工具定义')).toBeInTheDocument()
    expect(within(popover).getByText('工具调用')).toBeInTheDocument()

    const telemetry = within(popover).getByTestId('turn-telemetry-section')
    expect(telemetry).toHaveAttribute('aria-label', '轮次性能')
    expect(within(popover).getByTestId('telemetry-ttft')).toHaveTextContent('1.5秒')
    expect(within(popover).getByTestId('telemetry-model-tps')).toHaveTextContent('200.0 Token/秒')
    expect(within(popover).getByTestId('telemetry-e2e-tps')).toHaveTextContent('60.0 Token/秒')
    expect(within(popover).getByTestId('telemetry-e2e-ms')).toHaveTextContent('10.0秒')
    expect(within(popover).getByTestId('telemetry-cache-hit')).toHaveAttribute(
      'title',
      '已缓存 4万'
    )
    const tracks = within(popover).getByTestId('turn-telemetry-tracks')
    expect(tracks).toHaveTextContent('运行时间分布')
    expect(tracks).toHaveTextContent('模型')
    expect(tracks).toHaveTextContent('工具')
    expect(tracks).toHaveTextContent('其他')
    expect(tracks).toHaveTextContent('3.0秒')
    expect(tracks).toHaveTextContent('5.5秒')

    // Collapse turn telemetry and verify the summary joins localized values cleanly.
    const toggle = within(telemetry).getByRole('button', { name: /最近一轮性能/ })
    fireEvent.click(toggle)
    expect(toggle).toHaveTextContent('1.5秒 · 200.0 Token/秒')
    expect(popover.textContent ?? '').not.toMatch(/% used|\bleft\b|tok\/s/)
  })
})
