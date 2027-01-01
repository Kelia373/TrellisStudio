import { PersistenceKeys } from '@shared/types/persistence.types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockRead, mockWrite, mockLog } = vi.hoisted(() => ({
  mockRead: vi.fn(),
  mockWrite: vi.fn(),
  mockLog: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: { read: mockRead, write: mockWrite }
}))

vi.mock('@/lib/log-api', () => ({
  logFrontendError: mockLog
}))

import {
  MAX_HISTORY_ENTRIES,
  resetCommandHistoryStore,
  useCommandHistoryStore
} from './command-history-store'

function baseEntry(
  overrides: Partial<
    Parameters<ReturnType<typeof useCommandHistoryStore.getState>['addCommand']>[0]
  > = {}
) {
  return {
    command: 'ls -la',
    terminalName: 'Terminal 1',
    terminalId: 't1',
    projectId: 'proj-1',
    timestamp: Date.now(),
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const p1Entry = {
  id: 'e1',
  command: 'bun test',
  terminalName: 'Terminal 1',
  terminalId: 't1',
  projectId: 'p1',
  timestamp: 1
}

describe('command-history-store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRead.mockResolvedValue({ success: true, data: [] })
    mockWrite.mockResolvedValue({ success: true })
    resetCommandHistoryStore()
  })

  describe('addCommand', () => {
    it('trims commands, drops blanks and virtual targets, and normalises the project key', () => {
      const { addCommand } = useCommandHistoryStore.getState()

      const added = addCommand(baseEntry({ command: '  ls -la  ' }))
      expect(added?.command).toBe('ls -la')
      expect(added?.projectId).toBe('proj-1')

      expect(addCommand(baseEntry({ command: '' }))).toBeNull()
      expect(addCommand(baseEntry({ command: '   ' }))).toBeNull()
      expect(addCommand(baseEntry({ projectId: 'bot:dev' }))).toBeNull()
      expect(addCommand(baseEntry({ projectId: 'group:g1' }))).toBeNull()
      expect(addCommand(baseEntry({ projectId: '' }))).toBeNull()

      const entries = useCommandHistoryStore.getState().entries
      expect(entries).toHaveLength(1)
      expect(entries[0]?.command).toBe('ls -la')
    })

    it('keeps newest first and generates unique IDs', () => {
      const { addCommand } = useCommandHistoryStore.getState()
      addCommand(baseEntry({ command: 'cmd-1', timestamp: 1 }))
      addCommand(baseEntry({ command: 'cmd-2', timestamp: 2 }))

      const entries = useCommandHistoryStore.getState().entries
      expect(entries.map((entry) => entry.command)).toEqual(['cmd-2', 'cmd-1'])
      expect(entries[0]?.id).not.toBe(entries[1]?.id)
    })

    it('drops only a consecutive duplicate within the same project', () => {
      const { addCommand } = useCommandHistoryStore.getState()
      const first = addCommand(baseEntry({ command: 'git status', timestamp: 1 }))
      expect(first).not.toBeNull()
      expect(addCommand(baseEntry({ command: 'git status', timestamp: 2 }))).toBeNull()
      expect(addCommand(baseEntry({ command: '  git status  ', timestamp: 3 }))).toBeNull()

      // Another project is an independent history.
      expect(
        addCommand(baseEntry({ command: 'git status', projectId: 'proj-2', timestamp: 4 }))
      ).not.toBeNull()
      // A different command breaks the consecutive run.
      expect(addCommand(baseEntry({ command: 'ls', timestamp: 5 }))).not.toBeNull()
      expect(addCommand(baseEntry({ command: 'git status', timestamp: 6 }))).not.toBeNull()

      const projectOne = useCommandHistoryStore
        .getState()
        .entries.filter((entry) => entry.projectId === 'proj-1')
      expect(projectOne.map((entry) => entry.command)).toEqual(['git status', 'ls', 'git status'])
      expect(projectOne[2]?.id).toBe(first?.id)
      expect(projectOne[2]?.timestamp).toBe(1)
    })

    it('caps each project at 500 entries without dropping other projects', () => {
      const { addCommand } = useCommandHistoryStore.getState()
      addCommand(baseEntry({ command: 'other-project-1', projectId: 'proj-2', timestamp: 1000 }))
      for (let i = 0; i < MAX_HISTORY_ENTRIES + 20; i += 1) {
        addCommand(baseEntry({ command: `cmd-${i}`, timestamp: i }))
      }
      addCommand(baseEntry({ command: 'other-project-2', projectId: 'proj-2', timestamp: 2000 }))

      const entries = useCommandHistoryStore.getState().entries
      const projOne = entries.filter((entry) => entry.projectId === 'proj-1')
      const projTwo = entries.filter((entry) => entry.projectId === 'proj-2')
      expect(projOne).toHaveLength(MAX_HISTORY_ENTRIES)
      expect(projOne[0]?.command).toBe(`cmd-${MAX_HISTORY_ENTRIES + 19}`)
      expect(projOne.at(-1)?.command).toBe('cmd-20')
      expect(projTwo.map((entry) => entry.command)).toEqual(['other-project-2', 'other-project-1'])
    })
  })

  describe('clearHistory / setHistory', () => {
    it('clears only the chosen project and drops that project’s recall cursors', () => {
      const store = useCommandHistoryStore.getState()
      store.addCommand(baseEntry({ command: 'cmd-proj1', projectId: 'proj-1', timestamp: 1 }))
      store.addCommand(baseEntry({ command: 'cmd-proj2', projectId: 'proj-2', timestamp: 2 }))
      store.stepRecall('t1', 'proj-1', ['cmd-proj1'], -1, '')
      store.stepRecall('t2', 'proj-2', ['cmd-proj2'], -1, '')

      store.clearHistory('proj-1')

      const state = useCommandHistoryStore.getState()
      expect(state.entries.map((entry) => entry.projectId)).toEqual(['proj-2'])
      expect(state.recalls.t1).toBeUndefined()
      expect(state.recalls.t2?.projectId).toBe('proj-2')
    })

    it('setHistory replaces the list and resets cursors', () => {
      useCommandHistoryStore.getState().stepRecall('t1', 'proj-1', ['ls'], -1, '')
      useCommandHistoryStore.getState().setHistory([p1Entry as never])
      const state = useCommandHistoryStore.getState()
      expect(state.entries).toEqual([p1Entry])
      expect(state.recalls).toEqual({})
    })
  })

  describe('recall cursor (session scope)', () => {
    const history = ['git status', 'git stash', 'make test']

    it('walks older and newer entries with prefix filtering and restores the draft', () => {
      const store = useCommandHistoryStore.getState()

      expect(store.stepRecall('t1', 'p1', history, 1, 'git ')).toBeNull()

      const first = store.stepRecall('t1', 'p1', history, -1, 'git ')
      expect(first).toEqual({ text: 'git stash', active: true })
      const second = store.stepRecall('t1', 'p1', history, -1, '')
      // The draft captured at the start of the walk is used as the prefix.
      expect(second).toEqual({ text: 'git status', active: true })
      // Past the oldest match stays handled with no change.
      expect(store.stepRecall('t1', 'p1', history, -1, '')).toEqual({
        text: null,
        active: true
      })

      expect(store.stepRecall('t1', 'p1', history, 1, '')).toEqual({
        text: 'git stash',
        active: true
      })
      expect(store.stepRecall('t1', 'p1', history, 1, '')).toEqual({
        text: 'git ',
        active: false
      })
      // Walk finished: Up starts fresh, Down passes through.
      expect(store.stepRecall('t1', 'p1', history, 1, '')).toBeNull()
      expect(useCommandHistoryStore.getState().recalls.t1).toBeUndefined()
    })

    it('uses the first draft line as the prefix and returns the whole draft', () => {
      const store = useCommandHistoryStore.getState()
      const draft = 'git sta\necho unsent'
      expect(store.stepRecall('t1', 'p1', ['git status', 'make test'], -1, draft)).toEqual({
        text: 'git status',
        active: true
      })
      expect(store.stepRecall('t1', 'p1', ['git status', 'make test'], 1, '')).toEqual({
        text: draft,
        active: false
      })
    })

    it('keeps cursors isolated per session and per project', () => {
      const store = useCommandHistoryStore.getState()
      expect(store.stepRecall('t1', 'p1', ['p1-old', 'p1-new'], -1, '')).toEqual({
        text: 'p1-new',
        active: true
      })
      // Another terminal starts its own walk with its own draft.
      expect(store.stepRecall('t2', 'p1', ['p1-old', 'p1-new'], -1, 'draft-b')).toEqual({
        text: null,
        active: false
      })
      expect(store.stepRecall('t2', 'p1', ['p1-old', 'p1-new'], -1, '')).toEqual({
        text: 'p1-new',
        active: true
      })
      // Same terminal id pointed at another project does not reuse the old cursor.
      expect(store.stepRecall('t1', 'p2', ['p2-cmd'], 1, '')).toBeNull()
      expect(store.stepRecall('t1', 'p2', ['p2-cmd'], -1, '')).toEqual({
        text: 'p2-cmd',
        active: true
      })
      // t2 still holds its own p1 cursor.
      expect(store.stepRecall('t2', 'p1', ['p1-old', 'p1-new'], -1, '')).toEqual({
        text: 'p1-old',
        active: true
      })
      expect(store.stepRecall('t2', 'p1', ['p1-old', 'p1-new'], 1, '')).toEqual({
        text: 'p1-new',
        active: true
      })
      expect(store.stepRecall('t2', 'p1', ['p1-old', 'p1-new'], 1, '')).toEqual({
        text: '',
        active: false
      })
    })

    it('resetRecall drops only that session cursor', () => {
      const store = useCommandHistoryStore.getState()
      store.stepRecall('t1', 'p1', ['a'], -1, '')
      store.stepRecall('t2', 'p1', ['a'], -1, '')
      store.resetRecall('t1')
      expect(useCommandHistoryStore.getState().recalls.t1).toBeUndefined()
      expect(useCommandHistoryStore.getState().recalls.t2).toBeDefined()
    })
  })

  describe('persistence', () => {
    it('loads only the real project target and isolates stored entries by its key', async () => {
      const store = useCommandHistoryStore.getState()
      store.addCommand(baseEntry({ command: 'p2-local', projectId: 'p2', timestamp: 1 }))
      mockRead.mockResolvedValueOnce({
        success: true,
        data: [
          { ...p1Entry, projectId: 'p2' },
          { bad: true },
          { command: '   ' },
          { command: 'second', terminalName: 'T', terminalId: 't', projectId: 'p1', timestamp: 2 }
        ]
      })

      await store.loadProjectHistory('p1')

      expect(mockRead).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'))
      const state = useCommandHistoryStore.getState()
      const p1 = state.entries.filter((entry) => entry.projectId === 'p1')
      expect(p1.map((entry) => entry.command)).toEqual(['bun test', 'second'])
      // A corrupt entry claiming another project cannot leak across buckets.
      expect(p1.every((entry) => entry.projectId === 'p1')).toBe(true)
      // Other projects stay untouched.
      expect(
        state.entries.some((entry) => entry.projectId === 'p2' && entry.command === 'p2-local')
      ).toBe(true)
    })

    it('caps a stored list at 500 entries on read', async () => {
      mockRead.mockResolvedValueOnce({
        success: true,
        data: Array.from({ length: MAX_HISTORY_ENTRIES + 10 }, (_, i) => ({
          ...p1Entry,
          id: `e${i}`,
          command: `stored-${i}`,
          timestamp: i
        }))
      })
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
      expect(useCommandHistoryStore.getState().entries).toHaveLength(MAX_HISTORY_ENTRIES)
      expect(useCommandHistoryStore.getState().entries[0]?.command).toBe('stored-0')
    })

    it('does not read for bot, group, or empty targets', async () => {
      for (const target of ['bot:dev', 'group:g1', '', null]) {
        await useCommandHistoryStore.getState().loadProjectHistory(target as string)
      }
      expect(mockRead).not.toHaveBeenCalled()
      expect(mockWrite).not.toHaveBeenCalled()
    })

    it('treats KEY_NOT_FOUND as an empty stored list and allows later commands to persist', async () => {
      mockRead.mockResolvedValueOnce({ success: false, code: 'KEY_NOT_FOUND', error: 'missing' })
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
      expect(useCommandHistoryStore.getState().entries).toEqual([])
      expect(mockWrite).not.toHaveBeenCalled()

      await useCommandHistoryStore.getState().recordCommand('ls -la', 'Terminal 1', 't1', 'p1')

      expect(mockWrite).toHaveBeenCalledTimes(1)
      const [key, value] = mockWrite.mock.calls[0] as [string, Array<{ command: string }>]
      expect(key).toBe(PersistenceKeys.commandHistory('p1'))
      expect(value.map((entry) => entry.command)).toEqual(['ls -la'])
    })

    it('keeps local entries and withholds writes when the initial read fails', async () => {
      useCommandHistoryStore.setState({ entries: [p1Entry as never], recalls: {} })
      mockRead.mockResolvedValueOnce({ success: false, code: 'READ_FAILED', error: 'boom' })

      await useCommandHistoryStore.getState().loadProjectHistory('p1')
      expect(useCommandHistoryStore.getState().entries).toEqual([p1Entry])

      await useCommandHistoryStore.getState().recordCommand('ls', 'Terminal 1', 't1', 'p1')
      expect(mockWrite).not.toHaveBeenCalled()
      expect(
        useCommandHistoryStore.getState().entries.filter((entry) => entry.projectId === 'p1')
      ).toHaveLength(2)
      expect(mockLog).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'command-history-store.load',
          message: expect.not.stringContaining('bun test')
        })
      )
    })

    it('rejects malformed stored payloads without wiping memory', async () => {
      useCommandHistoryStore.setState({ entries: [p1Entry as never], recalls: {} })
      mockRead.mockResolvedValueOnce({ success: true, data: { not: 'a list' } })

      await useCommandHistoryStore.getState().loadProjectHistory('p1')

      expect(useCommandHistoryStore.getState().entries).toEqual([p1Entry])
      expect(
        mockLog.mock.calls.some(([payload]) =>
          String((payload as { message?: string }).message).includes('invalid')
        )
      ).toBe(true)
    })

    it('merges commands accepted before the first read and writes the merged list', async () => {
      useCommandHistoryStore
        .getState()
        .addCommand(baseEntry({ command: 'early', projectId: 'p1', timestamp: 5 }))
      mockRead.mockResolvedValueOnce({
        success: true,
        data: [{ ...p1Entry, id: 'old', command: 'stored', timestamp: 1 }]
      })

      await useCommandHistoryStore.getState().loadProjectHistory('p1')

      const p1 = useCommandHistoryStore
        .getState()
        .entries.filter((entry) => entry.projectId === 'p1')
      expect(p1.map((entry) => entry.command)).toEqual(['early', 'stored'])
      expect(mockWrite).toHaveBeenCalledTimes(1)
      const [, written] = mockWrite.mock.calls[0] as [string, Array<{ command: string }>]
      expect(written.map((entry) => entry.command)).toEqual(['early', 'stored'])
    })

    it('merges a command submitted while the first read is in flight', async () => {
      const read = deferred<{ success: true; data: Array<typeof p1Entry> }>()
      mockRead.mockReturnValueOnce(read.promise)

      const loading = useCommandHistoryStore.getState().loadProjectHistory('p1')
      await useCommandHistoryStore.getState().recordCommand('during-read', 'Terminal 1', 't1', 'p1')
      expect(mockWrite).not.toHaveBeenCalled()

      read.resolve({ success: true, data: [p1Entry] })
      await loading

      const p1 = useCommandHistoryStore
        .getState()
        .entries.filter((entry) => entry.projectId === 'p1')
      expect(p1.map((entry) => entry.command)).toEqual(['during-read', 'bun test'])
      expect(mockWrite).toHaveBeenCalledTimes(1)
    })

    it('ignores a stale reload that started before a local mutation', async () => {
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
      useCommandHistoryStore
        .getState()
        .addCommand(baseEntry({ command: 'old', projectId: 'p1', timestamp: 1 }))
      const read = deferred<{ success: true; data: Array<typeof p1Entry> }>()
      mockRead.mockReturnValueOnce(read.promise)

      const reloading = useCommandHistoryStore.getState().loadProjectHistory('p1')
      useCommandHistoryStore
        .getState()
        .addCommand(baseEntry({ command: 'new', projectId: 'p1', timestamp: 2 }))
      read.resolve({ success: true, data: [p1Entry] })
      await reloading

      const p1 = useCommandHistoryStore
        .getState()
        .entries.filter((entry) => entry.projectId === 'p1')
      expect(p1.map((entry) => entry.command)).toEqual(['new', 'old'])
    })

    it('serializes project writes and recovers after a failed write', async () => {
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
      const first = deferred<{ success: true }>()
      mockWrite.mockReturnValueOnce(first.promise)
      mockWrite.mockResolvedValue({ success: true })

      const one = useCommandHistoryStore.getState().recordCommand('one', 'Terminal 1', 't1', 'p1')
      const two = useCommandHistoryStore.getState().recordCommand('two', 'Terminal 1', 't1', 'p1')
      await Promise.resolve()
      expect(mockWrite).toHaveBeenCalledTimes(1)
      first.resolve({ success: true })
      await Promise.all([one, two])
      expect(mockWrite).toHaveBeenCalledTimes(2)
      const [, secondPayload] = mockWrite.mock.calls[1] as [string, Array<{ command: string }>]
      expect(secondPayload.map((entry) => entry.command)).toEqual(['two', 'one'])

      mockWrite.mockResolvedValueOnce({ success: false, error: 'disk full' })
      await expect(
        useCommandHistoryStore.getState().recordCommand('bad', 'Terminal 1', 't1', 'p1')
      ).rejects.toThrow('disk full')
      expect(mockLog).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'command-history-store.persist',
          message: expect.not.stringContaining('bad')
        })
      )

      await useCommandHistoryStore.getState().recordCommand('recovered', 'Terminal 1', 't1', 'p1')
      expect(mockWrite.mock.calls.at(-1)?.[1]).toEqual(
        expect.arrayContaining([expect.objectContaining({ command: 'recovered' })])
      )
    })

    it('records only real project targets and resets the terminal recall cursor on submit', async () => {
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
      useCommandHistoryStore.getState().stepRecall('t1', 'p1', ['old'], -1, 'draft')

      await useCommandHistoryStore.getState().recordCommand('next', 'Terminal 1', 't1', 'p1')
      expect(useCommandHistoryStore.getState().recalls.t1).toBeUndefined()

      mockWrite.mockClear()
      for (const target of ['bot:dev', 'group:g1']) {
        await useCommandHistoryStore.getState().recordCommand('ls', 'Bot terminal', 't9', target)
      }
      expect(mockWrite).not.toHaveBeenCalled()
      expect(
        useCommandHistoryStore.getState().entries.some((entry) => entry.projectId === 'bot:dev')
      ).toBe(false)
    })

    it('clearProjectHistory writes empty first, clears only on success, and keeps other scopes', async () => {
      useCommandHistoryStore
        .getState()
        .addCommand(baseEntry({ command: 'p1-cmd', projectId: 'p1' }))
      useCommandHistoryStore
        .getState()
        .addCommand(baseEntry({ command: 'p2-cmd', projectId: 'p2' }))
      useCommandHistoryStore.getState().stepRecall('t1', 'p1', ['p1-cmd'], -1, '')
      useCommandHistoryStore.getState().stepRecall('t2', 'p2', ['p2-cmd'], -1, '')

      await useCommandHistoryStore.getState().clearProjectHistory('p1')

      expect(mockWrite).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'), [])
      const state = useCommandHistoryStore.getState()
      expect(state.entries.map((entry) => entry.command)).toEqual(['p2-cmd'])
      expect(state.recalls.t1).toBeUndefined()
      expect(state.recalls.t2?.projectId).toBe('p2')

      mockWrite.mockClear()
      await useCommandHistoryStore.getState().clearProjectHistory('bot:dev')
      expect(mockWrite).not.toHaveBeenCalled()
    })

    it('clearProjectHistory keeps local state when the write fails', async () => {
      useCommandHistoryStore
        .getState()
        .addCommand(baseEntry({ command: 'keep-me', projectId: 'p1' }))
      useCommandHistoryStore.getState().stepRecall('t1', 'p1', ['keep-me'], -1, '')
      mockWrite.mockResolvedValueOnce({ success: false, error: 'nope' })

      await expect(useCommandHistoryStore.getState().clearProjectHistory('p1')).rejects.toThrow(
        'nope'
      )
      const state = useCommandHistoryStore.getState()
      expect(state.entries.map((entry) => entry.command)).toEqual(['keep-me'])
      expect(state.recalls.t1).toBeDefined()
    })
  })
})
