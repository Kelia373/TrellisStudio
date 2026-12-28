import { useWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import type { Project } from '@/types/project'

/**
 * The working copy the Side panel columns and related surfaces read (#106).
 * Delegates to the unified workspace context resolver so a Bot's owned session
 * worktree, a group's explicitly selected mounted project, and an ordinary
 * project's active working copy all resolve through one source. `cwd` is empty
 * when no context is allowed; `worktreeBranch` is set only for a resolved
 * worktree. Read-only (the pick is written elsewhere).
 */
export function useColumnWorkingCopy(project: Project | undefined): {
  cwd: string
  worktreeBranch: string | undefined
} {
  const target = parseWorkspaceTarget(project?.id ?? '')
  const context = useWorkspaceContext(target, project ?? null)
  const worktreeBranch =
    context.state === 'resolved' &&
    context.workingCopy?.state === 'resolved' &&
    context.workingCopy.kind === 'worktree'
      ? (context.branch ?? undefined)
      : undefined
  return {
    cwd: context.state === 'resolved' ? (context.directory ?? '') : (context.directory ?? ''),
    worktreeBranch
  }
}
