import {
  parseWorkspaceTarget,
  resolveWorkspaceCapabilities,
  workspaceTargetId
} from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { findPaneById } from '@/stores/workspace-store/tree'
import type { Project } from '@/types/project'

/**
 * True when the pane tree on screen belongs to the selected project. During a
 * slow project switch the project store already names the new project while
 * the old project's tree is still the visible one: a pane id read from that
 * tree must not be used to open something for the new project. `''` is the
 * tree before the first commit, which belongs to whatever project is selected.
 */
export function isWorkspaceSettled(
  workspaceProjectId: string | undefined,
  selectedProjectId: string | undefined
): boolean {
  const target = parseWorkspaceTarget(workspaceProjectId)
  return resolveWorkspaceCapabilities(target, {
    project:
      target.kind === 'project' && selectedProjectId ? ({ id: selectedProjectId } as Project) : null
  }).settled
}

/** {@link isWorkspaceSettled} as a hook (re-renders when either side changes). */
export function useWorkspaceSettled(): boolean {
  const workspaceProjectId = useWorkspaceStore((s) => s.activeProjectId)
  const selectedProjectId = useProjectStore((s) => s.activeProjectId)
  return isWorkspaceSettled(workspaceProjectId, selectedProjectId)
}

/**
 * The project that owns `paneId` when that pane is a leaf of the tree on
 * screen and that tree belongs to the selected project; else `null` (a
 * switch is in flight, or the pane is gone). Callers that open a tab for a
 * pane read the project from here, so the tab and its project always agree.
 */
export function committedPaneProject(paneId: string): string | null {
  const workspace = useWorkspaceStore.getState()
  const target = parseWorkspaceTarget(workspace.activeProjectId)
  const selected = useProjectStore.getState().activeProjectId
  const capabilities = resolveWorkspaceCapabilities(target, {
    project: target.kind === 'project' && selected ? ({ id: selected } as Project) : null
  })
  if (!capabilities.settled) return null
  if (target.kind === 'project' && !selected) return null
  if (findPaneById(workspace.root, paneId)?.type !== 'leaf') return null
  return target.kind === 'project' ? selected : workspaceTargetId(target)
}

/**
 * Where `paneId` lives for `projectId`: the visible tree (that project is on
 * screen, or no tree is committed yet), its parked tree (the user switched
 * away), or nowhere. The project id is checked first so a same-named pane in
 * another project's tree never counts as this project's pane.
 */
export function paneHome(projectId: string, paneId: string): 'visible' | 'parked' | null {
  const workspace = useWorkspaceStore.getState()
  const onScreen = !workspace.activeProjectId || workspace.activeProjectId === projectId
  const root = onScreen ? workspace.root : workspace.parkedTrees?.[projectId]?.root
  if (!root || findPaneById(root, paneId)?.type !== 'leaf') return null
  return onScreen ? 'visible' : 'parked'
}
