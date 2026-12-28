import { cancelAllAutoSaves } from '@/lib/editor-auto-save'
import { flushAllEditorContent } from '@/lib/editor-content-flush'
import { useProjectSwitchStatus } from '@/lib/project-switch/status-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { type PersistEditorOptions, persistState, persistStateNow } from './persist'

/**
 * The single 500 ms coalescing timer for editor/workspace persistence.
 *
 * Kept module-level (not inside a React effect) so close/discard/save paths can
 * supersede or flush it: an app close or tab discard must persist the CURRENT
 * editor state immediately instead of letting a stale debounced snapshot
 * resurrect a discarded draft or surface a fake conflict on the next launch.
 */
interface PendingPersist {
  projectId: string
  timer: ReturnType<typeof setTimeout>
}

let pendingPersist: PendingPersist | null = null

function canPersist(projectId: string): boolean {
  return (
    useWorkspaceStore.getState().activeProjectId === projectId &&
    useProjectSwitchStatus.getState().pending?.projectId !== projectId
  )
}

export function scheduleEditorPersist(projectId: string): void {
  if (!canPersist(projectId)) return
  if (pendingPersist) clearTimeout(pendingPersist.timer)
  const timer = setTimeout(() => {
    if (pendingPersist?.timer !== timer) return
    pendingPersist = null
    if (canPersist(projectId)) persistState(projectId)
  }, 500)
  pendingPersist = { projectId, timer }
}

/** Drop the pending debounce (hook unmount / project effect cleanup). */
export function cancelEditorPersist(projectId?: string): void {
  if (!pendingPersist) return
  if (projectId && pendingPersist.projectId !== projectId) return
  clearTimeout(pendingPersist.timer)
  pendingPersist = null
}

export interface FlushEditorPersistenceOptions extends PersistEditorOptions {
  /**
   * Post-close persistence after the target tab has already been removed:
   * the removal (or discard) must still be persisted even when an unrelated
   * live editor cannot capture its pending buffer. That editor keeps its
   * pending flag so the app-close/switch guards still block and retry.
   */
  persistOnFlushFailure?: boolean
}

/**
 * Persist the latest editor/workspace state now (cancelling the 500 ms timer)
 * and wait for the host store to acknowledge the write. `discardDrafts: true`
 * is the app-close "Don't Save" decision: the persisted record keeps the open
 * tabs but drops every `draftContent`/dirty/conflict flag, so the next launch
 * opens clean disk content instead of resurrecting discarded edits.
 */
export async function flushEditorPersistence(
  options?: FlushEditorPersistenceOptions
): Promise<void> {
  const workspaceId = pendingPersist?.projectId ?? useWorkspaceStore.getState().activeProjectId
  cancelEditorPersist()
  // Bot/group workspaces are virtual targets (they show a project's editor
  // state under a `bot:`/`group:` workspace id); never persist an editor
  // record under a virtual workspace id.
  if (!workspaceId || parseWorkspaceTarget(workspaceId).kind !== 'project') return
  // Fold every mounted editor's pending 300 ms debounce into the store before
  // the snapshot: normal close/reload keeps the latest text, and discard
  // ("Don't Save") cancels those timers so a late debounce cannot resurrect a
  // discarded draft after the clean record is written.
  const flushing = flushAllEditorContent()
  if (flushing) {
    try {
      await flushing
    } catch (error) {
      // Don't Save is explicit and final: even when a live buffer cannot be
      // converted, discard still writes the clean record so an older draft
      // cannot resurrect. A closed/discarded tab whose removal already landed
      // in the store likewise persists (persistOnFlushFailure) so a stale
      // draft record cannot bring it back; the uncaptured live draft stays
      // pending for the app-close/switch guards. Normal switch/close keeps the
      // rejection so the caller preserves the project and offers a retry.
      if (!options?.discardDrafts && !options?.persistOnFlushFailure) throw error
    }
  }
  // Flushing into the store may have re-armed the 500 ms coalescing timer;
  // cancel it again so only this snapshot lands.
  cancelEditorPersist()
  if (options?.discardDrafts) cancelAllAutoSaves()
  // persistStateNow re-checks that `workspaceId` is still the visible project
  // synchronously before writing, so a switch during the flush cannot make the
  // target project's state be serialized under the leaving project's key.
  await persistStateNow(workspaceId, options)
}
