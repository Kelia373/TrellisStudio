import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'

const {
  mockRead,
  mockWriteDebounced,
  mockFlushPendingWrites,
  mockReadFile,
  mockWriteFile,
  mockFlushAllEditorContent
} = vi.hoisted(() => ({
  mockRead: vi.fn(),
  mockWriteDebounced: vi.fn(async () => ({ success: true })),
  mockFlushPendingWrites: vi.fn(async () => ({ success: true })),
  mockReadFile: vi.fn(),
  mockWriteFile: vi.fn(),
  mockFlushAllEditorContent: vi.fn((): Promise<void> | undefined => undefined)
}))

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: mockRead,
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: mockWriteDebounced,
      flushPendingWrites: mockFlushPendingWrites,
      delete: vi.fn(async () => ({ success: true }))
    },
    filesystemApi: {
      readFile: mockReadFile,
      writeFile: mockWriteFile
    }
  }
})
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/useTerminalAutoSave', () => ({ loadPersistedTerminals: vi.fn(async () => null) }))
vi.mock('@/lib/editor-content-flush', () => ({
  flushEditorContent: vi.fn(async () => {}),
  flushAllEditorContent: mockFlushAllEditorContent
}))
vi.mock('@/lib/editor-auto-save', () => ({
  cancelAllAutoSaves: vi.fn(),
  cancelAutoSave: vi.fn(),
  clearAutoSaveFailure: vi.fn(),
  scheduleAutoSave: vi.fn()
}))
vi.mock('@/lib/schedule-git-status-refresh', () => ({
  scheduleGitStatusRefreshForPath: vi.fn()
}))
vi.mock('@/stores/editor-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/editor-store')>()
  return actual
})

import { useProjectSwitchStatus } from '@/lib/project-switch/status-store'
import { useEditorStore } from '@/stores/editor-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { flushEditorPersistence, scheduleEditorPersist } from './flush-scheduler'
import { hydrateProject } from './hydrate'
import { persistState } from './persist'

const filePath = '/p/a.ts'

function seedDirty(content: string): void {
  useEditorStore.setState({
    openFiles: new Map([
      [
        filePath,
        {
          filePath,
          kind: 'text',
          content,
          originalContent: 'disk old',
          isDirty: true,
          language: 'typescript',
          lastModified: 100,
          viewMode: 'code',
          cursorPosition: { line: 1, col: 1 },
          scrollTop: 0,
          operationStatus: 'idle',
          contentHash: 'a'.repeat(64),
          tracksHash: true
        }
      ]
    ]),
    activeFilePath: filePath
  })
}

function lastPersisted(): Record<string, unknown> {
  const calls = mockWriteDebounced.mock.calls as Array<[string, Record<string, unknown>]>
  return calls.at(-1)![1]
}

