import { PersistenceKeys } from '@shared/types/persistence.types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { read, write } = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: { read, write }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))

import {
  _resetBotProjectMemoryForTests,
  forgetBotProject,
  lastProjectForBot,
  loadBotProjectMemory,
  parseBotProjectMemory,
  rememberBotProject,
  useBotProjectMemoryStore
} from './bot-project-memory-store'

beforeEach(() => {
  vi.clearAllMocks()
  _resetBotProjectMemoryForTests()
  read.mockResolvedValue({ success: false, code: 'KEY_NOT_FOUND', error: 'missing' })
  write.mockResolvedValue({ success: true, data: undefined })
})

describe('parseBotProjectMemory', () => {
  it('keeps valid per-Bot entries and drops malformed ones', () => {
    expect(
      parseBotProjectMemory({
        lastProjectByBot: {
          dev: { projectId: 'p1', path: 'C:/work/one' },
          notes: { path: 'C:/work/notes' },
          empty: {},
          bad: 'nope',
          '': { projectId: 'x', path: 'C:/x' },
          __proto__: { projectId: 'x', path: 'C:/x' }
        }
      })
    ).toEqual({
      dev: { projectId: 'p1', path: 'C:/work/one' },
      notes: { path: 'C:/work/notes' }
    })
  })

  it('returns an empty record for garbage', () => {
    expect(parseBotProjectMemory(null)).toEqual({})
    expect(parseBotProjectMemory('garbage')).toEqual({})
    expect(parseBotProjectMemory({ lastProjectByBot: [] })).toEqual({})
  })
})

