import { useEffect, useState } from 'react'
import { AUTO_POOL_NAME, type ModelPool } from '@/lib/model-pools-api'
import type { SlotHealth } from '@/lib/routing-model'

export const MAX_POOL_NAME_LENGTH = 24

/** Format remaining cooldown duration as `mm:ss` for `tabular-nums` display. */
export function formatCountdown(untilTs: number | null | undefined, nowMs: number): string {
  if (untilTs == null) return '00:00'
  const remainingSec = Math.max(0, Math.ceil((untilTs - nowMs) / 1000))
  const mins = Math.floor(remainingSec / 60)
  const secs = remainingSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/** Ticks every second only while at least one slot is actively cooling down. */
export function useCooldownTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

export interface PoolHealthSummary {
  total: number
  available: number
  cooling: number
  paused: number
  disabled: number
  unavailable: number
  exhausted: boolean
  earliestUntilTs: number | null
}

export function summarizePoolHealth(slots: readonly SlotHealth[]): PoolHealthSummary {
  let available = 0
  let cooling = 0
  let paused = 0
  let disabled = 0
  let unavailable = 0
  let earliestUntilTs: number | null = null

  for (const item of slots) {
    if (item.availability === 'available') {
      available += 1
    } else if (item.availability === 'cooldown') {
      cooling += 1
      if (item.untilTs != null && (earliestUntilTs === null || item.untilTs < earliestUntilTs)) {
        earliestUntilTs = item.untilTs
      }
    } else if (item.availability === 'paused') {
      paused += 1
    } else if (item.availability === 'unavailable') {
      unavailable += 1
    } else {
      disabled += 1
    }
  }

  return {
    total: slots.length,
    available,
    cooling,
    paused,
    disabled,
    unavailable,
    exhausted: slots.length > 0 && available === 0,
    earliestUntilTs
  }
}

/** Validate a custom pool name per Item 222 spec: non-empty, <=24 chars, unique, not 自动路由. */
export function validatePoolName(
  raw: string,
  pools: readonly ModelPool[],
  excludePoolId?: string
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return '请填写路由池名称'
  if (trimmed.length > MAX_POOL_NAME_LENGTH) {
    return `路由池名称不能超过 ${MAX_POOL_NAME_LENGTH} 个字符`
  }
  if (trimmed === AUTO_POOL_NAME) {
    return `不能使用保留名称「${AUTO_POOL_NAME}」`
  }
  const duplicate = pools.some((pool) => pool.id !== excludePoolId && pool.name.trim() === trimmed)
  if (duplicate) return '已存在同名的路由池'
  return null
}
