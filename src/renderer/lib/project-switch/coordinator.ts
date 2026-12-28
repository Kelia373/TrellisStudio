/**
 * Project-switch coordinator (AD-13): the ONE latest-wins slot through which
 * every project switch runs.
 *
 *   request -> leave(committed) -> [hydrate off-store] -> commit (sync, atomic)
 *
 * Every request bumps `latest`, which supersedes whatever is in flight.
 * `isCurrent(token)` is re-checked after every await and immediately before
 * the commit, so a stale request can never write a store: a superseded
 * hydration is simply dropped, and a failed one is rolled back to the
 * committed project (a half-built tree is never committed).
 *
 * Dependencies are injected (`SwitchDeps`) so the race semantics are testable
 * without any store; `wiring.ts` binds the real ones.
 */

import { logFrontendError } from '@/lib/log-api'
import { useProjectStore } from '@/stores/project-store'
import {
  emptyStagedProject,
  type SwitchDeps,
  type SwitchOutcome,
  type SwitchRequest,
  type SwitchToken
} from './types'

const SOURCE = 'project-switch'

export interface ProjectSwitchCoordinator {
  request: (req: SwitchRequest) => Promise<SwitchOutcome>
  /** Cancel the in-flight request only when it is still the given project. */
  cancelPending: (projectId: string) => boolean
  /** Consume the one-shot marker set when cancelPending restored project-store selection. */
  consumeRestoredSelection: (projectId: string) => boolean
  /** Cancel everything in flight; later requests resolve `cancelled`. */
  dispose: () => void
  isCurrent: (token: SwitchToken) => boolean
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
  const isCurrent = (token: SwitchToken): boolean =>
    !disposed &&
    token.id === latest &&
    deps.getActiveProjectId() === token.projectId &&
    (deps.isCommittedWorkspaceProject?.() ?? true) &&
    (token.focusedPaneId === undefined || deps.getFocusedPaneId() === token.focusedPaneId)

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
      if (committed) {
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
    const stillOnTrack = (): SwitchOutcome | null => {
      if (disposed) return 'cancelled'
      if (token.id !== latest) return 'superseded'
      const invalidTarget = req.isValid ? !req.isValid() : false
      const workspaceBlocked = deps.isCommittedWorkspaceProject
        ? !deps.isCommittedWorkspaceProject()
        : false
      if (invalidTarget || workspaceBlocked) {
        deps.setStatus({ kind: 'idle' })
        if (from && deps.getActiveProjectId() === req.projectId) {
          restoredSelectionProjectId = from
          deps.revertTo(from)
        }
        return 'superseded'
      }
      if (!isCurrent(token)) return 'superseded'
      return null
    }
    try {
      if (from) await deps.leave(from)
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
      if (from && deps.flushLeavingEditors) {
        await deps.flushLeavingEditors(from)
        const afterFlush = stillOnTrack()
        if (afterFlush) return afterFlush
      }

      // No await between the check above and the commit: it is atomic.
      const beforeCommit = stillOnTrack()
      if (beforeCommit) return beforeCommit
      deps.commit(req.projectId, staged)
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
      inFlight.kind === 'open' &&
      inFlight.projectId === req.projectId
    ) {
      return inFlight.promise
    }

    const id = ++latest
    inFlight = null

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
    inFlight = null
    deps.setStatus({ kind: 'idle' })
    // Restore the project-store intent only if it still names the cancelled
    // target; a newer user pick must never be overwritten.
    if (restoreTo && deps.getActiveProjectId() === projectId) {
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
    deps.setStatus({ kind: 'idle' })
  }

  return { request, cancelPending, consumeRestoredSelection, dispose, isCurrent }
}

let bound: ProjectSwitchCoordinator | null = null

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
      // No workspace mounted: nothing can commit. Fall back to a plain project
      // select so the intent is not lost; the mounting hook will pick it up.
      useProjectStore.getState().selectProject(req.projectId)
      return Promise.resolve('cancelled')
    }
    return bound.request(req)
  },

  cancelPending(projectId: string): boolean {
    return bound?.cancelPending(projectId) ?? false
  },

  consumeRestoredSelection(projectId: string): boolean {
    return bound?.consumeRestoredSelection(projectId) ?? false
  }
}
