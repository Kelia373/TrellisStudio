/**
 * Leaving a virtual Bot workspace (`bot:<slug>`).
 *
 * The workspace store's `activeProjectId` is the single source of truth for
 * which tree is on screen — `bot:<slug>` for a bot, a project id for a project.
 * Every entry point that shows a real project, a project chat, a quick chat or
 * a legacy chat must leave the bot workspace first, so no project tab can ever
 * land in a bot's parked tree and the Rail's highlight stays exclusive.
 *
 * This module only imports the stores (never `bot-workspace-store`) so it can
 * be called from `open-agent-chat`, `no-project-chat`, `use-project-switch`
 * and the bot workspace store alike without a module cycle.
 */

import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

/** The project whose tree was on screen before the bot workspace was entered. */
let returnProjectId: string | null = null

/** Remember which project tree a bot workspace was entered from. */
export function rememberBotReturnProject(projectId: string | null | undefined): void {
  if (projectId && parseWorkspaceTarget(projectId).kind === 'project') returnProjectId = projectId
}

/** Reset the remembered project between unit tests. */
export function _resetBotReturnProjectForTests(): void {
  returnProjectId = null
}

/** Whether a virtual bot workspace is the tree currently on screen. */
export function isBotWorkspaceOnScreen(): boolean {
  return parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId).kind === 'bot'
}

/**
 * Leave the bot workspace (if one is on screen), restoring the real project's
 * parked tree. The bot's own tree stays parked under `bot:<slug>` so returning
 * to it keeps its tabs. Returns true when a bot workspace was active.
 */
export function leaveBotWorkspace(): boolean {
  const workspace = useWorkspaceStore.getState()
  if (parseWorkspaceTarget(workspace.activeProjectId).kind !== 'bot') return false
  const project = useProjectStore.getState()
  const known = (id: string | null | undefined): string | null =>
    id && project.projects.some((candidate) => candidate.id === id) ? id : null
  const target =
    known(returnProjectId) ??
    known(project.activeProjectId) ??
    project.projects.find((candidate) => !candidate.isArchived)?.id ??
    ''
  workspace.activateProject(target)
  return true
}
