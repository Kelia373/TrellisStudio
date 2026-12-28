import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchProviderQuotaSafe: vi.fn()
}))

vi.mock('@/components/settings/provider/api-provider-quota', () => ({
  fetchProviderQuotaSafe: mocks.fetchProviderQuotaSafe
}))

import type { ApiProviderQuota } from '@/components/settings/provider/api-provider-quota'
import { useQuotaStore } from './quota-store'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function quota(label: string): ApiProviderQuota {
  return {
    status: 'ok',
    kind: 'windows',
    planName: label,
    windows: [{ id: 'weekly', label: 'Weekly', percent: 50, resetsAt: null }],
    checkedAt: 1
  }
}

const provider = (id: string) => ({
  id,
  name: id,
  kind: 'anthropic' as const,
  baseUrl: 'https://api.example.com',
  models: [],
  enabled: true,
  hasApiKey: true,
  effectiveAgentId: 'opencode'
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('quota-store API quota request sequencing', () => {
  beforeEach(() => {
    useQuotaStore.getState().resetForTests()
    mocks.fetchProviderQuotaSafe.mockReset()
  })

  it('keeps another account result from a full batch when a single refresh interleaves', async () => {
    const fullA = deferred<ApiProviderQuota>()
    const fullB = deferred<ApiProviderQuota>()
    const singleA = deferred<ApiProviderQuota>()
    mocks.fetchProviderQuotaSafe
      .mockImplementationOnce(() => fullA.promise)
      .mockImplementationOnce(() => fullB.promise)
      .mockImplementationOnce(() => singleA.promise)

    const batch = useQuotaStore
      .getState()
      .refreshApiQuotas([provider('apip-a'), provider('apip-b')])
    const single = useQuotaStore.getState().refreshApiQuota('apip-a')

    // Single A resolves first with the freshest reading, while the batch is
    // still waiting for B and carrying a now-stale A request.
    singleA.resolve(quota('single-a'))
    await single
    await flush()
    expect(useQuotaStore.getState().api.quotas['apip-a']?.planName).toBe('single-a')
    expect(useQuotaStore.getState().api.refreshing).toBe(true)

    // The batch later finishes: its stale A must be dropped, but B is valid.
    fullA.resolve(quota('stale-batch-a'))
    fullB.resolve(quota('batch-b'))
    await batch
    await flush()

    const { quotas, refreshing } = useQuotaStore.getState().api
    expect(quotas['apip-a']?.planName).toBe('single-a')
    expect(quotas['apip-b']?.planName).toBe('batch-b')
    expect(refreshing).toBe(false)
  })

  it('keeps a single account refresh that lands before the full batch finishes', async () => {
    const fullA = deferred<ApiProviderQuota>()
    const fullB = deferred<ApiProviderQuota>()
    const singleB = deferred<ApiProviderQuota>()
    mocks.fetchProviderQuotaSafe
      .mockImplementationOnce(() => fullA.promise)
      .mockImplementationOnce(() => fullB.promise)
      .mockImplementationOnce(() => singleB.promise)

    const batch = useQuotaStore
      .getState()
      .refreshApiQuotas([provider('apip-a'), provider('apip-b')])
    const single = useQuotaStore.getState().refreshApiQuota('apip-b')

    fullA.resolve(quota('batch-a'))
    fullB.resolve(quota('stale-batch-b'))
    await batch
    await flush()
    expect(useQuotaStore.getState().api.quotas['apip-a']?.planName).toBe('batch-a')
    expect(useQuotaStore.getState().api.quotas['apip-b']).toBeUndefined()

    singleB.resolve(quota('single-b'))
    await single
    await flush()
    const { quotas, refreshing } = useQuotaStore.getState().api
    expect(quotas['apip-a']?.planName).toBe('batch-a')
    expect(quotas['apip-b']?.planName).toBe('single-b')
    expect(refreshing).toBe(false)
  })
})
