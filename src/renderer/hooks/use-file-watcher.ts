import type { FileChangeEvent } from '@shared/types/filesystem.types'
import type { IpcResult } from '@shared/types/ipc.types'
import { useEffect } from 'react'
import { toast } from 'sonner'
import { filesystemApi } from '@/lib/api'
import { editorDirectoryWatchOwner, withDirectoryWatchOwner } from '@/lib/desktop-watch-owner'
import { fileNeedsAttention } from '@/lib/editor-file-attention'
import { hasPendingEditorContent } from '@/lib/editor-pending-content'
import { consumeEditorSelfSave } from '@/lib/editor-self-save'
import { scheduleGitStatusRefreshForPath } from '@/lib/schedule-git-status-refresh'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useEditorStore } from '@/stores/editor-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { editorTabId, useWorkspaceStore } from '@/stores/workspace-store'

function getDirname(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash < 0) return normalized
  if (lastSlash === 0) return '/'
  return normalized.slice(0, lastSlash)
}

const EDITOR_WATCH_RETRY_DELAYS_MS = [200, 500, 1000] as const
const EDITOR_WATCH_MAX_ATTEMPTS = EDITOR_WATCH_RETRY_DELAYS_MS.length + 1

type EditorWatchStatus = 'pending' | 'watching' | 'retrying' | 'exhausted'

interface EditorWatchRecord {
  parentDir: string
  status: EditorWatchStatus
  failures: number
  token: number
}

function editorWatchFailureToastId(parentDir: string): string {
  return `editor-watch-unavailable-${parentDir}`
}

function dismissEditorWatchToast(parentDir: string): void {
  const dismiss = (toast as unknown as { dismiss?: (id?: string) => void }).dismiss
  dismiss?.(editorWatchFailureToastId(parentDir))
}

