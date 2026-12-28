import { persistenceApi } from '@/lib/api'
import type { EditorFileState } from '@/stores/editor-store'
import { useEditorStore } from '@/stores/editor-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { findPaneById, useWorkspaceStore } from '@/stores/workspace-store'
import { serializePaneTree } from './pane-tree'
import { editorStateKey, type PersistedEditorFile, type PersistedEditorState } from './types'

export interface PersistEditorOptions {
  /**
   * App-close "Don't Save": persist open tabs as clean with no draft/conflict
   * content so the discarded buffers cannot be restored on the next launch.
   */
  discardDrafts?: boolean
}

function buildPersistedFile(
  file: EditorFileState,
  options: PersistEditorOptions
): PersistedEditorFile {
  if (file.kind !== 'text') {
    return {
      filePath: file.filePath,
      cursorPosition: { line: 1, col: 1 },
      scrollTop: 0,
      viewMode: 'code',
      isDirty: false,
      lastModified: file.lastModified
    }
  }
  const conflict = file.draftConflict
  const discard = options.discardDrafts === true
  const persisted: PersistedEditorFile = {
    filePath: file.filePath,
    cursorPosition: file.cursorPosition,
    scrollTop: file.scrollTop,
    viewMode: file.viewMode,
    isDirty: discard ? false : file.isDirty || conflict !== undefined,
    lastModified: conflict && !discard ? conflict.draftSavedAt : file.lastModified
  }
  if (discard) return persisted
  if (conflict) {
    persisted.draftContent = conflict.draftContent
  } else if (file.isDirty) {
    persisted.draftContent = file.content
  }
  return persisted
}

function buildPersistedState(
  projectId: string,
  options: PersistEditorOptions
): PersistedEditorState | null {
  const workspaceState = useWorkspaceStore.getState()
  if (workspaceState.activeProjectId !== projectId) return null

  const editorState = useEditorStore.getState()
  const explorerState = useFileExplorerStore.getState()

  const openFiles: PersistedEditorFile[] = []
  editorState.openFiles.forEach((file: EditorFileState) => {
    openFiles.push(buildPersistedFile(file, options))
  })

  const expandedDirs = Array.from(explorerState.expandedDirs)

  return {
    openFiles,
    activeFilePath: editorState.activeFilePath,
    expandedDirs,
    activeTabId: (() => {
      const pane = findPaneById(workspaceState.root, workspaceState.activePaneId)
      return pane && pane.type === 'leaf' ? pane.activeTabId : null
    })(),
    paneLayout: serializePaneTree(workspaceState.root),
    activePaneId: workspaceState.activePaneId
  }
}

/**
 * Persist the VISIBLE project's editor/explorer/pane state under
 * `workspace/<projectId>`. Refuses for any project whose tree is not the
 * committed one: the editor, explorer and flat pane fields always describe
 * the committed project, so writing them under another id would corrupt that
 * project's persisted state (a pending switch's target, a stale timer).
 */
export function persistState(projectId: string, options: PersistEditorOptions = {}): void {
  const data = buildPersistedState(projectId, options)
  if (!data) return
  persistenceApi.writeDebounced(editorStateKey(projectId), data)
}

/**
 * Persist the latest state now and wait for the host acknowledgement.
 *
 * Uses `writeDebounced` first so an already-queued debounced value for this
 * key is replaced with this newest snapshot (never flushed stale afterwards),
 * then immediately flushes the queue.
 */
export async function persistStateNow(
  projectId: string,
  options: PersistEditorOptions = {}
): Promise<void> {
  const data = buildPersistedState(projectId, options)
  if (!data) return
  const pending = persistenceApi.writeDebounced(editorStateKey(projectId), data)
  await persistenceApi.flushPendingWrites()
  await pending
}
