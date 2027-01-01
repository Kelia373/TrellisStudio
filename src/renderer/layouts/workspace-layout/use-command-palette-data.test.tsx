import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockSnapshotLoader,
  mockCreateSnapshot,
  mockHistoryLoader,
  mockCommandHistory,
  mockAllCommandHistory,
  mockClearProjectHistory,
  mockToastError
} = vi.hoisted(() => ({
  mockSnapshotLoader: vi.fn(),
  mockCreateSnapshot: vi.fn(async () => undefined),
  mockHistoryLoader: vi.fn(),
  mockCommandHistory: vi.fn(() => []),
  mockAllCommandHistory: vi.fn(() => []),
  mockClearProjectHistory: vi.fn(async () => undefined),
  mockToastError: vi.fn()
}))

vi.mock('sonner', () => ({ toast: { error: mockToastError } }))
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
  terminalApi: { write: vi.fn() }
}))
vi.mock('@/lib/command-lifecycle/input-guard', () => ({ canTerminalWriteToPty: vi.fn() }))
vi.mock('@/stores/command-history-store', () => ({
  useCommandHistoryStore: (
    selector: (state: { clearProjectHistory: typeof mockClearProjectHistory }) => unknown
  ) => selector({ clearProjectHistory: mockClearProjectHistory })
}))
vi.mock('@/stores/terminal-store', () => ({ useActiveTerminal: () => null }))

import { useCommandPaletteData } from './use-command-palette-data'

describe('useCommandPaletteData project target', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockClearProjectHistory.mockResolvedValue(undefined)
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

    expect(mockClearProjectHistory).not.toHaveBeenCalled()
    expect(mockCreateSnapshot).not.toHaveBeenCalled()
  })

  it('clears real project history through the store and keeps snapshot behavior', async () => {
    const { result } = renderHook(() => useCommandPaletteData({ activeProjectId: 'p1' }))

    expect(mockSnapshotLoader).toHaveBeenLastCalledWith('p1')
    expect(mockHistoryLoader).toHaveBeenLastCalledWith('p1')
    expect(mockCommandHistory).toHaveBeenLastCalledWith('p1')

    await act(async () => {
      await result.current.handleClearCommandHistory()
      await result.current.handleCreateSnapshot('Snapshot', 'desc')
    })

    expect(mockClearProjectHistory).toHaveBeenCalledWith('p1')
    expect(mockCreateSnapshot).toHaveBeenCalledWith('Snapshot', 'desc')
  })

  it('shows a toast and rethrows when clearing history fails', async () => {
    mockClearProjectHistory.mockRejectedValueOnce(new Error('disk full'))
    const { result } = renderHook(() => useCommandPaletteData({ activeProjectId: 'p1' }))

    await expect(result.current.handleClearCommandHistory()).rejects.toThrow('disk full')
    expect(mockToastError).toHaveBeenCalledWith('Failed to clear history: disk full')
  })
})
