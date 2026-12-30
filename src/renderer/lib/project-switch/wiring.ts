/**
 * Real-store wiring of the project-switch coordinator's dependencies.
 */

import { retainVisibleAgentChats } from '@/hooks/editor-persistence/chat-restore'
import { commitStagedProject } from '@/hooks/editor-persistence/commit'
import { hydrateProject } from '@/hooks/editor-persistence/hydrate'
import { persistState } from '@/hooks/editor-persistence/persist'
import { logFrontendError } from '@/lib/log-api'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { flushEditorBuffers, flushEditorWork } from './editor-flush'
import { useProjectSwitchStatus } from './status-store'
import { emptyStagedProject, type SwitchDeps } from './types'

export function createProjectSwitchDeps(): SwitchDeps {
  /** Project whose live editor buffers still belong to the workspace on screen. */
  let preservedEditorProjectId: string | null = null
  return {
    getCommittedProjectId: () => useWorkspaceStore.getState().activeProjectId,
    getActiveProjectId: () => useProjectStore.getState().activeProjectId,
    isVirtualTarget: (targetId) => parseWorkspaceTarget(targetId).kind !== 'project',
    leaveForVirtual: (fromProjectId) => {
      preservedEditorProjectId = fromProjectId
      try {
        retainVisibleAgentChats(fromProjectId)
        persistState(fromProjectId)
      } catch (error) {
        void logFrontendError({
          source: 'project-switch',
          message: `Could not persist project ${fromProjectId} before entering a virtual workspace: ${
            error instanceof Error ? error.message : String(error)
          }`
        })
      }
      // Best-effort flush of the leaving project's editor buffers; the tree is
      // already parked, so a late flush never touches the virtual tree.
      void flushEditorWork().catch(() => undefined)
    },
    commitVirtual: (targetId) => {
      useWorkspaceStore.getState().activateProject(targetId)
    },
    getFocusedPaneId: () => useWorkspaceStore.getState().activePaneId,
    hasTree: (projectId) => useWorkspaceStore.getState().hasProjectTree(projectId),
    landingProjectId: () =>
      useProjectStore.getState().projects.find((project) => !project.isArchived)?.id ?? '',
    revertTo: (projectId) => useProjectStore.getState().selectProject(projectId),
    setStatus: (status) => useProjectSwitchStatus.getState().apply(status),
    leave: async (fromProjectId) => {
      await flushEditorWork()
      // A newer request may have committed while the flush was pending: the
      // stores then describe another project and must not be saved as this one.
      if (useWorkspaceStore.getState().activeProjectId !== fromProjectId) return
      retainVisibleAgentChats(fromProjectId)
      persistState(fromProjectId)
    },
    flushLeavingEditors: () => flushEditorBuffers(),
    hydrate: (projectId, isCurrent) => hydrateProject(projectId, isCurrent),
    hydrateEditor: (projectId, isCurrent) => {
      if (preservedEditorProjectId === projectId) {
        const kept = emptyStagedProject()
        return Promise.resolve({ ...kept, tree: null, keepEditors: true })
      }
      return hydrateProject(projectId, isCurrent, { withTree: false })
    },
    commit: (projectId, staged) => {
      const keepEditors = preservedEditorProjectId === projectId
      preservedEditorProjectId = null
      commitStagedProject(projectId, keepEditors ? { ...staged, keepEditors: true } : staged)
    }
  }
}

/** Drop parked trees of projects that no longer exist (deleted). */
export function dropTreesOfDeletedProjects(): void {
  const { parkedTrees, dropProjectTree } = useWorkspaceStore.getState()
  const known = new Set(useProjectStore.getState().projects.map((project) => project.id))
  for (const projectId of Object.keys(parkedTrees)) {
    if (parseWorkspaceTarget(projectId).kind !== 'project') continue
    if (!known.has(projectId)) dropProjectTree(projectId)
  }
}
