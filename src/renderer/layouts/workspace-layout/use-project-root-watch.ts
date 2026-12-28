import { useEffect, useRef } from 'react'
import { reportUnresolvedWorkingCopy } from '@/lib/active-working-copy'
import { filesystemApi } from '@/lib/api'
import { ROOT_DIRECTORY_WATCH_OWNER, withDirectoryWatchOwner } from '@/lib/desktop-watch-owner'
import { useWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import type { Project } from '@/types/project'

interface UseProjectRootWatchOptions {
  activeProject: Project | undefined
  activeProjectId: string
}

function watchRootDirectory(dirPath: string) {
  return withDirectoryWatchOwner(ROOT_DIRECTORY_WATCH_OWNER, () =>
    filesystemApi.watchDirectory(dirPath)
  )
}

function unwatchRootDirectory(dirPath: string) {
  return withDirectoryWatchOwner(ROOT_DIRECTORY_WATCH_OWNER, () =>
    filesystemApi.unwatchDirectory(dirPath)
  )
}

/**
 * The single owner of the Explorer root and its file watch (AD-1, #106). The
 * context resolver decides what the Explorer is allowed to show: an ordinary
 * project or its active working copy, a Bot-owned active session's associated
 * project/worktree, a group's explicitly selected mounted project, or a
 * project-less Bot's own asset folder. Invalid/ambiguous/unresolved contexts
 * clear the root instead of falling back to another project.
 *
 * The scope root is the real project folder (or a Bot's asset folder); a
 * resolved worktree is applied through the `setWorktreeRoot` override. A watch
 * completion from an older switch is ignored and unwatched.
 */
export function useProjectRootWatch({
  activeProject,
  activeProjectId
}: UseProjectRootWatchOptions): void {
  const target = parseWorkspaceTarget(activeProjectId)
  const context = useWorkspaceContext(target, activeProject ?? null)
  const unresolved = context.state === 'unresolved'
  const projectPath =
    context.state === 'resolved'
      ? context.project?.path || context.directory
      : context.state === 'bot-assets'
        ? context.directory
        : context.state === 'unresolved' && target.kind === 'project'
          ? context.projectDirectory
          : null
  const worktreePath =
    context.state === 'resolved' &&
    context.project?.path &&
    context.directory &&
    context.directory !== context.project.path
      ? context.directory
      : null
  const wcState = context.workingCopy?.state
  const wcKey = context.workingCopy?.key
  const wcKind = context.workingCopy?.state === 'resolved' ? context.workingCopy.kind : null
  const wcPath = context.workingCopy?.path

  // `${projectId}\0${scope root}` whose scope root the explorer currently has.
  const appliedScopeRef = useRef<string | null>(null)
  const watchedRootPathRef = useRef<string | null>(null)
  // The worktree override last applied (`null` = project folder).
  const appliedWorktreePathRef = useRef<string | null>(null)
  const requestIdRef = useRef(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: wcState/wcKey/wcKind/wcPath identify the working copy; the object is deliberately not a dependency
  useEffect(() => {
    if (unresolved && context.projectId) {
      reportUnresolvedWorkingCopy(context.projectId, context.workingCopy)
    }

    const explorer = useFileExplorerStore.getState()

    if (typeof projectPath !== 'string' || projectPath === '') {
      // No permitted root (none/invalid/ambiguous, or a bot/group unresolved
      // worktree): clear the explorer root and unwatch without any fallback.
      requestIdRef.current += 1
      explorer.setRootPath('')
      explorer.setWorktreeRoot(null)
      appliedWorktreePathRef.current = null
      if (watchedRootPathRef.current) {
        unwatchRootDirectory(watchedRootPathRef.current)
        watchedRootPathRef.current = null
      }
      appliedScopeRef.current = null
      return
    }

    const scopeKey = `${activeProjectId}\0${projectPath}`
    const projectChanged = appliedScopeRef.current !== scopeKey

    if (unresolved && !projectChanged) {
      // Same project: keep the current root and watch until it resolves.
      return
    }

    // Unresolved on a project switch roots at the project folder (read-only).
    const approvedWorktreePath = unresolved ? null : worktreePath
    const watchPath = approvedWorktreePath ?? projectPath

    if (
      !projectChanged &&
      watchedRootPathRef.current === watchPath &&
      appliedWorktreePathRef.current === approvedWorktreePath
    ) {
      return
    }

    const requestId = ++requestIdRef.current
    let cancelled = false
    const isStale = (): boolean => cancelled || requestId !== requestIdRef.current

    function applyRoot(): void {
      const store = useFileExplorerStore.getState()
      if (projectChanged) {
        store.setRootPath(projectPath as string)
        appliedScopeRef.current = scopeKey
      }
      if (projectChanged || appliedWorktreePathRef.current !== approvedWorktreePath) {
        useFileExplorerStore.getState().setWorktreeRoot(approvedWorktreePath)
        appliedWorktreePathRef.current = approvedWorktreePath
      }
    }

    function releasePrevious(keep: string | null): void {
      const previous = watchedRootPathRef.current
      if (previous && previous !== keep) unwatchRootDirectory(previous)
    }

    async function applyWorkingCopy(): Promise<void> {
      try {
        const watchResult = await watchRootDirectory(watchPath)

        if (isStale()) {
          // Never stop a watcher for A after an A→B→A switch when A is the
          // live root again (host watchers are shared per path, not refcounted
          // per caller; another owner may already have re-armed A).
          if (
            watchedRootPathRef.current !== watchPath &&
            useFileExplorerStore.getState().rootPath !== watchPath
          ) {
            unwatchRootDirectory(watchPath)
          }
          return
        }

        applyRoot()

        if (!watchResult.success) {
          useFileExplorerStore.getState().setRootLoadError({
            message: watchResult.error,
            code: watchResult.code
          })
          releasePrevious(null)
          watchedRootPathRef.current = null
          return
        }

        releasePrevious(watchPath)
        watchedRootPathRef.current = watchPath
      } catch (error) {
        if (isStale()) return

        applyRoot()
        const message = error instanceof Error ? error.message : 'Failed to watch project directory'
        useFileExplorerStore.getState().setRootLoadError({ message, code: 'WATCH_FAILED' })
        releasePrevious(null)
        watchedRootPathRef.current = null
      }
    }

    void applyWorkingCopy()

    return () => {
      cancelled = true
    }
  }, [
    activeProjectId,
    projectPath,
    worktreePath,
    unresolved,
    target.kind,
    context.projectId,
    wcState,
    wcKey,
    wcKind,
    wcPath
  ])

  useEffect(() => {
    return () => {
      if (watchedRootPathRef.current) {
        unwatchRootDirectory(watchedRootPathRef.current)
      }
    }
  }, [])
}