describe('useBotProjectMemoryStore', () => {
  it('hydrates the device record once and ignores a missing key', async () => {
    read.mockResolvedValueOnce({
      success: true,
      data: {
        lastProjectByBot: {
          dev: { projectId: 'p1', path: 'C:/work/one' },
          notes: { projectId: 'p2', path: 'C:/work/two' }
        }
      }
    })

    await loadBotProjectMemory()

    expect(read).toHaveBeenCalledWith(PersistenceKeys.botLastProjects)
    expect(lastProjectForBot('dev')).toEqual({ projectId: 'p1', path: 'C:/work/one' })
    expect(lastProjectForBot('notes')).toEqual({ projectId: 'p2', path: 'C:/work/two' })

    await loadBotProjectMemory()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('remembers and forgets per Bot without touching another Bot', async () => {
    rememberBotProject('dev', { id: 'p1', path: ' /work/one ' })
    rememberBotProject('notes', { id: 'p2', path: '/work/two' })

    expect(lastProjectForBot('dev')).toEqual({ projectId: 'p1', path: '/work/one' })
    expect(lastProjectForBot('notes')).toEqual({ projectId: 'p2', path: '/work/two' })

    forgetBotProject('dev')
    expect(lastProjectForBot('dev')).toBeUndefined()
    expect(lastProjectForBot('notes')).toEqual({ projectId: 'p2', path: '/work/two' })
    await loadBotProjectMemory()

    const written = write.mock.calls.at(-1)?.[1] as {
      lastProjectByBot: Record<string, unknown>
    }
    expect(written.lastProjectByBot).toEqual({
      notes: { projectId: 'p2', path: '/work/two' }
    })
  })

  it('does not persist a no-op remember or forget', async () => {
    await loadBotProjectMemory()
    rememberBotProject('dev', { id: 'p1', path: '/work/one' })
    const calls = write.mock.calls.length
    rememberBotProject('dev', { id: 'p1', path: '/work/one' })
    forgetBotProject('missing')
    expect(write).toHaveBeenCalledTimes(calls)
  })

  it('keeps an entry remembered while hydration was in flight', async () => {
    let resolveRead: (value: unknown) => void = () => {}
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        })
    )
    const loading = loadBotProjectMemory()
    rememberBotProject('dev', { id: 'new', path: '/work/new' })
    resolveRead({
      success: true,
      data: { lastProjectByBot: { dev: { projectId: 'old', path: '/work/old' } } }
    })
    await loading

    expect(lastProjectForBot('dev')).toEqual({ projectId: 'new', path: '/work/new' })
    expect(useBotProjectMemoryStore.getState().hydrated).toBe(true)
  })

  it('does not re-read the disk or resurrect a forgotten project after hydration', async () => {
    read.mockResolvedValueOnce({
      success: true,
      data: {
        lastProjectByBot: {
          dev: { projectId: 'p1', path: '/work/one' },
          notes: { projectId: 'p2', path: '/work/two' }
        }
      }
    })
    await loadBotProjectMemory()
    expect(read).toHaveBeenCalledTimes(1)

    // A stale disk record is still available if a read were wrongly started.
    read.mockResolvedValue({
      success: true,
      data: { lastProjectByBot: { dev: { projectId: 'p1', path: '/work/one' } } }
    })
    forgetBotProject('dev')
    await loadBotProjectMemory()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(read).toHaveBeenCalledTimes(1)
    expect(lastProjectForBot('dev')).toBeUndefined()
    expect(lastProjectForBot('notes')).toEqual({ projectId: 'p2', path: '/work/two' })
    expect(lastProjectForBot('dev')).toBeUndefined()
  })

  it('queues pre-hydration edits, merges them with the loaded record and persists once', async () => {
    let resolveRead: (value: unknown) => void = () => {}
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        })
    )
    const loading = loadBotProjectMemory()
    rememberBotProject('dev', { id: 'new', path: '/work/new' })
    rememberBotProject('writer', { id: 'w1', path: '/work/writer' })
    forgetBotProject('notes')
    // Nothing has been written while the first disk read is still pending.
    expect(write).not.toHaveBeenCalled()

    resolveRead({
      success: true,
      data: {
        lastProjectByBot: {
          dev: { projectId: 'old', path: '/work/old' },
          notes: { projectId: 'p2', path: '/work/two' },
          keeper: { projectId: 'p3', path: '/work/three' }
        }
      }
    })
    await loading
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(lastProjectForBot('dev')).toEqual({ projectId: 'new', path: '/work/new' })
    expect(lastProjectForBot('writer')).toEqual({ projectId: 'w1', path: '/work/writer' })
    expect(lastProjectForBot('notes')).toBeUndefined()
    expect(lastProjectForBot('keeper')).toEqual({ projectId: 'p3', path: '/work/three' })
    expect(write).toHaveBeenCalledTimes(1)
    const written = write.mock.calls[0]?.[1] as {
      lastProjectByBot: Record<string, unknown>
    }
    expect(written.lastProjectByBot).toEqual({
      dev: { projectId: 'new', path: '/work/new' },
      writer: { projectId: 'w1', path: '/work/writer' },
      keeper: { projectId: 'p3', path: '/work/three' }
    })
  })

  it('queues a pre-hydration forget so a stale on-disk entry is cleared', async () => {
    let resolveRead: (value: unknown) => void = () => {}
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve
        })
    )
    const loading = loadBotProjectMemory()
    forgetBotProject('dev')
    resolveRead({
      success: true,
      data: { lastProjectByBot: { dev: { projectId: 'p1', path: '/work/one' } } }
    })
    await loading
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(lastProjectForBot('dev')).toBeUndefined()
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]?.[1]).toEqual({ lastProjectByBot: {} })
  })

  it('never overwrites other Bots when the first read fails with READ_ERROR', async () => {
    read.mockResolvedValueOnce({ success: false, code: 'READ_ERROR', error: 'disk offline' })
    forgetBotProject('a')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(read).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
    expect(useBotProjectMemoryStore.getState().hydrated).toBe(false)
    expect(lastProjectForBot('a')).toBeUndefined()

    read.mockResolvedValueOnce({
      success: true,
      data: {
        lastProjectByBot: {
          a: { projectId: 'pa', path: '/work/a' },
          b: { projectId: 'pb', path: '/work/b' }
        }
      }
    })
    await loadBotProjectMemory()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(read).toHaveBeenCalledTimes(2)
    expect(useBotProjectMemoryStore.getState().hydrated).toBe(true)
    expect(lastProjectForBot('a')).toBeUndefined()
    expect(lastProjectForBot('b')).toEqual({ projectId: 'pb', path: '/work/b' })
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]?.[1]).toEqual({
      lastProjectByBot: { b: { projectId: 'pb', path: '/work/b' } }
    })
  })

  it('keeps a thrown first read failure retryable instead of treating it as empty', async () => {
    read.mockRejectedValueOnce(new Error('transport closed'))
    forgetBotProject('a')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(write).not.toHaveBeenCalled()
    expect(useBotProjectMemoryStore.getState().hydrated).toBe(false)

    read.mockResolvedValueOnce({
      success: true,
      data: {
        lastProjectByBot: {
          a: { projectId: 'pa', path: '/work/a' },
          b: { projectId: 'pb', path: '/work/b' }
        }
      }
    })
    await loadBotProjectMemory()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(useBotProjectMemoryStore.getState().hydrated).toBe(true)
    expect(lastProjectForBot('b')).toEqual({ projectId: 'pb', path: '/work/b' })
    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]?.[1]).toEqual({
      lastProjectByBot: { b: { projectId: 'pb', path: '/work/b' } }
    })
  })

  it('serializes writes so overlapping settles never reorder snapshots', async () => {
    await loadBotProjectMemory()
    const resolvers: Array<() => void> = []
    write.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve({ success: true, data: undefined }))
        })
    )
    rememberBotProject('dev', { id: 'p1', path: '/work/one' })
    rememberBotProject('dev', { id: 'p2', path: '/work/two' })
    expect(write).toHaveBeenCalledTimes(1)
    resolvers[0]?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(write).toHaveBeenCalledTimes(2)
    const latest = write.mock.calls[1]?.[1] as { lastProjectByBot: Record<string, unknown> }
    expect(latest.lastProjectByBot).toEqual({
      dev: { projectId: 'p2', path: '/work/two' }
    })
    resolvers[1]?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
})
