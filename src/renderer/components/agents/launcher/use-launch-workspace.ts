import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import { activeWorktreeOf } from '@/lib/active-worktree'
import { normalizePath } from '@/lib/working-copy'
import type { Project } from '@/types/project'
import type { LaunchIsolationMode } from './prepare-launch-worktree'

export interface LaunchWorkspace {
  isolationMode: LaunchIsolationMode
  /** A user (or restored-preference) choice: it stops the chip following the pick. */
  setIsolationMode: Dispatch<SetStateAction<LaunchIsolationMode>>
  existingWorktreeId: string | null
  setExistingWorktreeId: Dispatch<SetStateAction<string | null>>
  /** The pick resolves to the project folder (restored `worktree` mode applies only then). */
  pickIsProjectFolder: boolean
  /** Back to the pick-derived default (agent change). */
  resetWorkspace: () => void
}

/**
 * Workspace chip state for the launcher. It starts from the Workspace-switcher
 * pick (a picked worktree -> Existing worktree on it, else Current checkout)
 * and keeps following the pick until the user chooses a mode. It only READS the
 * pick: launching never writes it. A selected worktree that is no longer listed
 * (or is outside the project root) falls back to Current checkout.
 */
export function useLaunchWorkspace(
  project: Pick<Project, 'path' | 'worktrees'> | null | undefined,
  pick: string | null | undefined,
  options?: { verifiedSessionWorktreeId?: string | null }
): LaunchWorkspace {
  const verifiedSessionWorktreeId = options?.verifiedSessionWorktreeId ?? null
  const verifiedSessionWorktree = verifiedSessionWorktreeId
    ? (project?.worktrees ?? []).find((w) => w.id === verifiedSessionWorktreeId)
    : undefined
  const picked =
    verifiedSessionWorktree &&
    pick &&
    normalizePath(verifiedSessionWorktree.path) === normalizePath(pick)
      ? verifiedSessionWorktree
      : activeWorktreeOf(project, pick)
  const pickedId = picked?.id ?? null
  const [isolationMode, setMode] = useState<LaunchIsolationMode>(pickedId ? 'existing' : 'current')
  const [existingWorktreeId, setExistingId] = useState<string | null>(pickedId)
  const touched = useRef(false)

  const setIsolationMode = useCallback<Dispatch<SetStateAction<LaunchIsolationMode>>>((next) => {
    touched.current = true
    setMode(next)
  }, [])

  const setExistingWorktreeId = useCallback<Dispatch<SetStateAction<string | null>>>((next) => {
    touched.current = true
    setExistingId(next)
  }, [])

  const resetWorkspace = useCallback(() => {
    touched.current = false
    setMode(pickedId ? 'existing' : 'current')
    setExistingId(pickedId)
  }, [pickedId])

  // Follow the pick (it may hydrate after mount, or move while the launcher is open).
  useEffect(() => {
    if (touched.current) return
    if (pickedId) {
      setMode('existing')
      setExistingId(pickedId)
    } else {
      setMode((mode) => (mode === 'existing' ? 'current' : mode))
    }
  }, [pickedId])

  // A Bot launcher can switch to another project in place: the previous
  // project's user pick must not stick to the new project.
  const projectKey = project?.path ?? ''
  const previousProjectKey = useRef(projectKey)
  useEffect(() => {
    if (previousProjectKey.current === projectKey) return
    previousProjectKey.current = projectKey
    touched.current = false
    setMode(pickedId ? 'existing' : 'current')
    setExistingId(pickedId)
  }, [projectKey, pickedId])

  // Keep the Existing selection valid: default it, drop it when it vanishes.
  // A session-verified external worktree is the one outside-root exception;
  // every new pick still excludes outsideProjectRoot rows.
  const selectable = (project?.worktrees ?? []).filter(
    (w) => w.outsideProjectRoot !== true || w.id === verifiedSessionWorktreeId
  )
  const selectableKey = selectable.map((w) => w.id).join('\n')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `selectableKey` stands for `selectable`
  useEffect(() => {
    if (isolationMode !== 'existing') return
    if (existingWorktreeId && selectable.some((w) => w.id === existingWorktreeId)) return
    const fallback = pickedId ?? selectable[0]?.id ?? null
    if (existingWorktreeId === null && fallback) {
      setExistingId(fallback)
      return
    }
    setExistingId(null)
    setMode('current')
  }, [isolationMode, existingWorktreeId, selectableKey, pickedId])

  return {
    isolationMode,
    setIsolationMode,
    existingWorktreeId,
    setExistingWorktreeId,
    pickIsProjectFolder: !picked,
    resetWorkspace
  }
}
