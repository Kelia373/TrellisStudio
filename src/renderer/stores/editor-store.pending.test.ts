import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  filesystemApi: { getFileInfo: vi.fn(), readFile: vi.fn(), writeFile: vi.fn() }
}))
vi.mock('@/lib/editor-content-flush', () => ({ flushEditorContent: vi.fn() }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/schedule-git-status-refresh', () => ({
  scheduleGitStatusRefreshForPath: vi.fn()
}))

import { filesystemApi } from '@/lib/api'
import { flushEditorContent } from '@/lib/editor-content-flush'
import { registerPendingEditorContent } from '@/lib/editor-pending-content'
import { useEditorStore } from './editor-store'

const path = '/project/pending.ts'
const diskHash = 'e'.repeat(64)

function openClean(): void {
  useEditorStore.setState({
    openFiles: new Map([
      [
        path,
        {
          filePath: path,
          kind: 'text',
          content: 'on disk',
          originalContent: 'on disk',
          isDirty: false,
          language: 'typescript',
          lastModified: 10,
          viewMode: 'code',
          cursorPosition: { line: 1, col: 1 },
          scrollTop: 0,
          operationStatus: 'idle',
          contentHash: diskHash,
          tracksHash: true
        }
      ]
    ]),
    activeFilePath: path
  })
}

let unregister: (() => void) | undefined

describe('pending live-editor buffer is unsaved before its debounce reaches the store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    openClean()
    vi.mocked(flushEditorContent).mockReset()
    vi.mocked(filesystemApi.writeFile).mockReset()
    vi.mocked(filesystemApi.writeFile).mockResolvedValue({ success: true, data: undefined })
  })

  afterEach(() => {
    unregister?.()
    unregister = undefined
    useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
  })

  it('counts a clean store file with a pending editor buffer as dirty for app-close/close guards', () => {
    let pending = true
    unregister = registerPendingEditorContent(path, () => pending)

    expect(useEditorStore.getState().getDirtyFileCount()).toBe(1)
    expect(useEditorStore.getState().hasDirtyFiles()).toBe(true)

    pending = false
    expect(useEditorStore.getState().getDirtyFileCount()).toBe(0)
  })

  it('saveAllDirty flushes the pending buffer into the store and saves it with the checked hash', async () => {
    let pending = true
    unregister = registerPendingEditorContent(path, () => pending)
    vi.mocked(flushEditorContent).mockImplementation(async (filePath) => {
      pending = false
      useEditorStore.getState().updateContent(filePath, 'typed just now')
    })

    await useEditorStore.getState().saveAllDirty()

    expect(flushEditorContent).toHaveBeenCalledWith(path)
    expect(filesystemApi.writeFile).toHaveBeenCalledWith(path, 'typed just now', {
      expected: { sha256: diskHash }
    })
    expect(useEditorStore.getState().openFiles.get(path)).toMatchObject({
      content: 'typed just now',
      originalContent: 'typed just now',
      isDirty: false
    })
    expect(useEditorStore.getState().getDirtyFileCount()).toBe(0)
  })
})
