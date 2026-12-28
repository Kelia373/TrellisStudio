import type { DirectoryEntry } from '@shared/types/filesystem.types'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const entry = (path: string, name: string): DirectoryEntry => ({
  name,
  path,
  type: 'file',
  extension: name.slice(name.lastIndexOf('.')),
  size: 1,
  modifiedAt: 1
})

const entriesA: DirectoryEntry[] = [entry('/repo-a/a.ts', 'a.ts')]
const entriesB: DirectoryEntry[] = [entry('/repo-b/b.ts', 'b.ts')]
const entriesA2: DirectoryEntry[] = [entry('/repo-a/a-new.ts', 'a-new.ts')]

const { fs } = vi.hoisted(() => ({
  fs: {
    readDirectory: vi.fn(),
    watchDirectory: vi.fn(),
    unwatchDirectory: vi.fn(),
    searchContentStreamCancel: vi.fn(async () => ({ success: true })),
    searchFileNamesStreamCancel: vi.fn(async () => ({ success: true })),
    searchContentStreamStart: vi.fn(),
    searchFileNamesStreamStart: vi.fn(),
    onSearchContentBatch: vi.fn(() => () => {}),
    onSearchContentDone: vi.fn(() => () => {}),
    onSearchFileNamesBatch: vi.fn(() => () => {}),
    onSearchFileNamesDone: vi.fn(() => () => {}),
    copyFile: vi.fn(),
    getFileInfo: vi.fn(),
    createDirectory: vi.fn(),
    renameFile: vi.fn(),
    deletePath: vi.fn(),
    createFile: vi.fn()
  }
}))

