import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { watchImmediate } from '@tauri-apps/plugin-fs'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectRootWatch } from '@/layouts/workspace-layout/use-project-root-watch'
import { resetReconciledUnresolvedForTests } from '@/lib/active-working-copy'
import { filesystemApi } from '@/lib/api'
import { registerPendingEditorContent } from '@/lib/editor-pending-content'
import { _resetFilesystemStateForTesting } from '@/lib/tauri-filesystem-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import type { EditorFileState } from '@/stores/editor-store'
import { useEditorStore } from '@/stores/editor-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project, Worktree } from '@/types/project'
import { useFileWatcher } from './use-file-watcher'

type WatchEvent = { type: unknown; paths: string[]; attrs: object }
type DesktopWatcher = {
  paths: string[]
  cb: (event: WatchEvent) => void
  closed: boolean
  close: ReturnType<typeof vi.fn>
}

const mocks = vi.hoisted(() => ({
  watchers: [] as DesktopWatcher[],
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() })
}))

vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => true }))
vi.mock('@/lib/worktree-reconciler', () => ({
  reconcileProjectWorktrees: vi.fn(async () => 'unchanged')
}))
vi.mock('@/lib/schedule-git-status-refresh', () => ({
  scheduleGitStatusRefreshForPath: vi.fn()
}))
vi.mock('sonner', () => ({ toast: mocks.toast }))

vi.mock('@tauri-apps/plugin-fs', () => ({
  watchImmediate: vi.fn(async (paths: string[], cb: (event: WatchEvent) => void) => {
    const entry: DesktopWatcher = {
      paths: Array.isArray(paths) ? paths : [paths],
      cb,
      closed: false,
      close: vi.fn()
    }
    mocks.watchers.push(entry)
    return () => {
      entry.closed = true
      entry.close()
    }
  }),
  stat: vi.fn(),
  open: vi.fn(),
  readDir: vi.fn(),
  readFile: vi.fn(),
  writeTextFile: vi.fn(),
  mkdir: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  copyFile: vi.fn()
}))

