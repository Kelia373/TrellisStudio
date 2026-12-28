import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockRead, mockWrite } = vi.hoisted(() => ({
  mockRead: vi.fn(),
  mockWrite: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: { read: mockRead, write: mockWrite }
}))

import { useCommandHistoryStore } from '@/stores/command-history-store'
import {
  useAddCommand,
  useAllCommandHistory,
  useCommandHistory,
  useCommandHistoryLoader,
  useSaveCommandHistory
} from './use-command-history'

const p1Entry = {
  id: 'e1',
  command: 'bun test',
  terminalName: 'Terminal 1',
  terminalId: 't1',
  projectId: 'p1',
  timestamp: 1
}

describe('command history project API guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRead.mockResolvedValue({ success: true, data: [] })
    mockWrite.mockResolvedValue({ success: true })
    useCommandHistoryStore.setState({ entries: [p1Entry] })
  })

  it('does not read project storage for bot, group, or empty targets', async () => {
    for (const target of ['bot:dev', 'group:g1', '', null]) {
      const { unmount } = renderHook(() => useCommandHistoryLoader(target))
      await act(async () => {
        await Promise.resolve()
      })
      expect(mockRead).not.toHaveBeenCalled()
      unmount()
    }
  })

  it('reads and saves only a real project target', async () => {
    const loader = renderHook(() => useCommandHistoryLoader('p1'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockRead).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'))
    loader.unmount()

    useCommandHistoryStore.setState({ entries: [p1Entry] })
    const saver = renderHook(() => useSaveCommandHistory('p1'))
    await act(async () => {
      await saver.result.current()
    })
    expect(mockWrite).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'), [p1Entry])
  })

  it('does not persist virtual targets from save or add', async () => {
    for (const target of ['bot:dev', 'group:g1']) {
      const saver = renderHook(() => useSaveCommandHistory(target))
      await act(async () => {
        await saver.result.current()
      })
      expect(mockWrite).not.toHaveBeenCalled()
      saver.unmount()
    }

    const adder = renderHook(() => useAddCommand())
    await act(async () => {
      await adder.result.current('ls', 'Bot terminal', 't9', 'bot:dev')
    })
    expect(mockWrite).not.toHaveBeenCalled()
    expect(useCommandHistoryStore.getState().entries.some((e) => e.projectId === 'bot:dev')).toBe(
      false
    )
  })

  it('keeps per-project filtering and explicit all-project history for virtual scopes', () => {
    const botHistory = renderHook(() => useCommandHistory('bot:dev'))
    expect(botHistory.result.current).toEqual([])

    const all = renderHook(() => useAllCommandHistory())
    expect(all.result.current).toEqual([p1Entry])
  })
})
