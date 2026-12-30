/**
 * Shared contracts of the project-switch coordinator (AD-13).
 */

import type { PersistedPaneNodeInput } from '@/hooks/editor-persistence/types'
import type { EditorFileState } from '@/stores/editor-store'
import { createProjectWorkspace, type ProjectWorkspace } from '@/stores/workspace-store'

/**
 * Everything a switch needs to show a project, built OFF-store and applied in
 * one synchronous commit. `tree: null` means "the project already has a
 * parked tree — keep it" (editor state is still staged: the editor store is
 * one global store swapped on every switch).
 */
export interface StagedProject {
  tree: ProjectWorkspace | null
  editorFiles: Map<string, EditorFileState>
  activeFilePath: string | null
  /** Expanded explorer dirs to apply; null leaves the explorer untouched. */
  expandedDirs: string[] | null
  /** Persisted legacy layout, consumed by the chat reattach on commit. */
  persistedLayout: PersistedPaneNodeInput | undefined
  /**
   * The editor store still belongs to this project (it was left only for a
   * virtual workspace, which never swaps the editor store): keep the live
   * editor buffers instead of reloading/clearing them on the way back.
   */
  keepEditors?: boolean
}

/** A degraded-but-valid staging: a fresh single-leaf workspace and no files. */
export function emptyStagedProject(): StagedProject {
  return {
    tree: createProjectWorkspace(),
    editorFiles: new Map(),
    activeFilePath: null,
    expandedDirs: null,
    persistedLayout: undefined
  }
}

export type SwitchStatus =
  | { kind: 'idle' }
  | { kind: 'pending'; projectId: string }
  | { kind: 'failed'; projectId: string; message: string }

/**
 * `committed`: the project's tree is now the visible one. `noop`: the target
 * was already committed. `superseded`: a newer request (or the user moving
 * away) won. `cancelled`: the coordinator was disposed. `failed`: the switch
 * threw and was rolled back.
 */
export type SwitchOutcome = 'committed' | 'noop' | 'superseded' | 'cancelled' | 'failed'

export interface SwitchRequest {
  /**
   * `pick`: the user/project-store chose the project (driven by an effect, so
   * it may repeat). `open`: an explicit open of something inside the project;
   * `afterCommit` runs once the project's tree is visible, and the request is
   * dropped if the focused pane changes meanwhile.
   */
  kind: 'pick' | 'open'
  /** Workspace target id: project id, `bot:<slug>` or `group:<id>`. */
  projectId: string
  afterCommit?: () => void
  /**
   * Optional live check for an explicit open whose target can disappear while
   * the switch hydrates (e.g. a notification's chat session or terminal).
   * A false result abandons the switch and restores the previous selection.
   */
  isValid?: () => boolean
}

export interface SwitchToken {
  id: number
  /** Workspace target id (project id or virtual `bot:<slug>` / `group:<id>`). */
  projectId: string
  /** Only `open` requests pin the focused pane. */
  focusedPaneId?: string
  /** True for a virtual workspace target (bot/group). */
  virtual?: boolean
}

export interface SwitchDeps {
  /** Project whose tree is visible (workspace store `activeProjectId`); '' before the first commit. */
  getCommittedProjectId: () => string
  /** The project the user last chose (project-store intent). */
  getActiveProjectId: () => string
  /** True when the target ids a virtual Bot/group workspace rather than a project. */
  isVirtualTarget?: (targetId: string) => boolean
  /** Retain/persist a project being left for a virtual workspace (synchronous best effort). */
  leaveForVirtual?: (fromProjectId: string) => void
  /** Commit a virtual workspace tree synchronously (workspace.activateProject). */
  commitVirtual?: (targetId: string) => void
  /** False while a virtual Bot/group workspace owns the visible tree. */
  isCommittedWorkspaceProject?: () => boolean
  getFocusedPaneId: () => string
  /** True when the project has a visible or parked tree. */
  hasTree: (projectId: string) => boolean
  /** Flush editor work, persist the leaving project's state, retain its visible chats. */
  leave: (fromProjectId: string) => Promise<void>
  /**
   * Flush the still-visible leaving project's live editor buffers into its
   * store before the synchronous commit persists and swaps it (covers edits
   * typed during the target's hydration window). Optional for fakes/tests.
   */
  flushLeavingEditors?: (fromProjectId: string) => Promise<void>
  /** Build a project that has no tree yet, off-store. */
  hydrate: (projectId: string, isCurrent: () => boolean) => Promise<StagedProject>
  /** Stage only the editor state of a project that already has a tree (`tree: null`). */
  hydrateEditor: (projectId: string, isCurrent: () => boolean) => Promise<StagedProject>
  /** Apply the staged project synchronously and atomically. */
  commit: (projectId: string, staged: StagedProject) => void
  /** First non-archived project ('' when none). */
  landingProjectId: () => string
  /** Select that project in the project store (intent follows the committed project). */
  revertTo: (projectId: string) => void
  setStatus: (status: SwitchStatus) => void
}
