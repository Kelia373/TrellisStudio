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

  it('remembers and forgets per Bot without touching another Bot', () => {
    rememberBotProject('dev', { id: 'p1', path: ' /work/one ' })
    rememberBotProject('notes', { id: 'p2', path: '/work/two' })

    expect(lastProjectForBot('dev')).toEqual({ projectId: 'p1', path: '/work/one' })
    expect(lastProjectForBot('notes')).toEqual({ projectId: 'p2', path: '/work/two' })

    forgetBotProject('dev')
    expect(lastProjectForBot('dev')).toBeUndefined()
    expect(lastProjectForBot('notes')).toEqual({ projectId: 'p2', path: '/work/two' })

    const written = write.mock.calls.at(-1)?.[1] as {
      lastProjectByBot: Record<string, unknown>
    }
    expect(written.lastProjectByBot).toEqual({
      notes: { projectId: 'p2', path: '/work/two' }
    })
  })

  it('does not persist a no-op remember or forget', () => {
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
})
