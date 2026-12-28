/**
 * Format a duration in milliseconds for compact telemetry display:
 * - `< 1s` -> `420ms`
 * - `1s..59.9s` -> `2.1s`
 * - `>= 60s` -> `2m 25.6s`
 */
export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms === 0) return '0ms'
  if (ms < 1) return '<1ms'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  const totalSeconds = ms / 1_000
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const remainderSeconds = totalSeconds - minutes * 60
  return `${minutes}m ${remainderSeconds.toFixed(1)}s`
}

/** Format a tokens-per-second metric, returning an em-dash when unavailable. */
export function formatTps(tps: number | null | undefined): string {
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return '—'
  return `${tps.toFixed(1)} tok/s`
}

/** Format a segment share percentage (e.g. `45.8%`, `<0.1%`). */
export function formatSegmentPercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return '0.0%'
  if (percent < 0.1) return '<0.1%'
  if (percent >= 99.95) return '100%'
  return `${percent.toFixed(1)}%`
}

export interface CacheMetricsSource {
  cacheReadTokens?: number | null
  uncachedInputTokens?: number | null
  cacheHitRate?: number | null
}

export interface CacheHitMetrics {
  /** Cache hit rate percentage in [0, 100], or null when not reported. */
  ratePercent: number | null
  cacheReadTokens: number | null
  uncachedInputTokens: number | null
}

/**
 * Derive honest cache hit rate metrics from optional agent-reported fields.
 * Never fabricates a rate when neither `cacheHitRate` nor token counts exist.
 */
export function resolveCacheHitMetrics(
  source: CacheMetricsSource | null | undefined
): CacheHitMetrics {
  if (!source) {
    return { ratePercent: null, cacheReadTokens: null, uncachedInputTokens: null }
  }
  const cacheReadTokens =
    typeof source.cacheReadTokens === 'number' &&
    Number.isFinite(source.cacheReadTokens) &&
    source.cacheReadTokens >= 0
      ? source.cacheReadTokens
      : null
  const uncachedInputTokens =
    typeof source.uncachedInputTokens === 'number' &&
    Number.isFinite(source.uncachedInputTokens) &&
    source.uncachedInputTokens >= 0
      ? source.uncachedInputTokens
      : null

  if (
    typeof source.cacheHitRate === 'number' &&
    Number.isFinite(source.cacheHitRate) &&
    source.cacheHitRate >= 0
  ) {
    const normalized = source.cacheHitRate <= 1 ? source.cacheHitRate * 100 : source.cacheHitRate
    return {
      ratePercent: Math.min(100, Math.max(0, normalized)),
      cacheReadTokens,
      uncachedInputTokens
    }
  }

  if (cacheReadTokens !== null && uncachedInputTokens !== null) {
    const totalInput = cacheReadTokens + uncachedInputTokens
    if (totalInput > 0) {
      return {
        ratePercent: Math.min(100, Math.max(0, (cacheReadTokens / totalInput) * 100)),
        cacheReadTokens,
        uncachedInputTokens
      }
    }
  }

  return {
    ratePercent: null,
    cacheReadTokens,
    uncachedInputTokens
  }
}

/** Return the first source that carries a real reported cache hit rate. */
export function resolveFirstCacheHitMetrics(
  ...sources: Array<CacheMetricsSource | null | undefined>
): CacheHitMetrics {
  for (const source of sources) {
    const resolved = resolveCacheHitMetrics(source)
    if (resolved.ratePercent !== null) return resolved
  }
  return { ratePercent: null, cacheReadTokens: null, uncachedInputTokens: null }
}

/** Format a cache hit rate percentage, or em-dash when unavailable. */
export function formatCacheHitRate(ratePercent: number | null): string {
  if (ratePercent === null || !Number.isFinite(ratePercent)) return '—'
  return `${ratePercent.toFixed(1)}%`
}
