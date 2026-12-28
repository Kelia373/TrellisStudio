import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import notifyWatchEvents from '@/lib/__tests__/fixtures/notify-watch-events.json'
import { filesystemApi } from '@/lib/api'
import { _resetFilesystemStateForTesting } from '@/lib/tauri-filesystem-api'
import type { EditorFileState } from '@/stores/editor-store'
import { useEditorStore } from '@/stores/editor-store'
import { useFileWatcher } from './use-file-watcher'

type WatchEvent = { type: unknown; paths: string[]; attrs: object }

const mocks = vi.hoisted(() => ({
  emit: null as ((event: unknown) => void) | null,
  removeTab: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), warning: vi.fn() })
}))

vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => true }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command !== 'fs_read_file') return undefined
    const filePath = args?.path as string
    try {
      const content = fs.readFileSync(filePath, 'utf8')
      const stat = fs.statSync(filePath)
      return {
        success: true,
        data: {
          content,
          encoding: 'utf-8',
          size: stat.size,
          modifiedAt: stat.mtimeMs,
          contentHash: createHash('sha256').update(content).digest('hex')
        }
      }
    } catch (error) {
      return { success: false, error: String(error), code: 'READ_ERROR' }
    }
  })
}))

vi.mock('@tauri-apps/plugin-fs', () => ({
  watchImmediate: vi.fn(async (_paths: string[], callback: (event: unknown) => void) => {
    mocks.emit = callback
    return () => {}
  }),
  stat: vi.fn(async (filePath: string) => {
    const info = fs.statSync(filePath)
    return {
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      size: info.size,
      mtime: info.mtime
    }
  }),
  open: vi.fn(async () => ({ read: async () => 0, close: async () => {} })),
  readDir: vi.fn(async () => []),
  readFile: vi.fn(async () => new Uint8Array()),
  writeTextFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  copyFile: vi.fn(async () => {})
}))

vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: { getState: () => ({ removeTab: mocks.removeTab }) },
  editorTabId: (filePath: string) => `edit-${filePath}`
}))

vi.mock('@/lib/schedule-git-status-refresh', () => ({
  scheduleGitStatusRefreshForPath: vi.fn()
}))

vi.mock('sonner', () => ({ toast: mocks.toast }))

function WatcherHost(): null {
  useFileWatcher()
  return null
}

function at(event: WatchEvent, ...paths: string[]): WatchEvent {
  return { ...event, paths }
}

function normalize(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function seedOpenFile(filePath: string, content: string, draft?: string): void {
  const fileState: EditorFileState = {
    filePath,
    content: draft ?? content,
    kind: 'text',
    originalContent: content,
    isDirty: draft !== undefined,
    language: 'markdown',
    lastModified: 0,
    viewMode: 'code',
    cursorPosition: { line: 1, col: 1 },
    scrollTop: 0,
    operationStatus: 'idle'
  }
  useEditorStore.setState({ openFiles: new Map([[filePath, fileState]]), activeFilePath: filePath })
}

async function exhaustEvents(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25))
}

