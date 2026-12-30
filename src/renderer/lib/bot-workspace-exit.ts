/**
 * Leaving a virtual Bot/group workspace (`bot:<slug>` / `group:<id>`) when
 * there is no explicit target project (a deleted bot, leaving for SSH).
 *
 * The workspace store's `activeProjectId` is the single source of truth for
 * which tree is on screen. Switching from a virtual workspace to a real
 * project goes through the project-switch coordinator directly — the project
 * the virtual workspace was entered from is never restored in between.
 */

import { projectSwitch } from '@/lib/project-switch/coordinator'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

/** Remember which project tree a virtual workspace was entered from. */
export function rememberBotReturnProject(projectId: string | null | undefined): void {
  projectSwitch.rememberReturnProject(projectId)
}

/** Reset the remembered project between unit tests. */
export function _resetBotReturnProjectForTests(): void {
  projectSwitch.resetReturnProjectForTests()
}

/** Whether a virtual bot or group workspace is the tree currently on screen. */
export function isBotWorkspaceOnScreen(): boolean {
  const kind = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId).kind
  return kind === 'bot' || kind === 'group'
}

/**
 * Leave the virtual workspace (if one is on screen) by switching to the last
 * real project. The virtual tree stays parked under its own id so returning to
 * it keeps its tabs. Returns true when a virtual workspace was active.
 */
export function leaveBotWorkspace(): boolean {
  const workspace = useWorkspaceStore.getState()
  const kind = parseWorkspaceTarget(workspace.activeProjectId).kind
  if (kind !== 'bot' && kind !== 'group') return false
  const project = useProjectStore.getState()
  const known = (id: string | null | undefined): string | null =>
    id && project.projects.some((candidate) => candidate.id === id) ? id : null
  const target =
    known(projectSwitch.returnProjectId()) ??
    known(project.activeProjectId) ??
    project.projects.find((candidate) => !candidate.isArchived)?.id ??
    ''
  if (!target) return true
  if (project.activeProjectId !== target) project.selectProject(target)
  void projectSwitch.request({ kind: 'pick', projectId: target })
  return true
}
