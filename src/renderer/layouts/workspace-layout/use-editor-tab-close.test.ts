import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  block: vi.fn(),
  saveFile: vi.fn(),
  closeFileIfIdle: vi.fn(),
  removeTab: vi.fn(),
  toastError: vi.fn(),
  flushEditorPersistence: vi.fn(async () => {}),
  openFiles: new Map<string, { isDirty: boolean; draftConflict?: unknown }>()
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('./draft-conflict-save-guard', () => ({ blockSaveOnDraftConflict: mocks.block }))
vi.mock('@/hooks/editor-persistence/flush-scheduler', () => ({
  flushEditorPersistence: mocks.flushEditorPersistence
}))
vi.mock('@/stores/editor-store', () => ({
  useEditorStore: {
    getState: () => ({
      openFiles: mocks.openFiles,
      saveFile: mocks.saveFile,
      closeFileIfIdle: mocks.closeFileIfIdle
    })
  }
}))
vi.mock('@/stores/workspace-store', () => ({
  editorTabId: (filePath: string) => `edit-${filePath}`,
  useWorkspaceStore: { getState: () => ({ removeTab: mocks.removeTab }) }
}))

import { registerPendingEditorContent } from '@/lib/editor-pending-content'
import { useEditorTabClose } from './use-editor-tab-close'

const FILE = '/a.ts'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.openFiles = new Map()
  mocks.saveFile.mockReset()
  mocks.saveFile.mockImplementation(async (filePath: string) => {
    const file = mocks.openFiles.get(filePath)
    if (file) mocks.openFiles.set(filePath, { ...file, isDirty: false })
    return true
  })
  mocks.closeFileIfIdle.mockReset()
  mocks.closeFileIfIdle.mockReturnValue(true)
  mocks.block.mockReturnValue(false)
  mocks.flushEditorPersistence.mockReset()
  mocks.flushEditorPersistence.mockResolvedValue(undefined)
})

