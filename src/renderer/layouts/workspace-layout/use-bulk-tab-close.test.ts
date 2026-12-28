import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerPendingEditorContent } from '@/lib/editor-pending-content'
import type { WorkspaceTab } from '@/stores/workspace-store'
import { useBulkTabClose } from './use-bulk-tab-close'

const mocks = vi.hoisted(() => ({
  block: vi.fn(),
  flushEditorPersistence: vi.fn(async () => {}),
  logFrontendError: vi.fn(async () => {}),
  toastError: vi.fn(),
  saveFile: vi.fn(),
  closeFileIfIdle: vi.fn(),
  removeTab: vi.fn(),
  openFiles: new Map<
    string,
    { isDirty: boolean; operationStatus?: string; draftConflict?: unknown }
  >()
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))
vi.mock('./draft-conflict-save-guard', () => ({ blockSaveOnDraftConflict: mocks.block }))
vi.mock('@/hooks/editor-persistence/flush-scheduler', () => ({
  flushEditorPersistence: mocks.flushEditorPersistence
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: mocks.logFrontendError }))
vi.mock('@/lib/workspace-tab-close', () => ({
  closeWorkspaceTab: (
    tab: WorkspaceTab,
    guarded: { editor: (editorTab: WorkspaceTab) => boolean }
  ) => {
    if (tab.type === 'editor') return guarded.editor(tab)
    mocks.removeTab(tab.id)
    return false
  }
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
vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: { getState: () => ({ terminals: [] }) }
}))
vi.mock('@/stores/workspace-store', () => ({
  editorTabId: (filePath: string) => `edit-${filePath}`,
  useWorkspaceStore: { getState: () => ({ removeTab: mocks.removeTab }) }
}))
vi.mock('@/stores/app-settings-store', () => ({
  useConfirmTerminalClose: () => false
}))

const options = {
  activeProjectId: 'project-1',
  closingTerminalIds: [] as string[],
  closeTerminalTabByTabId: vi.fn(async () => true)
}

const editorTab = (filePath: string): WorkspaceTab => ({
  type: 'editor',
  id: `edit-${filePath}`,
  filePath
})
const gitTab = (id: string): WorkspaceTab => ({ type: 'git', id, cwd: '/test/project' })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.openFiles.clear()
  mocks.block.mockReturnValue(false)
  mocks.saveFile.mockReset()
  mocks.saveFile.mockImplementation(async (filePath: string) => {
    const file = mocks.openFiles.get(filePath)
    if (file) {
      mocks.openFiles.set(filePath, { ...file, isDirty: false, draftConflict: undefined })
    }
    return true
  })
  mocks.closeFileIfIdle.mockReset()
  mocks.closeFileIfIdle.mockReturnValue(true)
  mocks.flushEditorPersistence.mockReset()
  mocks.flushEditorPersistence.mockResolvedValue(undefined)
})

describe('useBulkTabClose save/discard safety', () => {
  it('aborts Save & Close without closing when pending edits land while a save is awaiting', async () => {
    mocks.openFiles.set('/a.ts', { isDirty: true, operationStatus: 'idle' })
    let resolveSave: (saved: boolean) => void = () => {}
    mocks.saveFile.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve
        })
    )
    const tabs = [editorTab('/a.ts'), gitTab('git-1')]
    const { result } = renderHook(() => useBulkTabClose(options))
    act(() => {
      result.current.handleCloseTabs(tabs)
    })
    expect(result.current.bulkClose).not.toBeNull()

    let confirming: Promise<void> = Promise.resolve()
    act(() => {
      confirming = result.current.handleBulkCloseConfirm()
    })
    await waitFor(() => expect(mocks.saveFile).toHaveBeenCalledWith('/a.ts'))
    const unregister = registerPendingEditorContent('/a.ts', () => true)
    try {
      mocks.openFiles.set('/a.ts', { isDirty: false, operationStatus: 'idle' })
      await act(async () => {
        resolveSave(true)
        await confirming
      })

      expect(mocks.toastError).toHaveBeenCalledWith(
        'Additional changes were made while saving. No tabs were closed.'
      )
      expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
      expect(mocks.removeTab).not.toHaveBeenCalled()
      expect(mocks.flushEditorPersistence).not.toHaveBeenCalled()
      expect(result.current.bulkClose).toBeNull()
      expect(result.current.bulkCloseLoading).toBe(false)
    } finally {
      unregister()
    }
  })

  it('aborts Save & Close with a visible toast when a targeted save rejects', async () => {
    mocks.openFiles.set('/a.ts', { isDirty: true, operationStatus: 'idle' })
    mocks.saveFile.mockRejectedValueOnce(new Error('disk full'))
    const tabs = [editorTab('/a.ts'), gitTab('git-1')]
    const { result } = renderHook(() => useBulkTabClose(options))
    act(() => {
      result.current.handleCloseTabs(tabs)
    })

    await act(async () => {
      await result.current.handleBulkCloseConfirm()
    })

    expect(mocks.toastError).toHaveBeenCalledWith('Bulk close aborted')
    expect(mocks.closeFileIfIdle).not.toHaveBeenCalled()
    expect(mocks.removeTab).not.toHaveBeenCalled()
    expect(result.current.bulkClose).toBeNull()
    expect(result.current.bulkCloseLoading).toBe(false)
  })

  it('keeps the closed tabs persisted but toasts when post-close persistence rejects', async () => {
    mocks.openFiles.set('/a.ts', { isDirty: true, operationStatus: 'idle' })
    mocks.flushEditorPersistence.mockRejectedValueOnce(new Error('write failed'))
    const tabs = [editorTab('/a.ts'), gitTab('git-1')]
    const { result } = renderHook(() => useBulkTabClose(options))
    act(() => {
      result.current.handleCloseTabs(tabs)
    })

    await act(async () => {
      await result.current.handleBulkCloseConfirm()
    })

    expect(mocks.saveFile).toHaveBeenCalledWith('/a.ts')
    expect(mocks.closeFileIfIdle).toHaveBeenCalledWith('/a.ts')
    expect(mocks.removeTab).toHaveBeenCalledWith('edit-/a.ts')
    expect(mocks.removeTab).toHaveBeenCalledWith('git-1')
    expect(mocks.flushEditorPersistence).toHaveBeenCalledWith({ persistOnFlushFailure: true })
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Editor state could not be persisted. Unsaved drafts are still open.'
    )
    expect(result.current.bulkClose).toBeNull()
    expect(result.current.bulkCloseLoading).toBe(false)
  })

  it("explicit Don't Save still closes all targets when persistence rejects", async () => {
    mocks.openFiles.set('/a.ts', { isDirty: true, operationStatus: 'idle' })
    mocks.flushEditorPersistence.mockRejectedValueOnce(new Error('write failed'))
    const tabs = [editorTab('/a.ts'), gitTab('git-1')]
    const { result } = renderHook(() => useBulkTabClose(options))
    act(() => {
      result.current.handleCloseTabs(tabs)
    })

    await act(async () => {
      result.current.handleBulkCloseDiscard()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Editor state could not be persisted. Unsaved drafts are still open.'
      )
    })
    expect(mocks.saveFile).not.toHaveBeenCalled()
    expect(mocks.closeFileIfIdle).toHaveBeenCalledWith('/a.ts')
    expect(mocks.removeTab).toHaveBeenCalledWith('edit-/a.ts')
    expect(mocks.removeTab).toHaveBeenCalledWith('git-1')
    expect(mocks.flushEditorPersistence).toHaveBeenCalledWith({ persistOnFlushFailure: true })
    expect(result.current.bulkClose).toBeNull()
  })
})
