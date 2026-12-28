import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { flushEditorPersistence } from '@/hooks/editor-persistence/flush-scheduler'
import { fileNeedsAttention } from '@/lib/editor-file-attention'
import { hasPendingEditorContent } from '@/lib/editor-pending-content'
import { useEditorStore } from '@/stores/editor-store'
import { editorTabId, useWorkspaceStore } from '@/stores/workspace-store'
import { blockSaveOnDraftConflict } from './draft-conflict-save-guard'

/** Single editor-tab close flow with the dirty-file confirm. */
export function useEditorTabClose() {
  const [dirtyCloseFilePath, setDirtyCloseFilePath] = useState<string | null>(null)

  // Dirty file close handlers. Returns true only when it opened the dirty-file
  // confirm (see `handleCloseTerminal`).
  const handleCloseEditorTab = useCallback((filePath: string): boolean => {
    const fileState = useEditorStore.getState().openFiles.get(filePath)
    if (fileState?.operationStatus === 'saving' || fileState?.operationStatus === 'reloading') {
      return false
    }
    // A live editor whose 300 ms debounce has not reached the store yet is
    // still unsaved: prompt instead of closing the tab and losing the edit.
    if (fileNeedsAttention(fileState) || hasPendingEditorContent(filePath)) {
      setDirtyCloseFilePath(filePath)
      return true
    }
    useEditorStore.getState().closeFileIfIdle(filePath)
    useWorkspaceStore.getState().removeTab(editorTabId(filePath))
    return false
  }, [])

  const handleSaveThenClose = useCallback(async () => {
    const filePath = dirtyCloseFilePath
    if (!filePath) return
    // A draft conflict cannot be saved from here: reveal it, keep the tab.
    if (blockSaveOnDraftConflict([filePath])) {
      setDirtyCloseFilePath(null)
      return
    }
    let saved = false
    try {
      saved = await useEditorStore.getState().saveFile(filePath)
    } catch (error) {
      console.error('Failed to save file before closing:', error)
      toast.error('Failed to save file. Changes were not discarded.')
      return
    }
    if (!saved) {
      toast.error('Failed to save file. Changes were not discarded.')
      if (!useEditorStore.getState().openFiles.has(filePath)) {
        setDirtyCloseFilePath(null)
      }
      return
    }
    // Edits typed while the save was awaiting must not be discarded by the
    // close below: keep the tab and the retryable prompt open instead.
    const latest = useEditorStore.getState().openFiles.get(filePath)
    if (fileNeedsAttention(latest) || hasPendingEditorContent(filePath)) {
      toast.error('Additional changes were made while saving. Save again or discard them.')
      return
    }
    useEditorStore.getState().closeFileIfIdle(filePath)
    useWorkspaceStore.getState().removeTab(editorTabId(filePath))
    // Persist the closed tab state now (superseding the 500 ms debounce)
    // so a quick app close/crash cannot resurrect the old tab/draft record.
    // The tab is already closed and saved: an unrelated live editor that
    // cannot capture must not keep this closed tab alive in the record; its
    // draft stays pending so the app-close guard still blocks and retries.
    try {
      await flushEditorPersistence({ persistOnFlushFailure: true })
    } catch (error) {
      console.error('Failed to persist editor state after closing tab:', error)
      toast.error('Editor state could not be persisted. Unsaved drafts are still open.')
    } finally {
      setDirtyCloseFilePath(null)
    }
  }, [dirtyCloseFilePath])

  const handleDiscardAndClose = useCallback(() => {
    const filePath = dirtyCloseFilePath
    if (!filePath) return
    useEditorStore.getState().closeFileIfIdle(filePath)
    useWorkspaceStore.getState().removeTab(editorTabId(filePath))
    setDirtyCloseFilePath(null)
    // Discard is final: replace any pending debounced snapshot immediately,
    // otherwise an old draft record could be restored after a quick crash.
    // The explicit discard still closes even when another live editor cannot
    // capture its pending buffer; that editor keeps its pending draft.
    void flushEditorPersistence({ persistOnFlushFailure: true }).catch((error) => {
      console.error('Failed to persist editor state after discarding tab:', error)
      toast.error('Editor state could not be persisted. Unsaved drafts are still open.')
    })
  }, [dirtyCloseFilePath])

  const handleCancelDirtyClose = useCallback(() => {
    setDirtyCloseFilePath(null)
  }, [])

  return {
    dirtyCloseFilePath,
    handleCloseEditorTab,
    handleSaveThenClose,
    handleDiscardAndClose,
    handleCancelDirtyClose
  }
}