function norm(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function parentOf(filePath: string): string {
  const normalized = norm(filePath)
  const slash = normalized.lastIndexOf('/')
  return slash <= 0 ? normalized : normalized.slice(0, slash)
}

function createDesktopWatcher(paths: string[], cb: (event: WatchEvent) => void) {
  const entry: DesktopWatcher = {
    paths: Array.isArray(paths) ? paths : [paths],
    cb,
    closed: false,
    close: vi.fn()
  }
  mocks.watchers.push(entry)
  return () => {
    entry.closed = true
    entry.close()
  }
}

function requestedWatchPaths(paths: unknown): string[] {
  return (Array.isArray(paths) ? paths : [paths]).map((value) => norm(String(value)))
}

function mkdirp(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

function createTempProject(): string {
  return norm(fs.mkdtempSync(path.join(os.tmpdir(), 'trellis-desktop-watch-')))
}

function project(id: string, root: string, worktrees: Worktree[] = []): Project {
  return { id, name: id, color: 'blue', path: root, worktrees } as Project
}

function worktree(id: string, root: string): Worktree {
  return {
    id,
    name: id,
    branch: `chat/${id}`,
    path: `${root}/.termul/worktrees/${id}`,
    createdAt: '2026-01-01T00:00:00.000Z'
  }
}

function editorFile(
  filePath: string,
  content: string,
  options: { dirty?: boolean; lastModified?: number; draftConflict?: boolean } = {}
): EditorFileState {
  const text = {
    filePath,
    content: options.dirty ? `${content} draft` : content,
    kind: 'text' as const,
    originalContent: content,
    isDirty: options.dirty === true,
    language: 'markdown' as const,
    lastModified: options.lastModified ?? 0,
    viewMode: 'code' as const,
    cursorPosition: { line: 1, col: 1 },
    scrollTop: 0,
    operationStatus: 'idle' as const
  }
  if (options.draftConflict) {
    return {
      ...text,
      draftConflict: {
        draftContent: `${content} conflicted draft`,
        draftSavedAt: Date.now()
      }
    }
  }
  return text
}

function seedOpenFile(
  filePath: string,
  content: string,
  options: { dirty?: boolean; draftConflict?: boolean } = {}
): void {
  const state = editorFile(filePath, content, options)
  act(() => {
    useEditorStore.setState({
      openFiles: new Map([[filePath, state]]),
      activeFilePath: filePath
    })
  })
}

function activeWatcherDirs(): string[] {
  return mocks.watchers
    .filter((watcher) => !watcher.closed)
    .flatMap((watcher) => watcher.paths.map(norm))
    .sort()
}

function emitModify(filePath: string): number {
  const normalized = norm(filePath)
  const parent = parentOf(normalized)
  const event: WatchEvent = {
    type: { modify: { kind: 'data', mode: 'any' } },
    paths: [normalized],
    attrs: {}
  }
  let delivered = 0
  for (const watcher of mocks.watchers) {
    if (watcher.closed) continue
    if (watcher.paths.map(norm).includes(parent)) {
      watcher.cb(event)
      delivered += 1
    }
  }
  return delivered
}

function externalWrite(filePath: string, content: string): number {
  fs.writeFileSync(filePath, content, 'utf8')
  return emitModify(filePath)
}

async function flush(ms = 15): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

function TestWorkspaceHooks(): void {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const activeProject = useProjectStore((state) =>
    state.projects.find((candidate) => candidate.id === activeProjectId)
  )
  useProjectRootWatch({ activeProject, activeProjectId })
  useFileWatcher()
}

describe('desktop file watch ownership (real stores/hooks, isolated temp dirs)', () => {
  let sandbox = ''
  let unmount: (() => void) | null = null
  let cleanupPending: Array<() => void> = []

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(watchImmediate).mockReset()
    vi.mocked(watchImmediate).mockImplementation(async (paths, cb) => {
      const list = Array.isArray(paths) ? paths : [paths]
      return createDesktopWatcher(list.map(String), cb as unknown as (event: WatchEvent) => void)
    })
    mocks.watchers.length = 0
    cleanupPending = []
    _resetFilesystemStateForTesting()
    resetReconciledUnresolvedForTests()
    resetShellLayoutStoreForTests()
    useShellLayoutStore.setState({ status: 'unavailable', worktreePickByProject: {} })
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotWorkspaceStore.setState({ bots: [] })
    useBotGroupsStore.setState({ groups: [], homesByGroup: {}, selectedProjectByGroup: {} })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1',
      parkedTrees: {}
    })
    useFileExplorerStore.setState({
      rootPath: null,
      scopeRoot: null,
      worktreeRoot: null,
      expandedDirs: new Set(),
      directoryContents: new Map(),
      selectedPaths: new Set(),
      loadingDirs: new Set(),
      pendingCollapses: new Map(),
      rootLoadError: null
    })
    useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
    vi.spyOn(filesystemApi, 'readDirectory').mockResolvedValue({ success: true, data: [] })
    vi.spyOn(filesystemApi, 'readFile').mockImplementation(async (filePath: string) => {
      const content = fs.readFileSync(filePath, 'utf8')
      return {
        success: true,
        data: {
          content,
          encoding: 'utf-8',
          size: Buffer.byteLength(content),
          modifiedAt: Date.now(),
          contentHash: 'test-hash'
        }
      } as Awaited<ReturnType<typeof filesystemApi.readFile>>
    })
    vi.spyOn(filesystemApi, 'getFileInfo').mockResolvedValue({
      success: true,
      data: {
        path: '',
        name: '',
        type: 'file',
        extension: null,
        size: 0,
        modifiedAt: 0,
        isDirectory: false
      }
    } as Awaited<ReturnType<typeof filesystemApi.getFileInfo>>)
    sandbox = createTempProject()
  })

  afterEach(() => {
    unmount?.()
    unmount = null
    for (const cleanup of cleanupPending) cleanup()
    cleanupPending = []
    useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
    _resetFilesystemStateForTesting()
    mocks.watchers.length = 0
    vi.restoreAllMocks()
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  async function mountProject(root: string, wt?: Worktree): Promise<void> {
    mkdirp(root)
    const worktrees = wt ? [wt] : []
    useProjectStore.setState({
      projects: [project('a', root, worktrees)],
      activeProjectId: 'a'
    })
    useShellLayoutStore.setState({ worktreePickByProject: {} })
    unmount = renderHook(() => TestWorkspaceHooks()).unmount
    await flush()
  }

  it('reloads a clean nested editor file after collapsing its subdirectory', async () => {
    const root = `${sandbox}/project`
    const src = `${root}/src`
    const file = `${src}/notes.md`
    await mountProject(root)
    mkdirp(src)
    fs.writeFileSync(file, 'before')

    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
      await useFileExplorerStore.getState().toggleDirectory(src)
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root, src])
    seedOpenFile(file, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root, src])

    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(src)
      useFileExplorerStore.getState().finalizeDirectoryCollapse(src)
    })
    await flush(20)

    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
  })

  it('reloads a clean old-root editor file after switching to a worktree', async () => {
    const root = `${sandbox}/project`
    const wt = worktree('wt1', root)
    const file = `${root}/notes.md`
    await mountProject(root, wt)
    fs.mkdirSync(wt.path, { recursive: true })
    fs.writeFileSync(file, 'before')

    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
    })
    seedOpenFile(file, 'before')
    await flush(20)

    act(() => {
      useShellLayoutStore.setState({ worktreePickByProject: { a: wt.path } })
    })
    await vi.waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe(wt.path)
    })
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(wt.path)
    })
    await flush(20)
    expect(activeWatcherDirs()).toContain(root)
    expect(activeWatcherDirs()).toContain(wt.path)

    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
  })

  it('preserves a dirty draft and prompts when a file in a collapsed subdirectory changes on disk', async () => {
    const root = `${sandbox}/project`
    const src = `${root}/src`
    const file = `${src}/notes.md`
    await mountProject(root)
    mkdirp(src)
    fs.writeFileSync(file, 'before')

    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
      await useFileExplorerStore.getState().toggleDirectory(src)
    })
    seedOpenFile(file, 'before', { dirty: true })
    await flush(20)
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(src)
      useFileExplorerStore.getState().finalizeDirectoryCollapse(src)
    })
    mocks.toast.mockClear()
    expect(externalWrite(file, 'disk after')).toBe(1)

    await flush(50)
    const state = useEditorStore.getState().openFiles.get(file)
    expect(state?.content).toBe('before draft')
    expect(state?.isDirty).toBe(true)
    expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())
  })

  it('preserves unsynced editor input and prompts when the file changes on disk', async () => {
    const root = `${sandbox}/project`
    const src = `${root}/src`
    const file = `${src}/notes.md`
    await mountProject(root)
    mkdirp(src)
    fs.writeFileSync(file, 'before')

    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
      await useFileExplorerStore.getState().toggleDirectory(src)
    })
    seedOpenFile(file, 'before')
    const unregister = registerPendingEditorContent(file, () => true)
    cleanupPending.push(unregister)
    await flush(20)
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(src)
      useFileExplorerStore.getState().finalizeDirectoryCollapse(src)
    })
    mocks.toast.mockClear()
    expect(externalWrite(file, 'disk after')).toBe(1)

    await flush(50)
    expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('before')
    expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())
  })

  it('keeps one host watcher for a shared path and delivers each event once', async () => {
    const root = `${sandbox}/shared`
    const file = `${root}/notes.md`
    await mountProject(root)
    fs.writeFileSync(file, 'before')

    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
    })
    seedOpenFile(file, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root])
    expect(mocks.watchers.filter((watcher) => !watcher.closed)).toHaveLength(1)

    const readSpy = vi.spyOn(filesystemApi, 'readFile')
    readSpy.mockClear()
    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
    expect(readSpy).toHaveBeenCalledTimes(1)
  })

  it('releases an open file parent watcher when the last page closes', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    seedOpenFile(file, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toContain(deep)

    act(() => {
      expect(useEditorStore.getState().closeFileIfIdle(file)).toBe(true)
    })
    await flush(20)
    expect(activeWatcherDirs()).not.toContain(deep)
  })

  it('moves an open file parent watcher across rename and still reloads the new path', async () => {
    const root = `${sandbox}/project`
    const src = `${root}/src`
    const other = `${root}/other`
    const oldFile = `${src}/notes.md`
    const newFile = `${other}/renamed.md`
    await mountProject(root)
    mkdirp(src)
    mkdirp(other)
    fs.writeFileSync(oldFile, 'before')
    fs.writeFileSync(newFile, 'before')
    seedOpenFile(oldFile, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toContain(src)

    act(() => {
      useEditorStore.getState().renameOpenFile(oldFile, newFile)
    })
    await flush(20)
    expect(activeWatcherDirs()).not.toContain(src)
    expect(activeWatcherDirs()).toContain(other)

    expect(externalWrite(newFile, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(newFile)?.content).toBe('after')
    })
  })

  it('releases open-file directory watches when the watcher hook unmounts', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    seedOpenFile(file, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toContain(deep)

    unmount?.()
    unmount = null
    await flush(20)
    expect(activeWatcherDirs()).not.toContain(deep)
    expect(activeWatcherDirs()).toEqual([])
  })

  it('keeps a same-directory rename on the existing parent watcher without a gap or duplicate', async () => {
    const root = `${sandbox}/project`
    const src = `${root}/src`
    const oldFile = `${src}/old.md`
    const newFile = `${src}/new.md`
    await mountProject(root)
    mkdirp(src)
    fs.writeFileSync(oldFile, 'before')
    fs.writeFileSync(newFile, 'before')
    seedOpenFile(oldFile, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root, src])
    const srcWatcher = mocks.watchers.find((watcher) => watcher.paths.map(norm).includes(src))
    expect(srcWatcher).toBeTruthy()

    act(() => {
      useEditorStore.getState().renameOpenFile(oldFile, newFile)
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root, src])
    expect(mocks.watchers.filter((watcher) => !watcher.closed)).toHaveLength(2)
    expect(srcWatcher?.close).not.toHaveBeenCalled()

    expect(externalWrite(newFile, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(newFile)?.content).toBe('after')
    })
  })

  it('keeps a shared root watcher until root, explorer and editor owners each release it', async () => {
    const root = `${sandbox}/shared-owners`
    const file = `${root}/notes.md`
    await mountProject(root)
    fs.writeFileSync(file, 'before')
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
    })
    seedOpenFile(file, 'before')
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root])
    expect(mocks.watchers.filter((watcher) => !watcher.closed)).toHaveLength(1)
    const sharedWatcher = mocks.watchers[0]
    expect(sharedWatcher.close).not.toHaveBeenCalled()

    // Re-syncing the same editor owner is idempotent.
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([[file, editorFile(file, 'before')]]),
        activeFilePath: file
      })
    })
    await flush(20)
    expect(mocks.watchers).toHaveLength(1)
    expect(sharedWatcher.close).not.toHaveBeenCalled()

    // Editor owner releases; root + explorer owners keep the shared watcher.
    act(() => {
      expect(useEditorStore.getState().closeFileIfIdle(file)).toBe(true)
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root])
    expect(sharedWatcher.close).not.toHaveBeenCalled()

    // Explorer owner releases; the root owner alone keeps the watcher alive.
    act(() => {
      useFileExplorerStore.getState().setRootPath(null)
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root])
    expect(sharedWatcher.close).not.toHaveBeenCalled()

    // Unmounting the hooks releases the final root owner; no residual watcher.
    unmount?.()
    unmount = null
    await flush(20)
    expect(sharedWatcher.close).toHaveBeenCalledTimes(1)
    expect(activeWatcherDirs()).toEqual([])
  })

  it('preserves dirty draft and unsynced input for files left open in the old worktree root', async () => {
    const root = `${sandbox}/project`
    const wt = worktree('wt1', root)
    const dirtyFile = `${root}/dirty.md`
    const pendingFile = `${root}/pending.md`
    await mountProject(root, wt)
    fs.mkdirSync(wt.path, { recursive: true })
    fs.writeFileSync(dirtyFile, 'before')
    fs.writeFileSync(pendingFile, 'before')
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(root)
    })
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([
          [dirtyFile, editorFile(dirtyFile, 'before', { dirty: true })],
          [pendingFile, editorFile(pendingFile, 'before')]
        ]),
        activeFilePath: dirtyFile
      })
    })
    const unregister = registerPendingEditorContent(pendingFile, () => true)
    cleanupPending.push(unregister)
    await flush(20)

    act(() => {
      useShellLayoutStore.setState({ worktreePickByProject: { a: wt.path } })
    })
    await vi.waitFor(() => {
      expect(useFileExplorerStore.getState().rootPath).toBe(wt.path)
    })
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(wt.path)
    })
    await flush(20)

    mocks.toast.mockClear()
    expect(externalWrite(dirtyFile, 'disk dirty')).toBe(1)
    await flush(40)
    expect(useEditorStore.getState().openFiles.get(dirtyFile)?.content).toBe('before draft')
    expect(useEditorStore.getState().openFiles.get(dirtyFile)?.isDirty).toBe(true)
    expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())

    mocks.toast.mockClear()
    expect(externalWrite(pendingFile, 'disk pending')).toBe(1)
    await flush(40)
    expect(useEditorStore.getState().openFiles.get(pendingFile)?.content).toBe('before')
    expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())
  })

  it('releases all open-file parent watchers when all files are cleared', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const other = `${root}/other`
    const first = `${deep}/a.md`
    const second = `${other}/b.md`
    await mountProject(root)
    mkdirp(deep)
    mkdirp(other)
    fs.writeFileSync(first, 'a')
    fs.writeFileSync(second, 'b')
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([
          [first, editorFile(first, 'a')],
          [second, editorFile(second, 'b')]
        ]),
        activeFilePath: first
      })
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root, deep, other].sort())

    act(() => {
      useEditorStore.getState().clearAllFiles()
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([root])
  })

  it('retries a refused parent watch (success:false) and recovers without closing the page', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    const originalWatch = filesystemApi.watchDirectory.bind(filesystemApi)
    let attempts = 0
    vi.spyOn(filesystemApi, 'watchDirectory').mockImplementation((dirPath) => {
      if (norm(dirPath) === deep) {
        attempts += 1
        if (attempts === 1) {
          return Promise.resolve({
            success: false,
            error: 'transient watch refusal',
            code: 'WATCH_ERROR'
          })
        }
      }
      return originalWatch(dirPath)
    })
    mocks.toast.error.mockClear()
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(attempts).toBe(1)
    })
    await flush(20)
    expect(activeWatcherDirs()).not.toContain(deep)
    // Re-syncing the same open file during backoff must not duplicate retries.
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([[file, editorFile(file, 'before')]]),
        activeFilePath: file
      })
    })
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([[file, editorFile(file, 'before')]]),
        activeFilePath: file
      })
    })
    await flush(10)
    expect(attempts).toBe(1)

    await vi.waitFor(
      () => {
        expect(activeWatcherDirs()).toContain(deep)
      },
      { timeout: 2500 }
    )
    expect(attempts).toBe(2)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
  })

  it('retries a rejected parent watch and recovers without closing the page', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    const originalWatch = filesystemApi.watchDirectory.bind(filesystemApi)
    let attempts = 0
    vi.spyOn(filesystemApi, 'watchDirectory').mockImplementation((dirPath) => {
      if (norm(dirPath) === deep) {
        attempts += 1
        if (attempts === 1) return Promise.reject(new Error('watch promise rejected'))
      }
      return originalWatch(dirPath)
    })
    mocks.toast.error.mockClear()
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(attempts).toBe(1)
    })
    await flush(20)
    expect(activeWatcherDirs()).not.toContain(deep)

    await vi.waitFor(
      () => {
        expect(activeWatcherDirs()).toContain(deep)
      },
      { timeout: 2500 }
    )
    expect(attempts).toBe(2)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
  })

  it('shares one transient host-watch failure across two open files in the same directory', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const first = `${deep}/a.md`
    const second = `${deep}/b.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(first, 'one')
    fs.writeFileSync(second, 'two')
    let deepAttempts = 0
    vi.mocked(watchImmediate).mockImplementation((paths, cb) => {
      const requested = requestedWatchPaths(paths)
      if (requested.includes(deep)) {
        deepAttempts += 1
        if (deepAttempts === 1) return Promise.reject(new Error('shared host failure'))
      }
      return Promise.resolve(
        createDesktopWatcher(requested, cb as unknown as (event: WatchEvent) => void)
      )
    })
    mocks.toast.error.mockClear()
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([
          [first, editorFile(first, 'one')],
          [second, editorFile(second, 'two')]
        ]),
        activeFilePath: first
      })
    })
    await vi.waitFor(() => {
      expect(deepAttempts).toBe(1)
    })
    await flush(20)
    expect(activeWatcherDirs()).not.toContain(deep)

    await vi.waitFor(
      () => {
        expect(activeWatcherDirs()).toContain(deep)
      },
      { timeout: 2500 }
    )
    expect(deepAttempts).toBe(2)
    expect(activeWatcherDirs().filter((dir) => dir === deep)).toHaveLength(1)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(externalWrite(first, 'one after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(first)?.content).toBe('one after')
    })
  })

  it('exhausts finite retries and shows one explicit notice for a shared directory failure', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const first = `${deep}/a.md`
    const second = `${deep}/b.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(first, 'one')
    fs.writeFileSync(second, 'two')
    let deepAttempts = 0
    vi.mocked(watchImmediate).mockImplementation((paths, cb) => {
      const requested = requestedWatchPaths(paths)
      if (requested.includes(deep)) {
        deepAttempts += 1
        return Promise.reject(new Error('host watch unavailable'))
      }
      return Promise.resolve(
        createDesktopWatcher(requested, cb as unknown as (event: WatchEvent) => void)
      )
    })
    mocks.toast.error.mockClear()
    act(() => {
      useEditorStore.setState({
        openFiles: new Map([
          [first, editorFile(first, 'one')],
          [second, editorFile(second, 'two')]
        ]),
        activeFilePath: first
      })
    })

    await vi.waitFor(
      () => {
        expect(mocks.toast.error).toHaveBeenCalled()
      },
      { timeout: 3500 }
    )
    expect(deepAttempts).toBe(4)
    expect(mocks.toast.error).toHaveBeenCalledTimes(1)
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'File change detection unavailable',
      expect.objectContaining({
        description: expect.stringContaining('will not refresh open files automatically')
      })
    )
    await flush(350)
    expect(deepAttempts).toBe(4)
    expect(activeWatcherDirs()).not.toContain(deep)
  })

  it('ignores a late host failure from a closed/reopened file and keeps the new watcher', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    const firstWatch = Promise.withResolvers<() => void>()
    let deepAttempts = 0
    vi.mocked(watchImmediate).mockImplementation((paths, cb) => {
      const requested = requestedWatchPaths(paths)
      if (requested.includes(deep)) {
        deepAttempts += 1
        if (deepAttempts === 1) return firstWatch.promise
      }
      return Promise.resolve(
        createDesktopWatcher(requested, cb as unknown as (event: WatchEvent) => void)
      )
    })
    mocks.toast.error.mockClear()
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(deepAttempts).toBe(1)
    })

    act(() => {
      expect(useEditorStore.getState().closeFileIfIdle(file)).toBe(true)
    })
    await flush(10)
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(activeWatcherDirs()).toContain(deep)
    })
    expect(deepAttempts).toBe(2)

    firstWatch.reject(new Error('late failure from the old pending watch'))
    await flush(60)
    expect(activeWatcherDirs()).toContain(deep)
    expect(deepAttempts).toBe(2)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
  })

  it('ignores a late rejected hook promise after close/reopen and preserves the new owner', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    const firstWatch = Promise.withResolvers<{
      success: boolean
      error?: string
      code?: string
    }>()
    const originalWatch = filesystemApi.watchDirectory.bind(filesystemApi)
    let deepAttempts = 0
    vi.spyOn(filesystemApi, 'watchDirectory').mockImplementation((dirPath) => {
      if (norm(dirPath) === deep) {
        deepAttempts += 1
        if (deepAttempts === 1) return firstWatch.promise
      }
      return originalWatch(dirPath)
    })
    mocks.toast.error.mockClear()
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(deepAttempts).toBe(1)
    })
    act(() => {
      expect(useEditorStore.getState().closeFileIfIdle(file)).toBe(true)
    })
    await flush(10)
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(activeWatcherDirs()).toContain(deep)
    })
    expect(deepAttempts).toBe(2)

    firstWatch.reject(new Error('late rejected hook attempt'))
    await flush(60)
    expect(activeWatcherDirs()).toContain(deep)
    expect(deepAttempts).toBe(2)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(externalWrite(file, 'after')).toBe(1)
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(file)?.content).toBe('after')
    })
  })

  it('cancels pending retry work on unmount and ignores late failures', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    const firstWatch = Promise.withResolvers<{
      success: boolean
      error?: string
      code?: string
    }>()
    const originalWatch = filesystemApi.watchDirectory.bind(filesystemApi)
    let deepAttempts = 0
    vi.spyOn(filesystemApi, 'watchDirectory').mockImplementation((dirPath) => {
      if (norm(dirPath) === deep) {
        deepAttempts += 1
        if (deepAttempts === 1) return firstWatch.promise
      }
      return originalWatch(dirPath)
    })
    mocks.toast.error.mockClear()
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(deepAttempts).toBe(1)
    })

    unmount?.()
    unmount = null
    await flush(20)
    firstWatch.resolve({ success: false, error: 'late failure after unmount', code: 'WATCH_ERROR' })
    await flush(350)
    expect(deepAttempts).toBe(1)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(activeWatcherDirs()).toEqual([])
  })

  it('clears a scheduled retry timer on unmount and does not retry after', async () => {
    const root = `${sandbox}/project`
    const deep = `${root}/src/deep`
    const file = `${deep}/notes.md`
    await mountProject(root)
    mkdirp(deep)
    fs.writeFileSync(file, 'before')
    const originalWatch = filesystemApi.watchDirectory.bind(filesystemApi)
    let deepAttempts = 0
    vi.spyOn(filesystemApi, 'watchDirectory').mockImplementation((dirPath) => {
      if (norm(dirPath) === deep) {
        deepAttempts += 1
        return Promise.resolve({
          success: false,
          error: 'retry timer will be cancelled',
          code: 'WATCH_ERROR'
        })
      }
      return originalWatch(dirPath)
    })
    mocks.toast.error.mockClear()
    seedOpenFile(file, 'before')
    await vi.waitFor(() => {
      expect(deepAttempts).toBe(1)
    })
    await flush(20)

    unmount?.()
    unmount = null
    await flush(300)
    expect(deepAttempts).toBe(1)
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(activeWatcherDirs()).toEqual([])
  })

  it('releases an explorer-owned incoming root watcher if the root changes again before re-expanding', async () => {
    const rootA = `${sandbox}/root-a`
    const rootB = `${sandbox}/root-b`
    mkdirp(rootA)
    mkdirp(rootB)
    useFileExplorerStore.getState().setRootPath(rootA)
    await act(async () => {
      await useFileExplorerStore.getState().toggleDirectory(rootA)
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([rootA])

    // Re-rooting to the same incoming path keeps the explorer owner and resets
    // the expanded tree; switching away before auto-expand must still release it.
    act(() => {
      useFileExplorerStore.getState().setRootPath(rootA)
    })
    await flush(10)
    expect(activeWatcherDirs()).toEqual([rootA])
    act(() => {
      useFileExplorerStore.getState().setRootPath(rootB)
    })
    await flush(20)
    expect(activeWatcherDirs()).toEqual([])
  })
})
