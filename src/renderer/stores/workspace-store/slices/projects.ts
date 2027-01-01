/**
 * Per-project tree slice (AD-13 / Item #269): the flat `root/activePaneId/...`
 * fields are the ACTIVE project's tree; every other visited project's tree is
 * parked in `parkedTrees` under its id. Activating a project moves object
 * references between the two places — a visited tree is never cloned, re-parsed
 * or rebuilt on the way back.
 *
 * `recentProjectIds` is the bounded recency order that drives tiered mounting:
 * the active tree is hot, the newest parked trees (up to `WARM_PROJECT_LIMIT`)
 * stay warm-mounted, and every older parked tree is cold (host unmounted, tree
 * still kept here as the single source of truth).
 */

import type { StateCreator } from 'zustand'
import { WARM_PROJECT_LIMIT } from '@/lib/panel-tiers'
import { createProjectWorkspace } from '../tree'
import type { ProjectWorkspace, WorkspaceState } from '../types'

type ProjectsSliceState = Pick<
  WorkspaceState,
  | 'activeProjectId'
  | 'parkedTrees'
  | 'recentProjectIds'
  | 'activateProject'
  | 'hasProjectTree'
  | 'getProjectTree'
  | 'dropProjectTree'
>

function activeTreeOf(state: WorkspaceState): ProjectWorkspace {
  return {
    root: state.root,
    activePaneId: state.activePaneId,
    fullscreenPaneId: state.fullscreenPaneId,
    agentLauncherPaneId: state.agentLauncherPaneId,
    agentBrowserPaneId: state.agentBrowserPaneId
  }
}

function nextRecentProjectIds(
  previous: readonly string[] | undefined,
  activeProjectId: string,
  parkedTrees: Record<string, ProjectWorkspace>
): string[] {
  const liveIds = new Set([activeProjectId, ...Object.keys(parkedTrees)])
  const ordered = [
    activeProjectId,
    ...(previous ?? []).filter((id) => id !== activeProjectId && liveIds.has(id))
  ]
  return ordered.slice(0, WARM_PROJECT_LIMIT + 1)
}

export const createProjectsSlice: StateCreator<WorkspaceState, [], [], ProjectsSliceState> = (
  set,
  get
) => ({
  activeProjectId: '',
  parkedTrees: {},
  recentProjectIds: [],

  activateProject: (projectId: string, tree?: ProjectWorkspace): void => {
    const state = get()
    const parkedTrees = { ...state.parkedTrees }
    if (state.activeProjectId === projectId) {
      // Re-activating the visible project only ever swaps in an explicit tree.
      if (tree) {
        set({
          ...tree,
          recentProjectIds: nextRecentProjectIds(state.recentProjectIds, projectId, parkedTrees)
        })
      }
      return
    }
    if (state.activeProjectId) parkedTrees[state.activeProjectId] = activeTreeOf(state)
    const incoming = parkedTrees[projectId] ?? tree ?? createProjectWorkspace()
    delete parkedTrees[projectId]
    set({
      activeProjectId: projectId,
      parkedTrees,
      recentProjectIds: nextRecentProjectIds(state.recentProjectIds, projectId, parkedTrees),
      root: incoming.root,
      activePaneId: incoming.activePaneId,
      fullscreenPaneId: incoming.fullscreenPaneId,
      agentLauncherPaneId: incoming.agentLauncherPaneId,
      agentBrowserPaneId: incoming.agentBrowserPaneId
    })
  },

  hasProjectTree: (projectId: string): boolean =>
    get().activeProjectId === projectId || projectId in get().parkedTrees,

  getProjectTree: (projectId: string): ProjectWorkspace | undefined => {
    const state = get()
    if (state.activeProjectId === projectId) return activeTreeOf(state)
    return state.parkedTrees[projectId]
  },

  dropProjectTree: (projectId: string): void => {
    if (!(projectId in get().parkedTrees)) return
    set((state) => {
      const { [projectId]: _dropped, ...rest } = state.parkedTrees
      return {
        parkedTrees: rest,
        recentProjectIds: (state.recentProjectIds ?? []).filter((id) => id !== projectId)
      }
    })
  }
})
