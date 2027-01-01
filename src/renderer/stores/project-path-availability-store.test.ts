import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getFileInfo } = vi.hoisted(() => ({ getFileInfo: vi.fn() }))
vi.mock('@/lib/api', () => ({ filesystemApi: { getFileInfo } }))

import { normalizePath } from '@/lib/working-copy'
import {
  _resetPathAvailabilityForTests,
  isPathKnownMissing,
  probePathAvailability,
  usePathAvailabilityStore
} from './project-path-availability-store'

beforeEach(() => {
  vi.clearAllMocks()
  _resetPathAvailabilityForTests()
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('probePathAvailability', () => {
  it('marks a directory available and does not probe it again', async () => {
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

  it('marks a failed stat as missing so placement can degrade', async () => {
    getFileInfo.mockResolvedValue({ success: false, code: 'STAT_ERROR', error: 'gone' })
    probePathAvailability('/work/gone')
    await flush()
    expect(isPathKnownMissing('/work/gone')).toBe(true)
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
})
