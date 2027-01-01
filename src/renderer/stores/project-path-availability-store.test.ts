import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getFileInfo } = vi.hoisted(() => ({ getFileInfo: vi.fn() }))
vi.mock('@/lib/api', () => ({ filesystemApi: { getFileInfo } }))

import { normalizePath } from '@/lib/working-copy'
import {
  _resetPathAvailabilityForTests,
  invalidateAllPathAvailability,
  invalidatePathAvailability,
  isPathKnownMissing,
  isPathStatusUnknown,
  probePathAvailability,
  usePathAvailabilityStore
} from './project-path-availability-store'

beforeEach(() => {
  vi.clearAllMocks()
  _resetPathAvailabilityForTests()
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('probePathAvailability', () => {
  it('marks a directory available and does not probe it again until invalidated', async () => {
    getFileInfo.mockResolvedValue({ success: true, data: { type: 'directory' } })
    probePathAvailability('/work/one')
    probePathAvailability('/work/one')
    await flush()
    expect(getFileInfo).toHaveBeenCalledTimes(1)
    expect(getFileInfo).toHaveBeenCalledWith('/work/one')
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/one')]).toBe(
      'available'
    )
    expect(isPathKnownMissing('/work/one')).toBe(false)
  })

  it.each(['NOT_FOUND', 'ENOENT'])('marks a path missing only for explicit %s', async (code) => {
    getFileInfo.mockResolvedValue({ success: false, code, error: 'gone' })
    probePathAvailability('/work/gone')
    await flush()
    expect(isPathKnownMissing('/work/gone')).toBe(true)
  })

  it.each([
    'STAT_ERROR',
    'FORBIDDEN'
  ])('keeps %s retryable instead of silently marking the path missing', async (code) => {
    getFileInfo.mockResolvedValue({ success: false, code, error: 'not usable right now' })
    probePathAvailability('/work/retry')
    await flush()
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/retry')]).toBe(
      'unknown'
    )
    expect(isPathKnownMissing('/work/retry')).toBe(false)
    expect(isPathStatusUnknown('/work/retry')).toBe(true)

    // A later probe (e.g. launcher reopen after permission recovery) runs again.
    getFileInfo.mockResolvedValue({ success: true, data: { type: 'directory' } })
    probePathAvailability('/work/retry')
    await flush()
    expect(getFileInfo).toHaveBeenCalledTimes(2)
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/retry')]).toBe(
      'available'
    )
  })

  it('keeps a candidate available when the probe transport throws', async () => {
    getFileInfo.mockRejectedValue(new Error('offline'))
    probePathAvailability('/work/offline')
    await flush()
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/offline')]).toBe(
      'unknown'
    )
    expect(isPathKnownMissing('/work/offline')).toBe(false)
  })

  it('re-probes on force and reflects a cached directory that was later deleted or recreated', async () => {
    getFileInfo.mockResolvedValueOnce({ success: true, data: { type: 'directory' } })
    probePathAvailability('/work/moving')
    await flush()
    expect(isPathKnownMissing('/work/moving')).toBe(false)

    // Cached available -> deleted on disk -> forced re-probe marks missing.
    getFileInfo.mockResolvedValueOnce({ success: false, code: 'NOT_FOUND', error: 'gone' })
    probePathAvailability('/work/moving', { force: true })
    await flush()
    expect(getFileInfo).toHaveBeenCalledTimes(2)
    expect(isPathKnownMissing('/work/moving')).toBe(true)

    // Cached missing -> recreated on disk -> forced re-probe marks available.
    getFileInfo.mockResolvedValueOnce({ success: true, data: { type: 'directory' } })
    probePathAvailability('/work/moving', { force: true })
    await flush()
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/moving')]).toBe(
      'available'
    )
  })

  it('ignores a late response from an invalidated in-flight probe', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    getFileInfo
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockResolvedValue({ success: true, data: { type: 'directory' } })
    probePathAvailability('/work/race')
    probePathAvailability('/work/race', { force: true })
    // The forced probe resolves available; then the stale first probe arrives.
    await flush()
    resolveFirst({ success: false, code: 'NOT_FOUND', error: 'stale' })
    await flush()
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/race')]).toBe(
      'available'
    )
  })

  it('invalidates one key or every cached verdict for launcher reopen', async () => {
    getFileInfo.mockResolvedValue({ success: true, data: { type: 'directory' } })
    probePathAvailability('/work/a')
    probePathAvailability('/work/b')
    await flush()
    invalidatePathAvailability('/work/a')
    expect(
      usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/a')]
    ).toBeUndefined()
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/b')]).toBe(
      'available'
    )
    invalidateAllPathAvailability()
    expect(usePathAvailabilityStore.getState().statusByPath).toEqual({})
  })
})