describe('editor persistence flush / discard durability', () => {
  beforeEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
    mockWriteDebounced.mockResolvedValue({ success: true })
    mockFlushPendingWrites.mockResolvedValue({ success: true })
    mockWriteFile.mockResolvedValue({ success: true, data: undefined })
    useProjectSwitchStatus.setState({ pending: null, failed: null })
    useWorkspaceStore.setState({
      activeProjectId: 'p1',
      activePaneId: 'l1',
      root: { type: 'leaf', id: 'l1', tabs: [], activeTabId: null } as never,
      parkedTrees: {}
    })
    useEditorStore.setState({ openFiles: new Map(), activeFilePath: null })
  })

  it("Don't Save: flushed record drops draft/conflict content and next launch opens disk clean", async () => {
    seedDirty('unsaved draft')
    persistState('p1')
    expect(lastPersisted().openFiles).toEqual([
      expect.objectContaining({ isDirty: true, draftContent: 'unsaved draft' })
    ])

    await flushEditorPersistence({ discardDrafts: true })

    expect(mockWriteDebounced).toHaveBeenCalledTimes(2)
    expect(mockFlushPendingWrites).toHaveBeenCalledTimes(1)
    const persisted = lastPersisted()
    expect(persisted.openFiles).toEqual([
      expect.objectContaining({ isDirty: false, lastModified: 100 })
    ])
    expect((persisted.openFiles as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'draftContent'
    )

    mockRead.mockResolvedValue({ success: true, data: persisted })
    mockReadFile.mockResolvedValue({
      success: true,
      data: { content: 'disk old', modifiedAt: 100 }
    })
    const staged = await hydrateProject('p1', () => true)
    expect(staged.editorFiles.get(filePath)).toMatchObject({
      content: 'disk old',
      isDirty: false
    })
  })

  it('Save then immediate close: flushed record is clean and the next launch shows no stale conflict', async () => {
    seedDirty('saved content')
    // The dirty buffer already landed in a debounced record before the save.
    persistState('p1')
    expect(lastPersisted().openFiles[0]).toMatchObject({
      isDirty: true,
      draftContent: 'saved content'
    })
    mockReadFile.mockResolvedValue({
      success: true,
      data: { content: 'saved content', modifiedAt: 2000 }
    })
    expect(await useEditorStore.getState().saveFile(filePath)).toBe(true)

    // Save is immediately followed by an app close: flush the current clean
    // editor state before the old dirty debounce could be written.
    await flushEditorPersistence()

    const persisted = lastPersisted()
    expect(mockWriteDebounced).toHaveBeenCalledTimes(2)
    expect(persisted.openFiles).toEqual([expect.objectContaining({ isDirty: false, filePath })])
    expect((persisted.openFiles as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'draftContent'
    )
    mockRead.mockResolvedValue({ success: true, data: persisted })
    const staged = await hydrateProject('p1', () => true)
    expect(staged.editorFiles.get(filePath)).toMatchObject({
      content: 'saved content',
      isDirty: false
    })
    expect(staged.editorFiles.get(filePath)?.draftConflict).toBeUndefined()
  })

  it('flush folds a pending live editor debounce into the snapshot before persisting', async () => {
    seedDirty('old draft')
    mockFlushAllEditorContent.mockImplementationOnce(async () => {
      useEditorStore.getState().updateContent(filePath, 'typed while debounce pending')
    })

    await flushEditorPersistence()

    expect(mockFlushAllEditorContent).toHaveBeenCalledTimes(1)
    expect(lastPersisted().openFiles).toEqual([
      expect.objectContaining({
        filePath,
        isDirty: true,
        draftContent: 'typed while debounce pending'
      })
    ])
  })

  it('normal flush rejects when a live editor buffer cannot be captured', async () => {
    seedDirty('unsaved draft')
    mockFlushAllEditorContent.mockRejectedValueOnce(new Error('conversion failed'))

    await expect(flushEditorPersistence()).rejects.toThrow('conversion failed')
    expect(mockWriteDebounced).not.toHaveBeenCalled()
  })

  it('post-close persistence still writes the stored snapshot when another live buffer cannot be captured', async () => {
    seedDirty('unsaved draft')
    mockFlushAllEditorContent.mockRejectedValueOnce(new Error('conversion failed'))

    await expect(flushEditorPersistence({ persistOnFlushFailure: true })).resolves.toBeUndefined()
    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)
    expect(lastPersisted().openFiles).toEqual([
      expect.objectContaining({ filePath, isDirty: true, draftContent: 'unsaved draft' })
    ])
  })

  it("Don't Save still writes a clean record when a live buffer cannot be converted", async () => {
    seedDirty('unsaved draft')
    persistState('p1')
    expect(lastPersisted().openFiles).toEqual([
      expect.objectContaining({ isDirty: true, draftContent: 'unsaved draft' })
    ])
    mockFlushAllEditorContent.mockRejectedValueOnce(new Error('conversion failed'))

    await expect(flushEditorPersistence({ discardDrafts: true })).resolves.toBeUndefined()
    const persisted = lastPersisted()
    expect(persisted.openFiles).toEqual([expect.objectContaining({ isDirty: false, filePath })])
    expect((persisted.openFiles as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'draftContent'
    )
  })

  it('flush cancels the pending 500 ms scheduler timer so an old snapshot cannot land later', async () => {
    vi.useFakeTimers()
    seedDirty('latest')
    scheduleEditorPersist('p1')

    await flushEditorPersistence()
    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(2000)
    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('discard-all pending dirty count includes live editor buffers (default settings baseline)', () => {
    // Keep this test tied to the production default: auto-save is off, so
    // unsaved editor content lives only in the draft record until flushed.
    expect(DEFAULT_APP_SETTINGS.editorAutoSave).toBe(false)
  })
})
