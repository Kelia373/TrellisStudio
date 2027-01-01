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

import { resetCommandHistoryStore, useCommandHistoryStore } from '@/stores/command-history-store'
import {
  useAddCommand,
  useAllCommandHistory,
  useCommandHistory,
  useCommandHistoryLoader
} from './use-command-history'

const p1Entry = {
  id: 'e1',
  command: 'bun test',
  terminalName: 'Terminal 1',
  terminalId: 't1',
  projectId: 'p1',
  timestamp: 1
}

describe('command history hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRead.mockResolvedValue({ success: true, data: [] })
    mockWrite.mockResolvedValue({ success: true })
    resetCommandHistoryStore()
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

  it('reads once per project target and not on every history update', async () => {
    const { rerender, unmount } = renderHook(
      ({ id }: { id: string }) => useCommandHistoryLoader(id),
      {
        initialProps: { id: 'p1' }
      }
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockRead).toHaveBeenCalledTimes(1)
    expect(mockRead).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'))

    act(() => {
      useCommandHistoryStore.getState().addCommand({ ...p1Entry, id: undefined as never })
    })
    rerender({ id: 'p1' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockRead).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('does not persist virtual targets from add and waits for the first read before writing', async () => {
    const adder = renderHook(() => useAddCommand())
    await act(async () => {
      await adder.result.current('ls', 'Terminal 1', 't1', 'p1')
    })
    expect(mockWrite).not.toHaveBeenCalled()
    expect(
      useCommandHistoryStore
        .getState()
        .entries.some((entry) => entry.projectId === 'p1' && entry.command === 'ls')
    ).toBe(true)

    mockRead.mockResolvedValueOnce({ success: false, code: 'KEY_NOT_FOUND', error: 'missing' })
    await act(async () => {
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
    })
    expect(mockWrite).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'), [
      expect.objectContaining({ command: 'ls', projectId: 'p1' })
    ])

    mockWrite.mockClear()
    for (const target of ['bot:dev', 'group:g1']) {
      await act(async () => {
        await adder.result.current('ls', 'Bot terminal', 't9', target)
      })
    }
    expect(mockWrite).not.toHaveBeenCalled()
    expect(useCommandHistoryStore.getState().entries.some((e) => e.projectId === 'bot:dev')).toBe(
      false
    )
  })

  it('keeps per-project filtering and explicit all-project history sorted newest first', async () => {
    mockRead.mockResolvedValueOnce({
      success: true,
      data: [
        p1Entry,
        { ...p1Entry, id: 'e2', command: 'cargo test', projectId: 'p2', timestamp: 5 }
      ]
    })
    await act(async () => {
      await useCommandHistoryStore.getState().loadProjectHistory('p1')
    })
    // p2 was loaded from p1's key? No: its projectId is forced to p1 by the key scope.
    expect(
      useCommandHistoryStore.getState().entries.every((entry) => entry.projectId === 'p1')
    ).toBe(true)

    useCommandHistoryStore.getState().setHistory([p1Entry as never])
    useCommandHistoryStore.getState().addCommand({
      command: 'newer',
      terminalName: 'Terminal 1',
      terminalId: 't1',
      projectId: 'p2',
      timestamp: 10
    })

    const p1History = renderHook(() => useCommandHistory('p1'))
    expect(p1History.result.current).toEqual([p1Entry])
    const virtual = renderHook(() => useCommandHistory('bot:dev'))
    expect(virtual.result.current).toEqual([])

    const all = renderHook(() => useAllCommandHistory())
    expect(all.result.current.map((entry) => entry.command)).toEqual(['newer', 'bun test'])
  })
})
