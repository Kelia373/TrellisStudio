import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { translateText } from '@/lib/i18n'
import type { TurnTelemetrySnapshot } from '../turn-telemetry'
import { TurnTelemetrySection } from './TurnTelemetrySection'

const restoreIntl = vi.hoisted(() => {
  const OriginalNumberFormat = Intl.NumberFormat
  function LocaleNumberFormat(locales?: string | string[], options?: Intl.NumberFormatOptions) {
    return new OriginalNumberFormat(locales === undefined ? 'en-US' : locales, options)
  }
  Intl.NumberFormat = LocaleNumberFormat as unknown as typeof Intl.NumberFormat
  return () => {
    Intl.NumberFormat = OriginalNumberFormat
  }
})
afterAll(() => restoreIntl())
afterEach(() => cleanup())

function sampleTelemetry(overrides: Partial<TurnTelemetrySnapshot> = {}): TurnTelemetrySnapshot {
  return {
    startedAt: 1_000,
    firstTokenAt: 3_100,
    endedAt: 146_600,
    ttftMs: 2_100,
    endToEndMs: 145_600,
    outputTokens: 3_029,
    modelActiveMs: 14_115,
    toolActiveMs: 120_000,
    otherMs: 11_485,
    modelTps: 214.6,
    endToEndTps: 20.8,
    spans: {
      model: [
        { start: 0.02, end: 0.08 },
        { start: 0.92, end: 1 }
      ],
      tool: [
        { start: 0.1, end: 0.45 },
        { start: 0.5, end: 0.88 }
      ],
      other: [
        { start: 0, end: 0.02 },
        { start: 0.45, end: 0.5 }
      ]
    },
    ...overrides
  }
}

describe('TurnTelemetrySection', () => {
  it('displays TTFT, model/e2e TPS, duration, em-dash for unreported cache, and 3-track spans', () => {
    render(<TurnTelemetrySection telemetry={sampleTelemetry()} />)

    expect(screen.getByTestId('telemetry-ttft')).toHaveTextContent('2.1s')
    expect(screen.getByTestId('telemetry-model-tps')).toHaveTextContent('214.6 tok/s')
    expect(screen.getByTestId('telemetry-e2e-tps')).toHaveTextContent('20.8 tok/s')
    expect(screen.getByTestId('telemetry-e2e-ms')).toHaveTextContent('2m 25.6s')
    // Unreported cache must show em-dash, never a fabricated percentage.
    expect(screen.getByTestId('telemetry-cache-hit')).toHaveTextContent('—')
    expect(screen.getByTestId('telemetry-output-tokens')).toHaveTextContent('3K')

    expect(document.querySelectorAll('[data-track-span="model"]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-track-span="tool"]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-track-span="other"]')).toHaveLength(2)
  })

  it('renders real cache hit rate when reported by the agent', () => {
    render(
      <TurnTelemetrySection
        telemetry={sampleTelemetry({
          cacheReadTokens: 2_241_920,
          uncachedInputTokens: 43_297
        })}
      />
    )
    expect(screen.getByTestId('telemetry-cache-hit')).toHaveTextContent('98.1%')
  })

  it('supports smooth collapse and expand toggling and shows Current turn while live', () => {
    render(<TurnTelemetrySection telemetry={sampleTelemetry({ endedAt: null })} />)

    const toggle = screen.getByRole('button', { name: /Current turn/i })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveTextContent('2.1s · 214.6 tok/s')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
  })

  it('translates telemetry labels and formatted units cleanly in zh-CN', () => {
    expect(translateText('Latest turn', 'zh-CN')).toBe('最近一轮性能')
    expect(translateText('First token (TTFT)', 'zh-CN')).toBe('首 Token 耗时')
    expect(translateText('Generation speed', 'zh-CN')).toBe('模型生成 TPS')
    expect(translateText('End-to-end speed', 'zh-CN')).toBe('端到端吞吐')
    expect(translateText('Total duration', 'zh-CN')).toBe('端到端耗时')
    expect(translateText('Cache hit rate', 'zh-CN')).toBe('缓存命中率')
    expect(translateText('Runtime distribution', 'zh-CN')).toBe('运行时间分布')
    expect(translateText('214.6 tok/s', 'zh-CN')).toBe('214.6 Token/秒')
    expect(translateText('2m 25.6s', 'zh-CN')).toBe('2分25.6秒')
    expect(translateText('2.1s', 'zh-CN')).toBe('2.1秒')
  })
})