vi.mock('@/lib/api', () => ({
  filesystemApi: fs,
  clipboardApi: { writeText: vi.fn() },
  openerApi: { openWithExternalApp: vi.fn(), revealInFileManager: vi.fn() }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/lib/git-api', () => ({ gitApi: { getStatus: vi.fn(async () => []) } }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))

import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { FileExplorer } from './FileExplorer'

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function resetExplorerStore(): void {
  useFileExplorerStore.setState({
    rootPath: null,
    scopeRoot: null,
    worktreeRoot: null,
    expandedDirs: new Set<string>(),
    directoryContents: new Map<string, DirectoryEntry[]>(),
    selectedPaths: new Set<string>(),
    lastClickedPath: null,
    clipboard: null,
    loadingDirs: new Set<string>(),
    rootLoadError: null,
    pendingCollapses: new Map(),
    searchQuery: '',
    searchResults: [],
    searchFileNameMatches: null,
    searchLoading: false,
    searchError: null,
    searchErrorCode: null,
    searchTruncated: false,
    searchScannedFiles: 0,
    searchFailedFiles: 0,
    searchRequestId: 0,
    searchLastCompletedQuery: ''
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  fs.readDirectory.mockReset().mockResolvedValue({ success: true, data: [] })
  fs.watchDirectory.mockReset().mockResolvedValue({ success: true })
  fs.unwatchDirectory.mockReset().mockResolvedValue({ success: true })
  resetExplorerStore()
})

afterEach(() => {
  cleanup()
  resetExplorerStore()
})

describe('FileExplorer stale root reads (#134)', () => {
  it('keeps the B tree when the previous mounted project A fails late', async () => {
    let resolveA!: (value: { success: false; error: string; code: string }) => void
    fs.readDirectory.mockImplementation((path: string) =>
      path === '/repo-a'
        ? new Promise((resolve) => {
            resolveA = resolve
          })
        : Promise.resolve({ success: true, data: entriesB })
    )
    useFileExplorerStore.getState().setRootPath('/repo-a')
    render(<FileExplorer />)
    await waitFor(() => expect(fs.readDirectory).toHaveBeenCalledWith('/repo-a'))

    act(() => useFileExplorerStore.getState().setRootPath('/repo-b'))
    await waitFor(() => expect(fs.readDirectory).toHaveBeenCalledWith('/repo-b'))
    expect(await screen.findByText('b.ts')).toBeInTheDocument()

    await act(async () => {
      resolveA({ success: false, error: 'A denied', code: 'PATH_INVALID' })
      await Promise.resolve()
    })

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('A denied')).toBeNull()
    expect(screen.getByText('b.ts')).toBeInTheDocument()
  })

  it('does not apply a previous worktree read to the newly selected worktree', async () => {
    let resolveOld!: (value: { success: false; error: string; code: string }) => void
    fs.readDirectory.mockImplementation((path: string) =>
      path === '/repo-a'
        ? new Promise((resolve) => {
            resolveOld = resolve
          })
        : Promise.resolve({ success: true, data: entriesB })
    )
    useFileExplorerStore.getState().setRootPath('/repo-a')
    render(<FileExplorer />)
    await waitFor(() => expect(fs.readDirectory).toHaveBeenCalledWith('/repo-a'))

    act(() => useFileExplorerStore.getState().setWorktreeRoot('/repo-b-wt'))
    await waitFor(() => expect(fs.readDirectory).toHaveBeenCalledWith('/repo-b-wt'))
    expect(await screen.findByText('b.ts')).toBeInTheDocument()

    await act(async () => {
      resolveOld({ success: false, error: 'old worktree failed', code: 'PATH_INVALID' })
      await Promise.resolve()
    })

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('b.ts')).toBeInTheDocument()
    expect(useFileExplorerStore.getState().rootPath).toBe('/repo-b-wt')
  })

  it('preserves the newer loading state on A→B→A and applies only the new A read', async () => {
    const oldA = Promise.withResolvers<{ success: false; error: string; code: string }>()
    const newA = Promise.withResolvers<{ success: true; data: DirectoryEntry[] }>()
    let aReads = 0
    fs.readDirectory.mockImplementation((path: string) => {
      if (path === '/repo-a') {
        aReads += 1
        return aReads === 1 ? oldA.promise : newA.promise
      }
      return Promise.resolve({ success: true, data: entriesB })
    })
    useFileExplorerStore.getState().setRootPath('/repo-a')
    render(<FileExplorer />)
    await waitFor(() => expect(fs.readDirectory).toHaveBeenCalledWith('/repo-a'))

    act(() => useFileExplorerStore.getState().setRootPath('/repo-b'))
    await waitFor(() => expect(screen.getByText('b.ts')).toBeInTheDocument())

    act(() => useFileExplorerStore.getState().setRootPath('/repo-a'))
    await waitFor(() =>
      expect(fs.readDirectory.mock.calls.filter(([path]) => path === '/repo-a')).toHaveLength(2)
    )
    expect(useFileExplorerStore.getState().loadingDirs.has('/repo-a')).toBe(true)

    await act(async () => {
      oldA.resolve({ success: false, error: 'stale A error', code: 'PATH_INVALID' })
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(useFileExplorerStore.getState().loadingDirs.has('/repo-a')).toBe(true)

    await act(async () => {
      newA.resolve({ success: true, data: entriesA2 })
      await Promise.resolve()
    })
    expect(await screen.findByText('a-new.ts')).toBeInTheDocument()
    expect(useFileExplorerStore.getState().loadingDirs.has('/repo-a')).toBe(false)
    expect(fs.watchDirectory.mock.calls.filter(([path]) => path === '/repo-a')).toHaveLength(1)
    expect(fs.unwatchDirectory).not.toHaveBeenCalledWith('/repo-a')
  })

  it('drops an unmounted project old read and never watches its path after switching to B', async () => {
    const oldA = Promise.withResolvers<{ success: true; data: DirectoryEntry[] }>()
    fs.readDirectory.mockImplementation((path: string) =>
      path === '/repo-a' ? oldA.promise : Promise.resolve({ success: true, data: entriesB })
    )
    useFileExplorerStore.getState().setRootPath('/repo-a')
    render(<FileExplorer />)
    await waitFor(() => expect(fs.readDirectory).toHaveBeenCalledWith('/repo-a'))

    // Group/selected project is removed: root clears, then the next project B is chosen.
    act(() => useFileExplorerStore.getState().setRootPath(''))
    await flush()
    expect(screen.queryByText('a.ts')).toBeNull()
    act(() => useFileExplorerStore.getState().setRootPath('/repo-b'))
    await waitFor(() => expect(screen.getByText('b.ts')).toBeInTheDocument())
    fs.watchDirectory.mockClear()
    fs.unwatchDirectory.mockClear()

    await act(async () => {
      oldA.resolve({ success: true, data: entriesA })
      await Promise.resolve()
    })

    expect(screen.getByText('b.ts')).toBeInTheDocument()
    expect(screen.queryByText('a.ts')).toBeNull()
    expect(useFileExplorerStore.getState().directoryContents.has('/repo-a')).toBe(false)
    expect(fs.watchDirectory).not.toHaveBeenCalledWith('/repo-a')
    expect(fs.unwatchDirectory).not.toHaveBeenCalledWith('/repo-a')
  })
})
