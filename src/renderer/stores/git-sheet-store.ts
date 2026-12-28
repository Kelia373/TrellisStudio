import { toast } from 'sonner'
import { create } from 'zustand'
import { reportUnresolvedWorkingCopy } from '@/lib/active-working-copy'
import { logFrontendError } from '@/lib/log-api'
import { recordSheetOpener } from '@/lib/sheet-focus-return'
import { workspaceContextKey } from '@/lib/workspace-context'
import { getWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'

/** Where the Git sheet's working directory came from (logged at open). */
export type GitSheetCwdSource = 'explicit' | 'working-copy'

interface GitSheetState {
  /** Whether the mobile Git Changes sheet is open. */
  open: boolean
  /** Directory the sheet was opened on. Snapshotted at open; kept while closing so the exit animation keeps its content. */
  cwd: string
  /** Real associated project id at open ('' when none); never a virtual target id. */
  projectId: string
  /** Stable resolved-context identity at open; a changed context closes the sheet. */
  contextKey: string
  /**
   * Open the sheet on `cwd`, or on the resolved workspace context when omitted.
   * The resolver decides the associated project/worktree (Bot session ownership,
   * explicit group selection, ordinary working copy); invalid/ambiguous/
   * unresolved contexts stay closed without falling back to another project.
   * `opener` is the control the sheet returns focus to on close; it is recorded
   * only when the sheet actually opens, and an omitted one leaves the opener a
   * caller already recorded (the header ? row) in place.
   */
  openGitSheet: (cwd?: string, opener?: HTMLElement | null) => void
  closeGitSheet: () => void
}

function isVirtualId(value: string): boolean {
  return parseWorkspaceTarget(value).kind !== 'project'
}

/**
 * Open state for the mobile Git Changes sheet, lifted out of `WorkspaceLayout`
 * so the chat status pill's changed-files list can open it. Renderer-only: no
 * transport or backend change.
 */
export const useGitSheetStore = create<GitSheetState>((set) => ({
  open: false,
  cwd: '',
  projectId: '',
  contextKey: '',

  openGitSheet: (explicitCwd, opener): void => {
    const context = getWorkspaceContext()
    const contextKey = workspaceContextKey(context)
    const explicit = typeof explicitCwd === 'string' ? explicitCwd.trim() : ''
    let cwd: string | null = explicit.length > 0 ? (explicitCwd ?? null) : null
    let source: GitSheetCwdSource = 'explicit'

    if (cwd && isVirtualId(cwd)) {
      void logFrontendError({
        level: 'warn',
        source: 'git-sheet-store',
        message: 'Git sheet not opened: virtual workspace id passed as cwd'
      })
      return
    }

    if (!cwd) {
      source = 'working-copy'
      if (context.state === 'unresolved') {
        reportUnresolvedWorkingCopy(context.projectId ?? '', context.workingCopy)
        toast.error('This worktree is no longer available', {
          description: 'Trellis is refreshing the worktree list.'
        })
        void logFrontendError({
          level: 'warn',
          source: 'git-sheet-store',
          message: `Git sheet not opened: unresolved working copy (project ${context.projectId ?? ''})`
        })
        return
      }
      if (context.state !== 'resolved' || !context.directory || !context.canViewChanges) {
        void logFrontendError({
          level: 'warn',
          source: 'git-sheet-store',
          message: `Git sheet not opened: no associated project cwd resolved (${context.state}${context.reason ? `:${context.reason}` : ''})`
        })
        return
      }
      cwd = context.directory
    } else if (context.state !== 'resolved') {
      void logFrontendError({
        level: 'warn',
        source: 'git-sheet-store',
        message: `Git sheet not opened: explicit cwd without a resolved workspace context (${context.state}${context.reason ? `:${context.reason}` : ''})`
      })
      return
    }

    if (!cwd) {
      void logFrontendError({
        level: 'warn',
        source: 'git-sheet-store',
        message: 'Git sheet not opened: no cwd resolved'
      })
      return
    }
    void logFrontendError({
      level: 'info',
      source: 'git-sheet-store',
      message: `Git sheet opened from ${source} cwd`
    })
    recordSheetOpener('git-sheet', opener)
    set({
      open: true,
      cwd,
      projectId: context.projectId ?? '',
      contextKey
    })
  },

  closeGitSheet: (): void => {
    set({ open: false })
  }
}))