export function useFileWatcher(): void {
  useEffect(() => {
    const pendingRefreshDirs = new Set<string>()
    const ownedEditorWatches = new Map<string, EditorWatchRecord>()
    const editorRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const editorWatchFailureNotified = new Set<string>()
    let editorWatchAttemptSeq = 0
    let flushTimer: ReturnType<typeof setTimeout> | null = null

    function clearEditorRetryTimerIfIdle(parentDir: string): void {
      const hasRetrying = Array.from(ownedEditorWatches.values()).some(
        (record) => record.parentDir === parentDir && record.status === 'retrying'
      )
      if (hasRetrying) return
      const timer = editorRetryTimers.get(parentDir)
      if (timer !== undefined) {
        clearTimeout(timer)
        editorRetryTimers.delete(parentDir)
      }
    }

    function clearEditorParentStateIfIdle(parentDir: string): void {
      clearEditorRetryTimerIfIdle(parentDir)
      const hasRecord = Array.from(ownedEditorWatches.values()).some(
        (record) => record.parentDir === parentDir
      )
      if (!hasRecord && editorWatchFailureNotified.delete(parentDir)) {
        dismissEditorWatchToast(parentDir)
      }
    }

    function notifyEditorWatchExhausted(parentDir: string): void {
      if (editorWatchFailureNotified.has(parentDir)) return
      editorWatchFailureNotified.add(parentDir)
      toast.error('File change detection unavailable', {
        id: editorWatchFailureToastId(parentDir),
        description:
          'Changes in this folder will not refresh open files automatically. Close and reopen the file to try again.'
      })
    }

    function finishEditorWatchAttempt(
      owner: string,
      record: EditorWatchRecord,
      token: number,
      succeeded: boolean
    ): void {
      // A close/reopen or unmount replaced/deleted the record; a late result
      // from the old attempt must never touch the new owner or schedule work.
      if (ownedEditorWatches.get(owner) !== record || record.token !== token) return
      if (succeeded) {
        record.status = 'watching'
        record.failures = 0
        if (editorWatchFailureNotified.delete(record.parentDir)) {
          dismissEditorWatchToast(record.parentDir)
        }
        for (const [otherOwner, other] of ownedEditorWatches) {
          if (
            otherOwner !== owner &&
            other.parentDir === record.parentDir &&
            (other.status === 'retrying' || other.status === 'exhausted')
          ) {
            other.failures = 0
            requestEditorWatchAttempt(otherOwner, other)
          }
        }
        clearEditorRetryTimerIfIdle(record.parentDir)
        return
      }
      record.failures += 1
      if (record.failures >= EDITOR_WATCH_MAX_ATTEMPTS) {
        record.status = 'exhausted'
        notifyEditorWatchExhausted(record.parentDir)
        clearEditorParentStateIfIdle(record.parentDir)
        return
      }
      record.status = 'retrying'
      const delay = EDITOR_WATCH_RETRY_DELAYS_MS[record.failures - 1]
      scheduleEditorWatchRetry(record.parentDir, delay)
    }

    function scheduleEditorWatchRetry(parentDir: string, delay: number): void {
      if (editorRetryTimers.has(parentDir)) return
      const timer = setTimeout(() => {
        editorRetryTimers.delete(parentDir)
        const retrying = Array.from(ownedEditorWatches.entries()).filter(
          ([, record]) => record.parentDir === parentDir && record.status === 'retrying'
        )
        for (const [owner, record] of retrying) {
          requestEditorWatchAttempt(owner, record)
        }
      }, delay)
      editorRetryTimers.set(parentDir, timer)
    }

    function requestEditorWatchAttempt(owner: string, record: EditorWatchRecord): void {
      if (ownedEditorWatches.get(owner) !== record) return
      if (record.status === 'watching') return
      const token = ++editorWatchAttemptSeq
      record.token = token
      record.status = 'pending'
      void (async () => {
        let succeeded = false
        try {
          const result: IpcResult<void> = await withDirectoryWatchOwner(owner, () =>
            filesystemApi.watchDirectory(record.parentDir)
          )
          succeeded = result?.success === true
        } catch {
          succeeded = false
        }
        finishEditorWatchAttempt(owner, record, token, succeeded)
      })()
    }

    function reconcileEditorWatches(openFiles: ReadonlyMap<string, unknown>): void {
      if (!isTauriContext()) return
      const desiredOwners = new Map<string, string>()
      for (const filePath of openFiles.keys()) {
        const normalizedFile = filePath.replace(/\\/g, '/')
        const parentDir = getDirname(normalizedFile)
        if (!parentDir || parentDir === normalizedFile) continue
        desiredOwners.set(editorDirectoryWatchOwner(normalizedFile), parentDir)
      }
      // Acquire new owners before releasing old ones so a rename inside the
      // same parent directory keeps the shared listener live without a gap.
      for (const [owner, parentDir] of desiredOwners) {
        const existing = ownedEditorWatches.get(owner)
        if (existing) {
          if (existing.parentDir === parentDir) continue
          ownedEditorWatches.delete(owner)
          clearEditorParentStateIfIdle(existing.parentDir)
          void withDirectoryWatchOwner(owner, () =>
            filesystemApi.unwatchDirectory(existing.parentDir)
          )
        }
        const record: EditorWatchRecord = {
          parentDir,
          status: 'pending',
          failures: 0,
          token: 0
        }
        ownedEditorWatches.set(owner, record)
        requestEditorWatchAttempt(owner, record)
      }
      for (const [owner, record] of Array.from(ownedEditorWatches.entries())) {
        if (desiredOwners.has(owner)) continue
        ownedEditorWatches.delete(owner)
        clearEditorParentStateIfIdle(record.parentDir)
        void withDirectoryWatchOwner(owner, () => filesystemApi.unwatchDirectory(record.parentDir))
      }
    }

    function scheduleRefresh(dir: string): void {
      const explorerState = useFileExplorerStore.getState()
      if (!explorerState.expandedDirs.has(dir)) return

      pendingRefreshDirs.add(dir)

      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = setTimeout(() => {
        const explorerState = useFileExplorerStore.getState()
        for (const dirPath of pendingRefreshDirs) {
          if (explorerState.expandedDirs.has(dirPath)) {
            explorerState.refreshDirectory(dirPath)
          }
        }
        pendingRefreshDirs.clear()
        flushTimer = null
      }, 300)
    }

    const handleFileWritten = (event: FileChangeEvent): void => {
      const { path } = event

      scheduleGitStatusRefreshForPath(path)

      // Debounced refresh for file explorer
      const parentDir = getDirname(path)
      scheduleRefresh(parentDir)

      // Handle open editor files (immediate — not debounced)
      const editorState = useEditorStore.getState()
      const fileState = editorState.openFiles.get(path)
      if (fileState) {
        if (consumeEditorSelfSave(path)) {
          return
        }

        if (fileState.kind === 'text' && Date.now() - fileState.lastModified < 2000) {
          return
        }

        const protectedDraft =
          (fileState.kind === 'text' && fileNeedsAttention(fileState)) ||
          hasPendingEditorContent(path)
        if (!protectedDraft) {
          void editorState.reloadFile(path)
        } else {
          toast('File changed externally', {
            description: path.split(/[\\/]/).pop() || path,
            action: {
              label: 'Reload',
              onClick: () => {
                // The buffer is dirty: reload only replaces it when forced.
                void useEditorStore.getState().reloadFile(path, { force: true })
              }
            },
            cancel: {
              label: 'Overwrite',
              onClick: () => {
                void useEditorStore.getState().overwriteFile(path)
              }
            }
          })
        }
      }
    }

    const handleFileDeleted = (event: FileChangeEvent): void => {
      scheduleGitStatusRefreshForPath(event.path)
      const parentDir = getDirname(event.path)
      scheduleRefresh(parentDir)

      // Defense in depth (GH-539): only a genuine unlink may close an open
      // tab. The facade now dispatches unlink-only events here, but guard at
      // this level too so a save-generated 'change' event can never race the
      // saving→saved transition and drop the user back to the terminal.
      if (event.type !== 'unlink') return

      if (useEditorStore.getState().openFiles.has(event.path)) {
        void closeTabIfFileIsGone(event.path)
      }
    }

    // git checkout and stash remove a file and recreate it at once.
    async function closeTabIfFileIsGone(path: string): Promise<void> {
      const info = await filesystemApi.getFileInfo(path)
      if (info.success) return
      const openFile = useEditorStore.getState().openFiles.get(path)
      if (
        (openFile?.kind === 'text' && fileNeedsAttention(openFile)) ||
        hasPendingEditorContent(path)
      ) {
        toast('File deleted on disk', {
          id: `file-deleted-${path}`,
          description: `${path.split(/[\\/]/).pop() || path} (unsaved edits kept)`
        })
        return
      }
      if (useEditorStore.getState().closeFileIfIdle(path)) {
        useWorkspaceStore.getState().removeTab(editorTabId(path))
      }
    }

    const unsubChanged = filesystemApi.onFileChanged(handleFileWritten)
    const unsubCreated = filesystemApi.onFileCreated(handleFileWritten)
    const unsubDeleted = filesystemApi.onFileDeleted(handleFileDeleted)

    const subscribeEditor = (
      useEditorStore as unknown as {
        subscribe?: (
          listener: (state: { openFiles: ReadonlyMap<string, unknown> }) => void
        ) => () => void
      }
    ).subscribe
    reconcileEditorWatches(useEditorStore.getState().openFiles)
    const unsubscribeEditor = subscribeEditor?.((state) => reconcileEditorWatches(state.openFiles))

    return () => {
      if (flushTimer) clearTimeout(flushTimer)
      pendingRefreshDirs.clear()
      unsubscribeEditor?.()
      unsubChanged()
      unsubCreated()
      unsubDeleted()
      const watched = Array.from(ownedEditorWatches.entries())
      ownedEditorWatches.clear()
      for (const timer of editorRetryTimers.values()) clearTimeout(timer)
      editorRetryTimers.clear()
      for (const parentDir of editorWatchFailureNotified) {
        dismissEditorWatchToast(parentDir)
      }
      editorWatchFailureNotified.clear()
      for (const [owner, record] of watched) {
        void withDirectoryWatchOwner(owner, () => filesystemApi.unwatchDirectory(record.parentDir))
      }
    }
  }, [])
}
