import type { DirectoryEntry } from '@shared/types/filesystem.types'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { fs } = vi.hoisted(() => ({
  fs: {
    readDirectory: vi.fn(),
    watchDirectory: vi.fn(),
    unwatchDirectory: vi.fn(),
    searchContentStreamCancel: vi.fn(async () => ({ success: true })),
    searchFileNamesStreamCancel: vi.fn(async () => ({ success: true }))
  }
}))
vi.mock('@/lib/api', () => ({
  filesystemApi: fs,
  persistenceApi: {
    read: vi.fn(),
    write: vi.fn(),
    delete: vi.fn(),
    writeDebounced: vi.fn().mockResolvedValue({ success: true, data: undefined })
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ startFileDrag: vi.fn() })
}))
vi.mock('@/components/ui/context-menu', () => import('@/lib/test-utils/context-menu'))

const exitCallbacks = vi.hoisted(() => ({ list: [] as Array<() => void> }))
vi.mock('@/components/ui/collapse-expand-motion', () => ({
  CollapseExpandMotion: ({
    open,
    onExitComplete,
    children
  }: {
    open: boolean
    onExitComplete?: () => void
    children: React.ReactNode
  }) => {
    if (onExitComplete) exitCallbacks.list.push(onExitComplete)
    return open ? <div>{children}</div> : null
  }
}))

import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { FileTreeNode } from './FileTreeNode'

const folder = {
  path: '/project/src',
  name: 'src',
  type: 'directory' as const,
  extension: null,
  size: 0,
  modifiedAt: 0
}

function resetStore(): void {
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
  exitCallbacks.list = []
  resetStore()
})

afterEach(() => {
  cleanup()
  resetStore()
})

describe('FileTreeNode stale collapse exit callbacks (#134)', () => {
  it('passes the collapse token so a previous generation callback cannot finalize a newer collapse', async () => {
    const store = useFileExplorerStore.getState()
    store.setRootPath('/project')
    await store.toggleDirectory('/project')
    await store.toggleDirectory('/project/src')
    await store.toggleDirectory('/project/src')
    expect(useFileExplorerStore.getState().pendingCollapses.has('/project/src')).toBe(true)

    render(
      <FileTreeNode
        entry={folder}
        depth={0}
        isExpanded={false}
        selection="none"
        isLoading={false}
        onClick={vi.fn()}
        onContextMenu={vi.fn()}
      />
    )
    const oldCallback = exitCallbacks.list.at(-1)
    expect(oldCallback).toBeDefined()

    await act(async () => {
      store.setRootPath('/other')
      store.setRootPath('/project')
      await store.toggleDirectory('/project')
      await store.toggleDirectory('/project/src')
      await store.toggleDirectory('/project/src')
    })
    const newCallback = exitCallbacks.list.at(-1)
    expect(newCallback).toBeDefined()
    expect(newCallback).not.toBe(oldCallback)
    expect(useFileExplorerStore.getState().pendingCollapses.has('/project/src')).toBe(true)
    fs.unwatchDirectory.mockClear()

    act(() => oldCallback?.())
    expect(useFileExplorerStore.getState().pendingCollapses.has('/project/src')).toBe(true)
    expect(useFileExplorerStore.getState().directoryContents.has('/project/src')).toBe(true)
    expect(fs.unwatchDirectory).not.toHaveBeenCalledWith('/project/src')

    act(() => newCallback?.())
    expect(useFileExplorerStore.getState().pendingCollapses.has('/project/src')).toBe(false)
    expect(useFileExplorerStore.getState().directoryContents.has('/project/src')).toBe(false)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith('/project/src')
    expect(screen.getByText('src')).toBeInTheDocument()
  })
})
