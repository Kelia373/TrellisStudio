import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockSnapshotLoader,
  mockCreateSnapshot,
  mockHistoryLoader,
  mockCommandHistory,
  mockAllCommandHistory,
  mockClearHistory,
  mockWrite
} = vi.hoisted(() => ({
  mockSnapshotLoader: vi.fn(),
  mockCreateSnapshot: vi.fn(async () => undefined),
  mockHistoryLoader: vi.fn(),
  mockCommandHistory: vi.fn(() => []),
  mockAllCommandHistory: vi.fn(() => []),
  mockClearHistory: vi.fn(),
  mockWrite: vi.fn(async () => ({ success: true }))
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/hooks/use-snapshots', () => ({
  useSnapshotLoader: mockSnapshotLoader,
  useCreateSnapshot: vi.fn(() => mockCreateSnapshot)
}))
vi.mock('@/hooks/use-command-history', () => ({
  useCommandHistoryLoader: mockHistoryLoader,
  useCommandHistory: mockCommandHistory,
  useAllCommandHistory: mockAllCommandHistory
}))
vi.mock('@/hooks/use-pinned-commands', () => ({ usePinnedCommandsLoader: vi.fn() }))
vi.mock('@/hooks/use-recent-commands', () => ({ useRecentCommandsLoader: vi.fn() }))
vi.mock('@/lib/api', () => ({
  persistenceApi: { write: mockWrite },
  terminalApi: { write: vi.fn() }
}))
vi.mock('@/lib/command-lifecycle/input-guard', () => ({ canTerminalWriteToPty: vi.fn() }))
vi.mock('@/stores/command-history-store', () => ({
  useCommandHistoryStore: {
    getState: () => ({ clearHistory: mockClearHistory })
  }
}))
vi.mock('@/stores/terminal-store', () => ({ useActiveTerminal: () => null }))

import { useCommandPaletteData } from './use-command-palette-data'

describe('useCommandPaletteData project target', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWrite.mockResolvedValue({ success: true })
  })

  it('passes null to project-scoped hooks in bot and group workspaces', () => {
    for (const target of ['bot:dev', 'group:g1', '']) {
      const { result, unmount } = renderHook(() =>
        useCommandPaletteData({ activeProjectId: target })
      )

      expect(mockSnapshotLoader).toHaveBeenLastCalledWith(null)
      expect(mockHistoryLoader).toHaveBeenLastCalledWith(null)
      expect(mockCommandHistory).toHaveBeenLastCalledWith(null)
      expect(mockAllCommandHistory).toHaveBeenCalled()
      expect(result.current.commandHistory).toEqual([])
      expect(result.current.allCommandHistory).toEqual([])
      unmount()
    }
  })

  it('does not clear history or create a snapshot without a project target', async () => {
    const { result } = renderHook(() => useCommandPaletteData({ activeProjectId: 'bot:dev' }))

    await act(async () => {
      await result.current.handleClearCommandHistory()
    })
    await expect(result.current.handleCreateSnapshot('Snapshot')).rejects.toThrow(
      'No active project'
    )

    expect(mockWrite).not.toHaveBeenCalled()
    expect(mockClearHistory).not.toHaveBeenCalled()
    expect(mockCreateSnapshot).not.toHaveBeenCalled()
  })

  it('keeps real project history, clear, and snapshot behavior', async () => {
    const { result } = renderHook(() => useCommandPaletteData({ activeProjectId: 'p1' }))

    expect(mockSnapshotLoader).toHaveBeenLastCalledWith('p1')
    expect(mockHistoryLoader).toHaveBeenLastCalledWith('p1')
    expect(mockCommandHistory).toHaveBeenLastCalledWith('p1')

    await act(async () => {
      await result.current.handleClearCommandHistory()
      await result.current.handleCreateSnapshot('Snapshot', 'desc')
    })

    expect(mockWrite).toHaveBeenCalledWith(PersistenceKeys.commandHistory('p1'), [])
    expect(mockClearHistory).toHaveBeenCalledWith('p1')
    expect(mockCreateSnapshot).toHaveBeenCalledWith('Snapshot', 'desc')
  })
})