describe('useEditorTabClose draft-conflicted files', () => {
  it('opens the unsaved-changes prompt for a conflicted (clean-buffer) file', () => {
    mocks.openFiles.set(FILE, { isDirty: false, draftConflict: { draftContent: 'd' } })
    const { result } = renderHook(() => useEditorTabClose())

    let opened = false
    act(() => {
      opened = result.current.handleCloseEditorTab(FILE)
    })

    expect(opened).toBe(true)
    expect(result.current.dirtyCloseFilePath).toBe(FILE)
    expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
  })

  it('Save on a conflicted file reveals it, saves and closes nothing, and dismisses the prompt', async () => {
    mocks.openFiles.set(FILE, { isDirty: false, draftConflict: { draftContent: 'd' } })
    mocks.block.mockReturnValue(true)
    const { result } = renderHook(() => useEditorTabClose())
    act(() => {
      result.current.handleCloseEditorTab(FILE)
    })

    await act(async () => {
      await result.current.handleSaveThenClose()
    })

    expect(mocks.block).toHaveBeenCalledWith([FILE])
    expect(mocks.saveFile).not.toHaveBeenCalled()
    expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
    expect(mocks.removeTab).not.toHaveBeenCalled()
    expect(result.current.dirtyCloseFilePath).toBeNull()
  })

  it('Discard still closes a conflicted file', () => {
    mocks.openFiles.set(FILE, { isDirty: false, draftConflict: { draftContent: 'd' } })
    const { result } = renderHook(() => useEditorTabClose())
    act(() => {
      result.current.handleCloseEditorTab(FILE)
    })

    act(() => {
      result.current.handleDiscardAndClose()
    })

    expect(mocks.closeFileIfIdle).toHaveBeenCalledWith(FILE)
    expect(mocks.removeTab).toHaveBeenCalledWith(`edit-${FILE}`)
    expect(mocks.flushEditorPersistence).toHaveBeenCalledTimes(1)
    expect(result.current.dirtyCloseFilePath).toBeNull()
  })

  it('Save on an ordinary dirty file still saves then closes', async () => {
    mocks.openFiles.set(FILE, { isDirty: true })
    const { result } = renderHook(() => useEditorTabClose())
    act(() => {
      result.current.handleCloseEditorTab(FILE)
    })

    await act(async () => {
      await result.current.handleSaveThenClose()
    })

    expect(mocks.saveFile).toHaveBeenCalledWith(FILE)
    expect(mocks.closeFileIfIdle).toHaveBeenCalledWith(FILE)
    expect(mocks.removeTab).toHaveBeenCalledWith(`edit-${FILE}`)
    expect(mocks.flushEditorPersistence).toHaveBeenCalledTimes(1)
  })

  it('opens the unsaved-changes prompt for a clean store file whose live editor buffer is pending', () => {
    mocks.openFiles.set(FILE, { isDirty: false })
    const unregister = registerPendingEditorContent(FILE, () => true)
    try {
      const { result } = renderHook(() => useEditorTabClose())
      let opened = false
      act(() => {
        opened = result.current.handleCloseEditorTab(FILE)
      })

      expect(opened).toBe(true)
      expect(result.current.dirtyCloseFilePath).toBe(FILE)
      expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
      expect(mocks.removeTab).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })

  it('keeps the tab, draft and prompt retryable when save fails', async () => {
    mocks.openFiles.set(FILE, { isDirty: true })
    mocks.saveFile.mockResolvedValueOnce(false)
    const { result } = renderHook(() => useEditorTabClose())
    act(() => {
      result.current.handleCloseEditorTab(FILE)
    })

    await act(async () => {
      await result.current.handleSaveThenClose()
    })

    expect(mocks.toastError).toHaveBeenCalledWith(
      'Failed to save file. Changes were not discarded.'
    )
    expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
    expect(mocks.removeTab).not.toHaveBeenCalled()
    expect(mocks.flushEditorPersistence).not.toHaveBeenCalled()
    expect(mocks.openFiles.get(FILE)?.isDirty).toBe(true)
    expect(result.current.dirtyCloseFilePath).toBe(FILE)

    // Retry succeeds once the save/flush path works again.
    await act(async () => {
      await result.current.handleSaveThenClose()
    })
    expect(mocks.closeFileIfIdle).toHaveBeenCalledWith(FILE)
    expect(mocks.removeTab).toHaveBeenCalledWith(`edit-${FILE}`)
    expect(result.current.dirtyCloseFilePath).toBeNull()
  })

  it('keeps the tab and prompt open when save rejects', async () => {
    mocks.openFiles.set(FILE, { isDirty: true })
    mocks.saveFile.mockRejectedValueOnce(new Error('disk full'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useEditorTabClose())
      act(() => {
        result.current.handleCloseEditorTab(FILE)
      })

      await act(async () => {
        await result.current.handleSaveThenClose()
      })

      expect(mocks.toastError).toHaveBeenCalledWith(
        'Failed to save file. Changes were not discarded.'
      )
      expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
      expect(mocks.removeTab).not.toHaveBeenCalled()
      expect(result.current.dirtyCloseFilePath).toBe(FILE)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('does not discard edits typed while the close-save is awaiting', async () => {
    mocks.openFiles.set(FILE, { isDirty: true })
    let resolveSave: (saved: boolean) => void = () => {}
    mocks.saveFile.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve
        })
    )
    const { result } = renderHook(() => useEditorTabClose())
    act(() => {
      result.current.handleCloseEditorTab(FILE)
    })

    let closing: Promise<void> = Promise.resolve()
    act(() => {
      closing = result.current.handleSaveThenClose()
    })
    const unregister = registerPendingEditorContent(FILE, () => true)
    try {
      await act(async () => {
        resolveSave(true)
        await closing
      })

      expect(mocks.toastError).toHaveBeenCalledWith(
        'Additional changes were made while saving. Save again or discard them.'
      )
      expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
      expect(mocks.removeTab).not.toHaveBeenCalled()
      expect(result.current.dirtyCloseFilePath).toBe(FILE)
    } finally {
      unregister()
    }
  })

  it('clears the prompt and toasts when post-close persistence fails', async () => {
    mocks.openFiles.set(FILE, { isDirty: true })
    mocks.flushEditorPersistence.mockRejectedValueOnce(new Error('conversion failed'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useEditorTabClose())
      act(() => {
        result.current.handleCloseEditorTab(FILE)
      })

      await act(async () => {
        await result.current.handleSaveThenClose()
      })

      expect(mocks.closeFileIfIdle).toHaveBeenCalledWith(FILE)
      expect(mocks.removeTab).toHaveBeenCalledWith(`edit-${FILE}`)
      expect(mocks.flushEditorPersistence).toHaveBeenCalledWith({
        persistOnFlushFailure: true
      })
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Editor state could not be persisted. Unsaved drafts are still open.'
      )
      expect(result.current.dirtyCloseFilePath).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('explicit discard still closes and persists when persistence rejects', async () => {
    mocks.openFiles.set(FILE, { isDirty: true })
    mocks.flushEditorPersistence.mockRejectedValueOnce(new Error('conversion failed'))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { result } = renderHook(() => useEditorTabClose())
      act(() => {
        result.current.handleCloseEditorTab(FILE)
      })

      await act(async () => {
        result.current.handleDiscardAndClose()
        await Promise.resolve()
      })

      expect(mocks.closeFileIfIdle).toHaveBeenCalledWith(FILE)
      expect(mocks.removeTab).toHaveBeenCalledWith(`edit-${FILE}`)
      expect(mocks.flushEditorPersistence).toHaveBeenCalledWith({
        persistOnFlushFailure: true
      })
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Editor state could not be persisted. Unsaved drafts are still open.'
      )
      expect(result.current.dirtyCloseFilePath).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })
})
