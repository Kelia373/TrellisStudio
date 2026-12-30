/**
 * Workspace-switch coordinator (AD-13): the ONE latest-wins slot through which
 * every project, bot and group workspace switch runs.
 *
 *   request -> leave(committed) -> [hydrate off-store] -> commit (sync, atomic)
 *
 * Every request bumps `latest`, which supersedes whatever is in flight.
 * `isCurrent(token)` is re-checked after every await and immediately before
 * the commit, so a stale request can never write a store: a superseded
 * hydration is simply dropped, and a failed one is rolled back to the
 * committed project (a half-built tree is never committed).
 *
 * Virtual workspaces (`bot:<slug>`, `group:<id>`) are committed through the
 * same slot synchronously: entering one bumps `latest` (so a slow project
 * hydration can never land on top of it) and switching from a virtual
 * workspace to a project hydrates the project directly — the project the bot
 * was entered from is never flashed in between.
 *
 * Dependencies are injected (`SwitchDeps`) so the race semantics are testable
 * without any store; `wiring.ts` binds the real ones.
 */

import { logFrontendError } from '@/lib/log-api'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import {
  emptyStagedProject,
  type SwitchDeps,
  type SwitchOutcome,
  type SwitchRequest,
  type SwitchToken
} from './types'

const SOURCE = 'project-switch'

/** The project whose tree was on screen before a virtual workspace was entered. */
let returnProjectId: string | null = null

function rememberReturnProject(projectId: string | null | undefined): void {
  if (projectId && parseWorkspaceTarget(projectId).kind === 'project') returnProjectId = projectId
}

export interface ProjectSwitchCoordinator {
  request: (req: SwitchRequest) => Promise<SwitchOutcome>
  /** Cancel the in-flight request only when it is still the given project. */
  cancelPending: (projectId: string) => boolean
  /** Consume the one-shot marker set when cancelPending restored project-store selection. */
  consumeRestoredSelection: (projectId: string) => boolean
  /** Cancel everything in flight; later requests resolve `cancelled`. */
  dispose: () => void
  isCurrent: (token: SwitchToken) => boolean
  /**
   * Claim a fresh async-intent token. Any newer switch or intent claim makes
   * the older token stale, so a late lookup callback can be dropped instead of
   * stealing the user's new workspace.
   */
  beginIntent: () => number
  isIntentCurrent: (intent: number) => boolean
}

