import { logFrontendError } from '@/lib/log-api'
import { currentWorkspaceTarget, getWorkspaceContext } from '@/lib/workspace-context-store'
import {
  parseWorkspaceTarget,
  type WorkspaceTarget,
  workspaceTargetId
} from '@/lib/workspace-target'
import { type ShellLastColumnTab, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useSSHStore } from '@/stores/ssh-store'

export function openChangesTab(projectId: string, cwd: string): void {
  // The SSH workspace replaces the project view, so leave it first.
  useSSHStore.getState().selectProfile(null)
  const current = currentWorkspaceTarget()
  const provided = parseWorkspaceTarget(projectId)
  const target: WorkspaceTarget =
    current.kind !== 'project'
      ? current
      : provided.kind !== 'project'
        ? provided
        : provided.projectId
          ? { kind: 'project', projectId: provided.projectId }
          : current
  const layout = useShellLayoutStore.getState()
  const targetId = workspaceTargetId(target)

  if (target.kind === 'project') {
    layout.setWorktreePick(targetId, cwd)
    layout.setLastColumnTab(targetId, 'changes')
    layout.setSidePanelVisible(true, targetId)
    void logFrontendError({
      level: 'info',
      message: `openChangesTab: show Changes in the right panel for project ${targetId}`,
      source: 'column-tab-focus'
    })
    focusStripButton('changes')
    return
  }

  // Bot/group Changes exist only for a resolved associated project/worktree;
  // never write a virtual workspace id into the real project worktree picks.
  const context = getWorkspaceContext(target)
  if (context.state !== 'resolved' || !context.canViewChanges || !context.directory) {
    void logFrontendError({
      level: 'warn',
      message: `openChangesTab: no associated project context for ${targetId} (${context.state}${context.reason ? `:${context.reason}` : ''})`,
      source: 'column-tab-focus'
    })
    return
  }
  layout.setLastColumnTab(targetId, 'changes')
  layout.setSidePanelVisible(true, targetId)
  void logFrontendError({
    level: 'info',
    message: `openChangesTab: show Changes in the right panel for project ${targetId}`,
    source: 'column-tab-focus'
  })
  focusStripButton('changes')
}

/** Frames to wait for the tool strip button to mount. */
const FOCUS_FRAMES = 10

/** DOM id of a tool strip view button (`ShellToolStrip`). */
export function toolStripButtonId(tab: ShellLastColumnTab): string {
  return `tool-strip-${tab}`
}

/** Focuses the tool strip button for `tab` once it is in the document. */
function focusStripButton(tab: ShellLastColumnTab): void {
  let frames = 0
  const attempt = (): void => {
    const el = document.getElementById(toolStripButtonId(tab))
    if (el) el.focus()
    else if (++frames < FOCUS_FRAMES) requestAnimationFrame(attempt)
  }
  attempt()
}

/**
 * Shows Notes in the right panel. Save to Notes keeps focus in the chat
 * (`focus: false`); other callers move it to the tool strip Notes button.
 */
export function openNotesTab(projectId: string, { focus = true }: { focus?: boolean } = {}): void {
  useSSHStore.getState().selectProfile(null)
  const layout = useShellLayoutStore.getState()
  layout.setLastColumnTab(projectId, 'notes')
  layout.setSidePanelVisible(true, projectId)
  void logFrontendError({
    level: 'info',
    message: `openNotesTab: show Notes in the right panel for project ${projectId}`,
    source: 'column-tab-focus'
  })
  if (focus) focusStripButton('notes')
}
