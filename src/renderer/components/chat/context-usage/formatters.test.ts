import { describe, expect, it } from 'vitest'
import type { TurnTelemetrySnapshot } from '../turn-telemetry'
import {
  formatCacheHitRate,
  formatDurationMs,
  formatSegmentPercent,
  formatTps,
  resolveCacheHitMetrics
} from './formatters'

function baseTelemetry(overrides: Partial<TurnTelemetrySnapshot> = {}): TurnTelemetrySnapshot {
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
    spans: { model: [], tool: [], other: [] },
    ...overrides
  }
}

describe('context-usage formatters', () => {
  it('formats durations across ms, seconds, and minutes', () => {
    expect(formatDurationMs(null)).toBe('—')
    expect(formatDurationMs(-5)).toBe('—')
    expect(formatDurationMs(0)).toBe('0ms')
    expect(formatDurationMs(0.4)).toBe('<1ms')
    expect(formatDurationMs(420)).toBe('420ms')
    expect(formatDurationMs(2_100)).toBe('2.1s')
    expect(formatDurationMs(145_600)).toBe('2m 25.6s')
  })

  it('formats TPS and returns em-dash when unavailable', () => {
    expect(formatTps(null)).toBe('—')
    expect(formatTps(0)).toBe('—')
    expect(formatTps(214.64)).toBe('214.6 tok/s')
  })

  it('formats segment percentages with a <0.1% floor for tiny non-zero shares', () => {
    expect(formatSegmentPercent(0)).toBe('0.0%')
    expect(formatSegmentPercent(0.04)).toBe('<0.1%')
    expect(formatSegmentPercent(45.82)).toBe('45.8%')
    expect(formatSegmentPercent(100)).toBe('100%')
  })

  it('resolves cache hit rate only from real reported fields and never fabricates one', () => {
    expect(resolveCacheHitMetrics(baseTelemetry()).ratePercent).toBeNull()
    expect(formatCacheHitRate(null)).toBe('—')

    // Direct 0..1 ratio reported
    const direct = resolveCacheHitMetrics(
      baseTelemetry({ cacheHitRate: 0.981, cacheReadTokens: 2_241_920 })
    )
    expect(direct.ratePercent).toBeCloseTo(98.1, 2)
    expect(formatCacheHitRate(direct.ratePercent)).toBe('98.1%')

    // Derived from cacheReadTokens + uncachedInputTokens when cacheHitRate omitted
    const derived = resolveCacheHitMetrics(
      baseTelemetry({ cacheReadTokens: 90_000, uncachedInputTokens: 10_000 })
    )
    expect(derived.ratePercent).toBeCloseTo(90, 2)
    expect(formatCacheHitRate(derived.ratePercent)).toBe('90.0%')

    // Zero total input stays unreported
    const zeroInput = resolveCacheHitMetrics(
      baseTelemetry({ cacheReadTokens: 0, uncachedInputTokens: 0 })
    )
    expect(zeroInput.ratePercent).toBeNull()
  })
})