interface InFlight {
  id: number
  projectId: string
  fromProjectId: string
  kind: SwitchRequest['kind']
  promise: Promise<SwitchOutcome>
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createProjectSwitchCoordinator(deps: SwitchDeps): ProjectSwitchCoordinator {
  let latest = 0
  let disposed = false
  let inFlight: InFlight | null = null
  let restoredSelectionProjectId: string | null = null
  let intentSeq = 0
  const isVirtual = (targetId: string): boolean =>
    deps.isVirtualTarget
      ? deps.isVirtualTarget(targetId)
      : parseWorkspaceTarget(targetId).kind !== 'project'
  const initialCommitted = deps.getCommittedProjectId()
  let lastCommittedProject =
    initialCommitted && !isVirtual(initialCommitted) ? initialCommitted : ''
  const isCurrent = (token: SwitchToken): boolean => {
    if (disposed || token.id !== latest) return false
    const virtual = token.virtual ?? isVirtual(token.projectId)
    if (!virtual) {
      if (deps.getActiveProjectId() !== token.projectId) return false
      if (token.focusedPaneId !== undefined && deps.getFocusedPaneId() !== token.focusedPaneId) {
        return false
      }
    }
    return true
  }

  const runAfterCommit = (afterCommit: (() => void) | undefined, projectId: string): void => {
    try {
      afterCommit?.()
    } catch (error) {
      void logFrontendError({
        source: SOURCE,
        message: `afterCommit for project ${projectId} threw: ${describe(error)}`
      })
    }
  }

  const rollBack = (projectId: string, error: unknown): void => {
    const message = describe(error)
    void logFrontendError({
      source: SOURCE,
      message: `Switch to project ${projectId} failed: ${message}`
    })
    deps.setStatus({ kind: 'failed', projectId, message })
    try {
      const committed = deps.getCommittedProjectId()
      if (committed && !isVirtual(committed)) {
        deps.revertTo(committed)
        return
      }
      // First boot: nothing to go back to. Degrade to a fresh tree for the
      // landing project rather than leaving the workspace without any.
      const landing = deps.landingProjectId()
      if (!landing) return
      deps.commit(landing, emptyStagedProject())
      deps.revertTo(landing)
    } catch (rollbackError) {
      void logFrontendError({
        source: SOURCE,
        message: `Rollback after failed switch to ${projectId} threw: ${describe(rollbackError)}`
      })
    }
  }

  const execute = async (
    req: SwitchRequest,
    token: SwitchToken,
    from: string
  ): Promise<SwitchOutcome> => {
    const fromVirtual = from ? isVirtual(from) : false
    const stillOnTrack = (): SwitchOutcome | null => {
      if (disposed) return 'cancelled'
      if (token.id !== latest) return 'superseded'
      const invalidTarget = req.isValid ? !req.isValid() : false
      if (invalidTarget) {
        deps.setStatus({ kind: 'idle' })
        if (from && !fromVirtual && deps.getActiveProjectId() === req.projectId) {
          restoredSelectionProjectId = from
          deps.revertTo(from)
        }
        return 'superseded'
      }
      if (!isCurrent(token)) return 'superseded'
      return null
    }
    try {
      if (from && !fromVirtual) await deps.leave(from)
      const afterLeave = stillOnTrack()
      if (afterLeave) return afterLeave

      const isTokenCurrent = (): boolean => isCurrent(token)
      const staged = deps.hasTree(req.projectId)
        ? await deps.hydrateEditor(req.projectId, isTokenCurrent)
        : await deps.hydrate(req.projectId, isTokenCurrent)
      const afterHydrate = stillOnTrack()
      if (afterHydrate) return afterHydrate

      // The leaving project stayed visible while the target hydrated: flush
      // any 300 ms editor debounce that has not reached the store yet, before
      // the sync commit persists it and swaps the editor store. Re-check after
      // the await so a superseded switch never commits stale work.
      if (from && !fromVirtual && deps.flushLeavingEditors) {
        await deps.flushLeavingEditors(from)
        const afterFlush = stillOnTrack()
        if (afterFlush) return afterFlush
      }

      // No await between the check above and the commit: it is atomic.
      const beforeCommit = stillOnTrack()
      if (beforeCommit) return beforeCommit
      deps.commit(req.projectId, staged)
      lastCommittedProject = req.projectId
      runAfterCommit(req.afterCommit, req.projectId)
      deps.setStatus({ kind: 'idle' })
      return 'committed'
    } catch (error) {
      // A superseded request's failure is none of the user's business.
      if (disposed) return 'cancelled'
      if (token.id !== latest) return 'superseded'
      rollBack(req.projectId, error)
      return 'failed'
    }
  }

  const request = (req: SwitchRequest): Promise<SwitchOutcome> => {
    if (disposed) return Promise.resolve('cancelled')
    restoredSelectionProjectId = null

    // An effect re-run (kind 'pick') must not cancel an explicit open's
    // afterCommit: join the open that is already in flight.
    if (
      req.kind === 'pick' &&
      inFlight &&
      inFlight.id === latest &&
      inFlight.projectId === req.projectId
    ) {
      return inFlight.promise
    }

    intentSeq += 1
    const id = ++latest
    inFlight = null

    if (isVirtual(req.projectId)) {
      const committed = deps.getCommittedProjectId()
      if (committed === req.projectId) {
        deps.setStatus({ kind: 'idle' })
        runAfterCommit(req.afterCommit, req.projectId)
        return Promise.resolve('noop')
      }
      try {
        // Entering a virtual workspace supersedes a slow project switch: keep
        // the project-store intent on the last committed real project (never
        // on the abandoned target) and mark that revert as not a new user pick.
        const committedProject = committed && !isVirtual(committed) ? committed : ''
        const restoreProject = committedProject || lastCommittedProject
        if (restoreProject && deps.getActiveProjectId() !== restoreProject) {
          restoredSelectionProjectId = restoreProject
          deps.revertTo(restoreProject)
        }
        if (committedProject) {
          lastCommittedProject = committedProject
          rememberReturnProject(committedProject)
          deps.leaveForVirtual?.(committedProject)
        }
        if (deps.commitVirtual) {
          deps.commitVirtual(req.projectId)
        } else {
          useWorkspaceStore.getState().activateProject(req.projectId)
        }
      } catch (error) {
        void logFrontendError({
          source: SOURCE,
          message: `Switch to workspace ${req.projectId} failed: ${describe(error)}`
        })
        deps.setStatus({ kind: 'failed', projectId: req.projectId, message: describe(error) })
        return Promise.resolve('failed')
      }
      runAfterCommit(req.afterCommit, req.projectId)
      deps.setStatus({ kind: 'idle' })
      return Promise.resolve('committed')
    }

    const token: SwitchToken = {
      id,
      projectId: req.projectId,
      focusedPaneId: req.kind === 'open' ? deps.getFocusedPaneId() : undefined
    }

    const committed = deps.getCommittedProjectId()
    if (req.projectId === committed) {
      // Already showing it. The bump above still superseded any in-flight
      // request (the user came back before it landed).
      deps.setStatus({ kind: 'idle' })
      if (req.kind === 'open' && isCurrent(token)) runAfterCommit(req.afterCommit, req.projectId)
      return Promise.resolve('noop')
    }

    deps.setStatus({ kind: 'pending', projectId: req.projectId })

    const promise = execute(req, token, committed).finally(() => {
      if (inFlight?.id === id) inFlight = null
    })
    inFlight = { id, projectId: req.projectId, fromProjectId: committed, kind: req.kind, promise }
    return promise
  }

  const cancelPending = (projectId: string): boolean => {
    if (!inFlight || inFlight.projectId !== projectId) return false
    const restoreTo = inFlight.fromProjectId
    // Bump latest so the hydration that is still running can never commit.
    latest += 1
    intentSeq += 1
    inFlight = null
    deps.setStatus({ kind: 'idle' })
    // Restore the project-store intent only if it still names the cancelled
    // target; a newer user pick must never be overwritten.
    if (restoreTo && !isVirtual(restoreTo) && deps.getActiveProjectId() === projectId) {
      restoredSelectionProjectId = restoreTo
      deps.revertTo(restoreTo)
    }
    return true
  }

  const consumeRestoredSelection = (projectId: string): boolean => {
    if (restoredSelectionProjectId !== projectId) return false
    restoredSelectionProjectId = null
    return true
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    inFlight = null
    restoredSelectionProjectId = null
    intentSeq += 1
    deps.setStatus({ kind: 'idle' })
  }

  const beginIntent = (): number => {
    if (disposed) return intentSeq
    intentSeq += 1
    return intentSeq
  }

  const isIntentCurrent = (intent: number): boolean => !disposed && intent === intentSeq

  return {
    request,
    cancelPending,
    consumeRestoredSelection,
    dispose,
    isCurrent,
    beginIntent,
    isIntentCurrent
  }
}

let bound: ProjectSwitchCoordinator | null = null

function isVirtualWorkspaceTarget(targetId: string): boolean {
  return parseWorkspaceTarget(targetId).kind !== 'project'
}

/**
 * Process-wide handle to the bound coordinator, for callers outside React
 * (`open-agent-chat.ts`). The workspace hook binds real dependencies on mount
 * and unbinds (= disposes) on unmount.
 */
export const projectSwitch = {
  bind(deps: SwitchDeps): () => void {
    bound?.dispose()
    const coordinator = createProjectSwitchCoordinator(deps)
    bound = coordinator
    return () => {
      coordinator.dispose()
      if (bound === coordinator) bound = null
    }
  },

  request(req: SwitchRequest): Promise<SwitchOutcome> {
    if (!bound) {
      // No workspace mounted: nothing can hydrate. Preserve the user's intent
      // and, for a virtual target (or a switch away from one), move the
      // committed tree directly so a later mount starts from the right place.
      if (isVirtualWorkspaceTarget(req.projectId)) {
        const workspace = useWorkspaceStore.getState()
        if (workspace.activeProjectId !== req.projectId) {
          workspace.activateProject(req.projectId)
        }
        return Promise.resolve('committed')
      }
      if (isVirtualWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)) {
        useWorkspaceStore.getState().activateProject(req.projectId)
      }
      // Callers already recorded the project-store intent before requesting;
      // with no workspace mounted there is nothing left to hydrate.
      return Promise.resolve('cancelled')
    }
    return bound.request(req)
  },

  /** Enter a virtual Bot/group workspace through the one coordinator slot. */
  enterVirtual(targetId: string): Promise<SwitchOutcome> {
    if (!bound) {
      const workspace = useWorkspaceStore.getState()
      if (workspace.activeProjectId !== targetId) {
        rememberReturnProject(workspace.activeProjectId)
        workspace.activateProject(targetId)
      }
      return Promise.resolve('committed')
    }
    return bound.request({ kind: 'open', projectId: targetId })
  },

  rememberReturnProject(projectId: string | null | undefined): void {
    rememberReturnProject(projectId)
  },

  returnProjectId(): string | null {
    return returnProjectId
  },

  resetReturnProjectForTests(): void {
    returnProjectId = null
  },

  cancelPending(projectId: string): boolean {
    return bound?.cancelPending(projectId) ?? false
  },

  consumeRestoredSelection(projectId: string): boolean {
    return bound?.consumeRestoredSelection(projectId) ?? false
  },

  beginIntent(): number {
    return bound ? bound.beginIntent() : 0
  },

  isIntentCurrent(intent: number): boolean {
    return bound ? bound.isIntentCurrent(intent) : true
  }
}