describe('desktop watcher replacements verified in a real temp directory', () => {
  let sandbox: string
  let dir: string
  let filePath: string
  let backupPath: string
  let tempPath: string
  let unmount: (() => void) | null = null

  async function mountWatcher(file = filePath): Promise<void> {
    unmount = render(createElement(WatcherHost)).unmount
    const result = await filesystemApi.watchDirectory(normalize(dir))
    expect(result.success).toBe(true)
    expect(mocks.emit).not.toBeNull()
    // Ensure the open path used by the store is the normalized path the
    // desktop watcher events carry.
    seedOpenFile(file, fs.readFileSync(file, 'utf8'))
  }

  function emitEvents(...events: WatchEvent[]): void {
    for (const event of events) mocks.emit?.(event)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    _resetFilesystemStateForTesting()
    useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'termul-watch-replace-'))
    dir = path.join(sandbox, 'project')
    fs.mkdirSync(dir, { recursive: true })
    filePath = normalize(path.join(dir, 'notes.md'))
    backupPath = normalize(path.join(dir, 'notes.md~'))
    tempPath = normalize(path.join(dir, 'notes.md.tmp'))
    fs.writeFileSync(filePath, 'before')
  })

  afterEach(() => {
    unmount?.()
    unmount = null
    useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
    _resetFilesystemStateForTesting()
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('reloads a clean tab after rename-overwrites-the-target and preserves a dirty draft', async () => {
    await mountWatcher()
    fs.writeFileSync(tempPath, 'after')
    fs.renameSync(tempPath, filePath)
    emitEvents(
      at(notifyWatchEvents.removeAny, filePath),
      at(notifyWatchEvents.renameFrom, tempPath),
      at(notifyWatchEvents.renameTo, filePath)
    )
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(filePath)?.content).toBe('after')
    })
    expect(mocks.removeTab).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    unmount?.()
    unmount = null

    seedOpenFile(filePath, 'after', 'draft keeps edits')
    mocks.toast.mockClear()
    mocks.removeTab.mockClear()
    unmount = render(createElement(WatcherHost)).unmount
    await filesystemApi.watchDirectory(normalize(dir))
    fs.writeFileSync(tempPath, 'disk next')
    fs.renameSync(tempPath, filePath)
    emitEvents(
      at(notifyWatchEvents.removeAny, filePath),
      at(notifyWatchEvents.renameFrom, tempPath),
      at(notifyWatchEvents.renameTo, filePath)
    )
    await vi.waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())
    })
    await exhaustEvents()
    const draft = useEditorStore.getState().openFiles.get(filePath)
    expect(draft?.content).toBe('draft keeps edits')
    expect(draft?.isDirty).toBe(true)
    expect(mocks.removeTab).not.toHaveBeenCalled()
  })

  it('reloads a clean tab after moving the file aside and writing a new one, preserving a dirty draft', async () => {
    await mountWatcher()
    fs.renameSync(filePath, backupPath)
    fs.writeFileSync(filePath, 'after')
    emitEvents(
      at(notifyWatchEvents.renameFrom, filePath),
      at(notifyWatchEvents.renameTo, backupPath),
      at(notifyWatchEvents.createFile, filePath),
      at(notifyWatchEvents.modifyData, filePath)
    )
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(filePath)?.content).toBe('after')
    })
    expect(mocks.removeTab).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    unmount?.()
    unmount = null

    seedOpenFile(filePath, 'after', 'draft keeps edits')
    mocks.toast.mockClear()
    mocks.removeTab.mockClear()
    unmount = render(createElement(WatcherHost)).unmount
    await filesystemApi.watchDirectory(normalize(dir))
    fs.renameSync(filePath, backupPath)
    fs.writeFileSync(filePath, 'disk next')
    emitEvents(
      at(notifyWatchEvents.renameFrom, filePath),
      at(notifyWatchEvents.renameTo, backupPath),
      at(notifyWatchEvents.createFile, filePath),
      at(notifyWatchEvents.modifyData, filePath)
    )
    await vi.waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())
    })
    await exhaustEvents()
    const draft = useEditorStore.getState().openFiles.get(filePath)
    expect(draft?.content).toBe('draft keeps edits')
    expect(draft?.isDirty).toBe(true)
    expect(mocks.removeTab).not.toHaveBeenCalled()
  })

  it('reloads a clean tab after a real git checkout rebuilds a deleted file, preserving a dirty draft', async () => {
    const git = (args: string[]): void => {
      execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    }
    git(['init', '--quiet'])
    git(['add', '--', 'notes.md'])
    git([
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '-m',
      'init'
    ])

    await mountWatcher()
    // Make the editor's clean buffer stale so reload work is observable.
    seedOpenFile(filePath, 'stale')
    fs.unlinkSync(filePath)
    git(['checkout', '--', 'notes.md'])
    emitEvents(
      at(notifyWatchEvents.removeAny, filePath),
      at(notifyWatchEvents.createAny, filePath),
      at(notifyWatchEvents.modifyData, filePath)
    )
    await vi.waitFor(() => {
      expect(useEditorStore.getState().openFiles.get(filePath)?.content).toBe('before')
    })
    expect(mocks.removeTab).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    unmount?.()
    unmount = null

    seedOpenFile(filePath, 'before', 'draft keeps edits')
    mocks.toast.mockClear()
    mocks.removeTab.mockClear()
    unmount = render(createElement(WatcherHost)).unmount
    await filesystemApi.watchDirectory(normalize(dir))
    fs.unlinkSync(filePath)
    git(['checkout', '--', 'notes.md'])
    emitEvents(
      at(notifyWatchEvents.removeAny, filePath),
      at(notifyWatchEvents.createAny, filePath),
      at(notifyWatchEvents.modifyData, filePath)
    )
    await vi.waitFor(() => {
      expect(mocks.toast).toHaveBeenCalledWith('File changed externally', expect.anything())
    })
    await exhaustEvents()
    const draft = useEditorStore.getState().openFiles.get(filePath)
    expect(draft?.content).toBe('draft keeps edits')
    expect(draft?.isDirty).toBe(true)
    expect(mocks.removeTab).not.toHaveBeenCalled()
  })
})
