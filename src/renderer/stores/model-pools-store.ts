/**
 * Shared client store for routing pools and the global provider cooldown
 * table (Item 222). Every surface reads this one snapshot; `bot-watch-sync`
 * refreshes it when the host broadcasts `model_pools_changed` or
 * `provider_cooldown_changed`.
 */

import { toast } from 'sonner'
import { create } from 'zustand'
import {
  AUTO_POOL_ID,
  AUTO_POOL_NAME,
  createModelPool,
  deleteModelPool,
  listModelPools,
  listProviderCooldowns,
  type ModelPool,
  type ModelPoolRetryPolicy,
  type ModelPoolSlot,
  type ProviderCooldown,
  pauseProviderCooldown,
  type RecordFailureInput,
  type RecordFailureResult,
  type RoutingOutcome,
  recordRoutingFailure,
  resumePoolCooldown,
  resumeProviderCooldown,
  updateModelPool
} from '@/lib/model-pools-api'

export const DEFAULT_RETRY_POLICY: ModelPoolRetryPolicy = {
  transientRetries: 1,
  backoffMs: 750,
  cooldownSecs: 300
}

export function builtInAutoPool(): ModelPool {
  return {
    id: AUTO_POOL_ID,
    name: AUTO_POOL_NAME,
    entries: [],
    retryPolicy: { ...DEFAULT_RETRY_POLICY },
    builtIn: true
  }
}

/** Ensure the built-in `auto` pool is always first and unique. */
export function withAutoPool(pools: readonly ModelPool[]): ModelPool[] {
  const custom = pools.filter((pool) => pool.id !== AUTO_POOL_ID && !pool.builtIn)
  return [builtInAutoPool(), ...custom]
}

export function cooldownRecord(
  rows: readonly ProviderCooldown[]
): Record<string, ProviderCooldown> {
  return Object.fromEntries(rows.map((row) => [row.accountKey, row]))
}

interface ModelPoolsState {
  pools: ModelPool[]
  cooldowns: Record<string, ProviderCooldown>
  loaded: boolean
  loading: boolean
  error: string | null

  refresh: () => Promise<void>
  refreshPools: () => Promise<void>
  refreshCooldowns: () => Promise<void>
  savePool: (input: {
    id?: string
    name: string
    entries: ModelPoolSlot[]
    retryPolicy: ModelPoolRetryPolicy
  }) => Promise<RoutingOutcome<ModelPool>>
  removePool: (poolId: string) => Promise<RoutingOutcome<boolean>>
  pauseAccount: (accountKey: string, reason?: string) => Promise<RoutingOutcome<ProviderCooldown>>
  resumeAccount: (accountKey: string) => Promise<RoutingOutcome<ProviderCooldown>>
  resumePoolCooldown: (accountKey: string) => Promise<RoutingOutcome<ProviderCooldown>>
  recordFailure: (input: RecordFailureInput) => Promise<RoutingOutcome<RecordFailureResult>>
  applyCooldown: (row: ProviderCooldown) => void
}
export const useModelPoolsStore = create<ModelPoolsState>((set, get) => ({
  pools: [builtInAutoPool()],
  cooldowns: {},
  loaded: false,
  loading: false,
  error: null,

  refresh: async () => {
    if (get().loading) return
    set({ loading: true })
    const [poolsOutcome, cooldownsOutcome] = await Promise.all([
      listModelPools(),
      listProviderCooldowns()
    ])
    set((state) => ({
      pools: poolsOutcome.ok
        ? withAutoPool(poolsOutcome.data ?? [])
        : state.pools.length > 0
          ? state.pools
          : [builtInAutoPool()],
      cooldowns: cooldownsOutcome.ok
        ? cooldownRecord(cooldownsOutcome.data ?? [])
        : state.cooldowns,
      loaded: true,
      loading: false,
      error: !poolsOutcome.ok
        ? (poolsOutcome.message ?? 'Could not read routing pools')
        : !cooldownsOutcome.ok
          ? (cooldownsOutcome.message ?? 'Could not read provider cooldowns')
          : null
    }))
  },

  refreshPools: async () => {
    const outcome = await listModelPools()
    if (!outcome.ok) {
      set({ error: outcome.message ?? 'Could not read routing pools' })
      return
    }
    set({ pools: withAutoPool(outcome.data ?? []), loaded: true, error: null })
  },

  refreshCooldowns: async () => {
    const outcome = await listProviderCooldowns()
    if (!outcome.ok) return
    set({ cooldowns: cooldownRecord(outcome.data ?? []) })
  },

  savePool: async (input) => {
    const outcome = input.id
      ? await updateModelPool({
          id: input.id,
          name: input.name,
          entries: input.entries,
          retryPolicy: input.retryPolicy
        })
      : await createModelPool({
          name: input.name,
          entries: input.entries,
          retryPolicy: input.retryPolicy
        })
    if (!outcome.ok || !outcome.data) {
      toast.error('Could not save the routing pool', { description: outcome.message })
      return outcome
    }
    const saved = outcome.data
    set((state) => ({
      pools: withAutoPool(
        state.pools.some((pool) => pool.id === saved.id)
          ? state.pools.map((pool) => (pool.id === saved.id ? saved : pool))
          : [...state.pools, saved]
      )
    }))
    return outcome
  },

  removePool: async (poolId) => {
    const outcome = await deleteModelPool(poolId)
    if (!outcome.ok) {
      toast.error('Could not delete the routing pool', { description: outcome.message })
      return outcome
    }
    set((state) => ({
      pools: withAutoPool(state.pools.filter((pool) => pool.id !== poolId))
    }))
    return outcome
  },

  applyCooldown: (row) => {
    set((state) => ({
      cooldowns: { ...state.cooldowns, [row.accountKey]: row }
    }))
  },

  pauseAccount: async (accountKey, reason) => {
    const outcome = await pauseProviderCooldown(accountKey, reason)
    if (!outcome.ok || !outcome.data) {
      toast.error('Could not pause the account', { description: outcome.message })
      return outcome
    }
    get().applyCooldown(outcome.data)
    return outcome
  },

  resumeAccount: async (accountKey) => {
    const outcome = await resumeProviderCooldown(accountKey)
    if (!outcome.ok || !outcome.data) {
      toast.error('Could not resume the account', { description: outcome.message })
      return outcome
    }
    get().applyCooldown(outcome.data)
    return outcome
  },

  resumePoolCooldown: async (accountKey) => {
    const outcome = await resumePoolCooldown(accountKey)
    if (!outcome.ok || !outcome.data) {
      toast.error('Could not clear the account cooldown', { description: outcome.message })
      return outcome
    }
    get().applyCooldown(outcome.data)
    return outcome
  },

  recordFailure: async (input) => {
    const outcome = await recordRoutingFailure(input)
    if (outcome.ok && input.class === 'quota_exhausted') {
      await get().refreshCooldowns()
    }
    return outcome
  }
}))

/** The custom pools (everything except built-in `auto`). */
export function customPools(pools: readonly ModelPool[]): ModelPool[] {
  return pools.filter((pool) => pool.id !== AUTO_POOL_ID && !pool.builtIn)
}

/** Find a pool by id, falling back to the built-in auto pool. */
export function poolById(
  pools: readonly ModelPool[],
  poolId: string | null | undefined
): ModelPool {
  if (!poolId || poolId === AUTO_POOL_ID) return builtInAutoPool()
  return pools.find((pool) => pool.id === poolId) ?? builtInAutoPool()
}
