import { useEffect } from 'react'
import { leaveBotWorkspace } from '@/lib/bot-workspace-exit'
import { startChatPanelDetach } from '@/lib/chat-panel-detach'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { createProjectSwitchDeps, dropTreesOfDeletedProjects } from '@/lib/project-switch/wiring'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useEditorStore } from '@/stores/editor-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { cancelEditorPersist, scheduleEditorPersist } from './editor-persistence/flush-scheduler'

export { flushEditorPersistence } from './editor-persistence/flush-scheduler'
export { deserializePaneTree, reconcileTerminalTabs } from './editor-persistence/pane-tree'
export {
  type PersistEditorOptions,
  persistState,
  persistStateNow
} from './editor-persistence/persist'

/**
 * Editor/pane persistence for the active project. Switching is NOT done here:
 * the effect only reports the chosen project to the project-switch
 * coordinator (one latest-wins slot — see `lib/project-switch`), which flushes
 * and persists the project being left, hydrates the target off-store and
 * commits it atomically. This hook binds the coordinator to the real stores
 * for the lifetime of the workspace and owns the debounced save.
 */
export function useEditorPersistence(projectId: string): void {
  // Bind the coordinator for the workspace's lifetime. Unbinding disposes it:
  // anything still hydrating is dropped and never commits.
  useEffect(() => projectSwitch.bind(createProjectSwitchDeps()), [])

  // Release a chat's payload pin once it is in no tab (any project) and idle.
  useEffect(() => startChatPanelDetach(), [])

  // The project store is the user's intent; the coordinator makes it visible.
  // A repeat of the same pick (effect re-run) is a no-op or joins an open.
  useEffect(() => {
    if (!projectId) return
    if (parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId).kind !== 'project') {
      // A cancelled switch restored the project-store intent behind an active
      // Bot/group workspace. That is not a user pick: keep the chosen virtual
      // workspace instead of leaving it.
      if (projectSwitch.consumeRestoredSelection(projectId)) return
      // A project pick while a bot/group workspace is on screen restores the
      // project tree it was entered from first; a pick of another project then
      // runs through the coordinator as usual.
      const leftBot = leaveBotWorkspace()
      if (leftBot && useWorkspaceStore.getState().activeProjectId === projectId) return
    }
    void projectSwitch.request({ kind: 'pick', projectId })
  }, [projectId])

  // A deleted project's parked tree is garbage.
  useEffect(() => {
    dropTreesOfDeletedProjects()
    const unsubProjects = useProjectStore.subscribe((state, prevState) => {
      if (state.projects !== prevState.projects) dropTreesOfDeletedProjects()
    })
    const unsubWorkspace = useWorkspaceStore.subscribe((state, prevState) => {
      if (state.parkedTrees !== prevState.parkedTrees) dropTreesOfDeletedProjects()
    })
    return () => {
      unsubProjects()
      unsubWorkspace()
    }
  }, [])

  // Save state on changes (debounced) - coalesced across all store subscriptions.
  // Only the committed project is saved, and never while a switch toward it is
  // still loading (its stores are mid-swap). The scheduler lives outside the
  // effect so close/discard paths can flush or supersede the pending timer.
  useEffect(() => {
    if (!projectId) return

    const schedulePersist = (): void => scheduleEditorPersist(projectId)

    const unsubEditor = useEditorStore.subscribe(schedulePersist)
    const unsubExplorer = useFileExplorerStore.subscribe((state, prevState) => {
      if (state.expandedDirs !== prevState.expandedDirs) {
        schedulePersist()
      }
    })
    const unsubWorkspace = useWorkspaceStore.subscribe(schedulePersist)
    const unsubBrowserSessions = useBrowserSessionStore.subscribe((state, prevState) => {
      if (state.tabs !== prevState.tabs) {
        schedulePersist()
      }
    })

    return () => {
      unsubEditor()
      unsubExplorer()
      unsubWorkspace()
      unsubBrowserSessions()
      cancelEditorPersist(projectId)
    }
  }, [projectId])
}
