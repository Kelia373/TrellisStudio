import { describe, expect, it } from 'vitest'
import {
  buildTurnTelemetrySnapshot,
  finishTurnTelemetry,
  isTerminalToolStatus,
  recordTurnCacheUsage,
  recordTurnModelOutput,
  recordTurnToolEnd,
  recordTurnToolStart,
  startTurnTelemetry
} from './turn-telemetry'

describe('turn telemetry reducer', () => {
  it('tracks TTFT, model/tool/other active time, TPS and normalized three-track spans', () => {
    let state = startTurnTelemetry(1_000)
    state = recordTurnModelOutput(state, 5, 1_500)
    state = recordTurnModelOutput(state, 5, 2_000)
    state = recordTurnToolStart(state, 't1', 3_000)
    state = recordTurnToolStart(state, 't2', 3_200)
    state = recordTurnToolEnd(state, 't1', 4_000)
    state = recordTurnToolEnd(state, 't2', 5_000)
    state = recordTurnModelOutput(state, 10, 6_000)
    state = recordTurnModelOutput(state, 10, 7_000)
    state = finishTurnTelemetry(state, 8_000)

    const snap = buildTurnTelemetrySnapshot(state)
    expect(snap.startedAt).toBe(1_000)
    expect(snap.firstTokenAt).toBe(1_500)
    expect(snap.endedAt).toBe(8_000)
    expect(snap.ttftMs).toBe(500)
    expect(snap.endToEndMs).toBe(7_000)
    expect(snap.outputTokens).toBe(30)
    // model: [1500,3000] + [6000,8000] = 1500 + 2000
    expect(snap.modelActiveMs).toBe(3_500)
    // concurrent tools union: [3000,5000] = 2000 (not double-counted)
    expect(snap.toolActiveMs).toBe(2_000)
    expect(snap.otherMs).toBe(1_500)
    expect(snap.modelTps).toBeCloseTo(30 / 3.5, 10)
    expect(snap.endToEndTps).toBeCloseTo(30 / 7, 10)

    const d = 7_000
    expect(snap.spans.model).toEqual([
      { start: 500 / d, end: 2_000 / d },
      { start: 5_000 / d, end: 1 }
    ])
    expect(snap.spans.tool).toEqual([{ start: 2_000 / d, end: 4_000 / d }])
    expect(snap.spans.other).toEqual([
      { start: 0, end: 500 / d },
      { start: 4_000 / d, end: 5_000 / d }
    ])
    for (const spans of Object.values(snap.spans)) {
      for (const span of spans) {
        expect(span.start).toBeGreaterThanOrEqual(0)
        expect(span.end).toBeLessThanOrEqual(1)
        expect(span.end).toBeGreaterThan(span.start)
      }
    }
  })

  it('handles a zero-duration turn without NaN or invalid spans', () => {
    const started = startTurnTelemetry(500)
    const live = buildTurnTelemetrySnapshot(started)
    expect(live.firstTokenAt).toBeNull()
    expect(live.ttftMs).toBeNull()
    expect(live.endToEndMs).toBe(0)
    expect(live.outputTokens).toBe(0)
    expect(live.modelActiveMs).toBe(0)
    expect(live.toolActiveMs).toBe(0)
    expect(live.otherMs).toBe(0)
    expect(live.modelTps).toBeNull()
    expect(live.endToEndTps).toBeNull()
    expect(live.spans).toEqual({ model: [], tool: [], other: [] })

    const ended = finishTurnTelemetry(started, 500)
    const snap = buildTurnTelemetrySnapshot(ended)
    expect(snap.endedAt).toBe(500)
    expect(snap.endToEndMs).toBe(0)
    expect(snap.spans).toEqual({ model: [], tool: [], other: [] })
    expect(snap.modelTps).toBeNull()
    expect(snap.endToEndTps).toBeNull()
  })

  it('attributes the whole turn to the model when no tool runs', () => {
    let state = startTurnTelemetry(0)
    state = recordTurnModelOutput(state, 10, 200)
    state = finishTurnTelemetry(state, 1_200)
    const snap = buildTurnTelemetrySnapshot(state)
    expect(snap.ttftMs).toBe(200)
    expect(snap.endToEndMs).toBe(1_200)
    expect(snap.modelActiveMs).toBe(1_000)
    expect(snap.toolActiveMs).toBe(0)
    // The 200ms wait before the first model chunk is "other" time.
    expect(snap.otherMs).toBe(200)
    expect(snap.modelTps).toBeCloseTo(10, 10)
    expect(snap.endToEndTps).toBeCloseTo(10 / 1.2, 10)
    expect(snap.spans.model).toEqual([{ start: 200 / 1_200, end: 1 }])
    expect(snap.spans.tool).toEqual([])
    expect(snap.spans.other).toEqual([{ start: 0, end: 200 / 1_200 }])
  })

  it('keeps multi-segment tool runs alternating with other gaps', () => {
    let state = startTurnTelemetry(0)
    state = recordTurnToolStart(state, 'a', 100)
    state = recordTurnToolEnd(state, 'a', 200)
    state = recordTurnToolStart(state, 'b', 300)
    state = recordTurnToolEnd(state, 'b', 400)
    state = finishTurnTelemetry(state, 500)
    const snap = buildTurnTelemetrySnapshot(state)
    expect(snap.outputTokens).toBe(0)
    expect(snap.ttftMs).toBeNull()
    expect(snap.modelTps).toBeNull()
    expect(snap.endToEndTps).toBeNull()
    expect(snap.toolActiveMs).toBe(200)
    expect(snap.modelActiveMs).toBe(0)
    expect(snap.otherMs).toBe(300)
    expect(snap.spans.tool).toEqual([
      { start: 0.2, end: 0.4 },
      { start: 0.6, end: 0.8 }
    ])
    expect(snap.spans.model).toEqual([])
    expect(snap.spans.other).toEqual([
      { start: 0, end: 0.2 },
      { start: 0.4, end: 0.6 },
      { start: 0.8, end: 1 }
    ])
  })

  it('reports live snapshots relative to the latest activity and closes open spans at turn end', () => {
    let state = startTurnTelemetry(1_000)
    state = recordTurnModelOutput(state, 5, 1_500)
    state = recordTurnModelOutput(state, 5, 2_500)
    const live = buildTurnTelemetrySnapshot(state)
    expect(live.endedAt).toBeNull()
    expect(live.firstTokenAt).toBe(1_500)
    expect(live.ttftMs).toBe(500)
    expect(live.endToEndMs).toBe(1_500)
    expect(live.outputTokens).toBe(10)
    expect(live.modelActiveMs).toBe(1_000)
    expect(live.toolActiveMs).toBe(0)
    expect(live.otherMs).toBe(500)
    expect(live.modelTps).toBeCloseTo(10, 10)
    expect(live.endToEndTps).toBeCloseTo(10 / 1.5, 10)
    expect(live.spans.model).toEqual([{ start: 500 / 1_500, end: 1 }])
    expect(live.spans.other).toEqual([{ start: 0, end: 500 / 1_500 }])

    // An open tool is closed at the terminator too.
    state = recordTurnToolStart(state, 'open-tool', 3_000)
    state = finishTurnTelemetry(state, 4_000)
    const done = buildTurnTelemetrySnapshot(state)
    expect(done.endedAt).toBe(4_000)
    expect(done.endToEndMs).toBe(3_000)
    expect(done.modelActiveMs).toBe(1_500)
    expect(done.toolActiveMs).toBe(1_000)
    expect(done.otherMs).toBe(500)
    expect(done.outputTokens).toBe(10)
    expect(done.spans.tool).toEqual([{ start: 2_000 / 3_000, end: 1 }])
  })

  it('is idempotent on duplicate terminators and ignores output after the end', () => {
    let state = startTurnTelemetry(0)
    state = recordTurnModelOutput(state, 4, 100)
    state = finishTurnTelemetry(state, 1_000)
    const ended = finishTurnTelemetry(state, 2_000)
    expect(ended).toBe(state)
    expect(buildTurnTelemetrySnapshot(ended).endedAt).toBe(1_000)

    const late = recordTurnModelOutput(state, 99, 1_500)
    expect(late).toBe(state)
    expect(buildTurnTelemetrySnapshot(late).outputTokens).toBe(4)
  })

  it('clamps out-of-order tool end timestamps and ignores unknown tool ids', () => {
    let state = startTurnTelemetry(0)
    state = recordTurnToolEnd(state, 'missing', 100)
    state = recordTurnToolStart(state, 't1', 500)
    state = recordTurnToolEnd(state, 't1', 400)
    state = finishTurnTelemetry(state, 600)
    const snap = buildTurnTelemetrySnapshot(state)
    // end < start clamps to a zero-length span, dropped by normalization
    expect(snap.toolActiveMs).toBe(0)
    expect(snap.spans.tool).toEqual([])
    expect(snap.otherMs).toBe(600)
  })

  it('reports null cache fields until real cache usage is reported, then computes the hit rate', () => {
    let state = startTurnTelemetry(0)
    const initial = buildTurnTelemetrySnapshot(state)
    expect(initial.cacheReadTokens).toBeNull()
    expect(initial.uncachedInputTokens).toBeNull()
    expect(initial.cacheHitRate).toBeNull()

    // A report carrying only cacheRead cannot produce a real rate.
    state = recordTurnCacheUsage(state, { cacheReadTokens: 320 })
    const partial = buildTurnTelemetrySnapshot(state)
    expect(partial.cacheReadTokens).toBe(320)
    expect(partial.uncachedInputTokens).toBeNull()
    expect(partial.cacheHitRate).toBeNull()

    state = recordTurnCacheUsage(state, { cacheReadTokens: 320, uncachedInputTokens: 480 })
    const reported = buildTurnTelemetrySnapshot(state)
    expect(reported.cacheReadTokens).toBe(320)
    expect(reported.uncachedInputTokens).toBe(480)
    expect(reported.cacheHitRate).toBeCloseTo(0.4, 10)

    // A cache report arriving after the terminator still lands on the closed snapshot.
    state = finishTurnTelemetry(state, 1_000)
    state = recordTurnCacheUsage(state, { cacheReadTokens: 600, uncachedInputTokens: 400 })
    const ended = buildTurnTelemetrySnapshot(state)
    expect(ended.endedAt).toBe(1_000)
    expect(ended.cacheHitRate).toBeCloseTo(0.6, 10)
  })

  it('rejects invalid cache reports and empty denominators instead of fabricating a rate', () => {
    let state = startTurnTelemetry(0)
    state = recordTurnCacheUsage(state, { cacheReadTokens: -5, uncachedInputTokens: 100 })
    expect(buildTurnTelemetrySnapshot(state).cacheReadTokens).toBeNull()
    expect(buildTurnTelemetrySnapshot(state).cacheHitRate).toBeNull()
    state = recordTurnCacheUsage(state, { cacheReadTokens: 0, uncachedInputTokens: 0 })
    const snap = buildTurnTelemetrySnapshot(state)
    expect(snap.cacheReadTokens).toBe(0)
    expect(snap.uncachedInputTokens).toBe(0)
    expect(snap.cacheHitRate).toBeNull()
  })

  it('classifies tool statuses', () => {
    expect(isTerminalToolStatus('completed')).toBe(true)
    expect(isTerminalToolStatus('failed')).toBe(true)
    expect(isTerminalToolStatus('cancelled')).toBe(true)
    expect(isTerminalToolStatus('in_progress')).toBe(false)
    expect(isTerminalToolStatus('pending')).toBe(false)
    expect(isTerminalToolStatus(undefined)).toBe(false)
  })
})
