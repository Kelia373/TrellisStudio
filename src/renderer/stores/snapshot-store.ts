import { toast } from 'sonner'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import { persistenceApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import { type TrimmedSnapshotList, trimSnapshotList } from '@/lib/persistence-trim'
import { projectTargetId } from '@/lib/workspace-target'
import type { Snapshot } from '@/types/project'
import type {
  PersistedSnapshot,
  PersistedSnapshotList,
  PersistedTerminal
} from '../../shared/types/persistence.types'
import { PersistenceKeys } from '../../shared/types/persistence.types'
import { useProjectStore } from './project-store'

export interface SnapshotState {
  // State — bucketed per project so switching projects never clears another
  // project's cache bucket.
  snapshotsByProject: Record<string, Snapshot[]>
  loadingByProject: Record<string, boolean>

  // Actions
  createSnapshot: (
    name: string,
    description: string | undefined,
    projectId: string,
    terminals: PersistedTerminal[],
    activeTerminalId: string | null
  ) => Promise<Snapshot>
  loadSnapshots: (projectId: string) => Promise<void>
  deleteSnapshot: (id: string) => Promise<void>
  renameSnapshot: (id: string, name: string) => Promise<void>
  getSnapshot: (id: string) => Promise<PersistedSnapshot | null>
  clearSnapshots: (projectId?: string) => void
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`
}

function persistedToSnapshot(persisted: PersistedSnapshot): Snapshot {
  return {
    id: persisted.id,
    projectId: persisted.projectId,
    name: persisted.name,
    description: persisted.description,
    createdAt: new Date(persisted.createdAt),
    paneCount: persisted.terminals.length,
    processCount: 0, // We don't track active processes in snapshots
    tag: persisted.tag
  }
}

function snapshotToPersisted(
  snapshot: Snapshot,
  terminals: PersistedTerminal[],
  activeTerminalId: string | null
): PersistedSnapshot {
  return {
    id: snapshot.id,
    projectId: snapshot.projectId,
    name: snapshot.name,
    description: snapshot.description,
    createdAt: snapshot.createdAt.toISOString(),
    terminals,
    activeTerminalId,
    tag: snapshot.tag
  }
}

/**
 * Per-project mutation queue (CodeRabbit: serialize snapshot-list
 * read-modify-write sequences). createSnapshot / renameSnapshot /
 * deleteSnapshot each read the persisted list and overwrite it; overlapping
 * mutations can interleave (rename reading the pre-delete list, then
 * rewriting it — resurrecting the deleted snapshot). Chaining every
 * mutation through a per-project promise tail serializes them; a failed
 * mutation still advances the chain (the next one runs; the error
 * propagates to ITS caller only).
 */
const snapshotMutationQueues = new Map<string, Promise<unknown>>()

function enqueueSnapshotMutation<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  const tail = snapshotMutationQueues.get(projectId) ?? Promise.resolve()
  const next = tail.then(run, run)
  // Keep the chain alive on rejection: the failure propagates to the caller
  // of `run`, but the NEXT enqueued mutation must still execute.
  snapshotMutationQueues.set(
    projectId,
    next.catch(() => undefined)
  )
  return next
}

/**
 * Per-project load request sequence and mutation generation. A load only
 * writes its bucket when it is still the latest request for that project and
 * no local mutation happened since it started; otherwise the stale response
 * is dropped (while still closing that project's loading flag when it owns
 * the latest request).
 */
const loadSeqByProject = new Map<string, number>()
const mutationEpochByProject = new Map<string, number>()

function nextLoadSeq(projectId: string): number {
  const next = (loadSeqByProject.get(projectId) ?? 0) + 1
  loadSeqByProject.set(projectId, next)
  return next
}

function bumpMutationEpoch(projectId: string): void {
  mutationEpochByProject.set(projectId, (mutationEpochByProject.get(projectId) ?? 0) + 1)
}

interface LocatedSnapshot {
  snapshot: Snapshot
  projectId: string
  index: number
}

function findSnapshotInBuckets(
  snapshotsByProject: Record<string, Snapshot[]>,
  id: string
): LocatedSnapshot | null {
  for (const [projectId, snapshots] of Object.entries(snapshotsByProject)) {
    const index = snapshots.findIndex((s) => s.id === id)
    if (index !== -1) return { snapshot: snapshots[index], projectId, index }
  }
  return null
}

const EMPTY_SNAPSHOTS: Snapshot[] = []

/** Durable boundary log for snapshot list mutations (metadata only). */
function logSnapshotBoundary(
  operation: 'create' | 'rename' | 'delete',
  projectId: string,
  outcome: 'ok' | 'failed',
  detail?: string
): void {
  void logFrontendError({
    level: outcome === 'ok' ? 'info' : 'error',
    source: `snapshot-store.${operation}Snapshot`,
    message: `snapshot ${operation} ${outcome} project=${projectId}${detail ? ` ${detail}` : ''}`
  })
}

/**
 * Tells the user (and the log) that a snapshot list had to be cut to fit the
 * host's value cap: the output of older snapshots goes first, whole snapshots
 * only when nothing else helps.
 */
function reportSnapshotTrim(projectId: string, trimmed: TrimmedSnapshotList): void {
  const dropped = trimmed.droppedIds.length
  void logFrontendError({
    level: 'warn',
    source: 'snapshot-store.trimSnapshots',
    message: `snapshot list over the store value cap project=${projectId} shrunk=${trimmed.shrunk} dropped=${dropped}`
  })
  toast.warning(
    dropped > 0
      ? `Snapshot storage is full: ${dropped} oldest snapshot(s) were removed to save this change.`
      : `Snapshot storage is full: ${trimmed.shrunk} snapshot(s) lost older terminal output to save this change.`
  )
}

/**
 * Writes a project's snapshot list within the host's value cap. Returns the ids
 * of snapshots that had to be removed, so the caller can drop them from memory.
 */
async function writeSnapshotList(
  projectId: string,
  list: PersistedSnapshotList,
  failureMessage: string
): Promise<string[]> {
  const trimmed = trimSnapshotList(list)
  const writeResult = await persistenceApi.write(PersistenceKeys.snapshots(projectId), trimmed.list)
  if (!writeResult.success) {
    throw new Error(`${failureMessage}: ${writeResult.error}`)
  }
  if (trimmed.shrunk > 0 || trimmed.droppedIds.length > 0) reportSnapshotTrim(projectId, trimmed)
  return trimmed.droppedIds
}

export const useSnapshotStore = create<SnapshotState>((set, get) => ({
  snapshotsByProject: {},
  loadingByProject: {},

  createSnapshot: async (
    name: string,
    description: string | undefined,
    projectId: string,
    terminals: PersistedTerminal[],
    activeTerminalId: string | null
  ): Promise<Snapshot> => {
    const newSnapshot: Snapshot = {
      id: generateId(),
      projectId,
      name,
      description: description || undefined,
      createdAt: new Date(),
      paneCount: terminals.length,
      processCount: 0
    }

    // Add to local state first (optimistic update); invalidate any load that
    // started before this mutation so its stale result cannot overwrite it.
    bumpMutationEpoch(projectId)
    set((state) => ({
      snapshotsByProject: {
        ...state.snapshotsByProject,
        [projectId]: [newSnapshot, ...(state.snapshotsByProject[projectId] ?? [])]
      }
    }))

    // Persist to storage — serialized per project (CodeRabbit: overlapping
    // list mutations must not interleave) with a durable boundary log.
    let droppedIds: string[] = []
    try {
      droppedIds = await enqueueSnapshotMutation(projectId, async () => {
        const key = PersistenceKeys.snapshots(projectId)
        const existingResult = await persistenceApi.read<PersistedSnapshotList>(key)

        // Only a MISSING key is an empty list; an operational read failure
        // must not be treated as "no snapshots" — create would then
        // overwrite the persisted list with only the new snapshot
        // (CodeRabbit: do not treat read failures as empty lists).
        // Only a MISSING key is an empty list; an operational read failure
        // — or a malformed success without data (CodeRabbit minor: a
        // versioned record with _version but no data yields success:true
        // with data:undefined) — must not be treated as "no snapshots":
        // create would then overwrite the persisted list with only the new
        // snapshot.
        if (
          (!existingResult.success && existingResult.code !== 'KEY_NOT_FOUND') ||
          (existingResult.success && existingResult.data === undefined)
        ) {
          const reason = !existingResult.success
            ? `code=${existingResult.code} error=${existingResult.error ?? 'unknown'}`
            : 'success reply carried no data'
          throw new Error(`Failed to read persisted snapshots: ${reason}`)
        }
        // Guard passed: success carries data, or KEY_NOT_FOUND (empty list).
        const existingSnapshots: PersistedSnapshot[] =
          existingResult.success && existingResult.data ? existingResult.data.snapshots : []
        const persistedSnapshot = snapshotToPersisted(newSnapshot, terminals, activeTerminalId)
        const updatedList: PersistedSnapshotList = {
          snapshots: [persistedSnapshot, ...existingSnapshots],
          updatedAt: new Date().toISOString()
        }

        // Over the host's value cap, older output (then older snapshots) goes
        // first; the snapshot just created is never removed.
        const removed = await writeSnapshotList(
          projectId,
          updatedList,
          'Failed to persist snapshot'
        )
        logSnapshotBoundary('create', projectId, 'ok')
        return removed
      })
    } catch (error) {
      // Rollback optimistic update on failure (incl. a rejected read).
      set((state) => ({
        snapshotsByProject: {
          ...state.snapshotsByProject,
          [projectId]: (state.snapshotsByProject[projectId] ?? []).filter(
            (s) => s.id !== newSnapshot.id
          )
        }
      }))
      logSnapshotBoundary(
        'create',
        projectId,
        'failed',
        error instanceof Error ? error.message : String(error)
      )
      throw error
    }
    if (droppedIds.length > 0) {
      set((state) => ({
        snapshotsByProject: {
          ...state.snapshotsByProject,
          [projectId]: (state.snapshotsByProject[projectId] ?? []).filter(
            (s) => !droppedIds.includes(s.id)
          )
        }
      }))
    }

    return newSnapshot
  },

  loadSnapshots: async (projectId: string): Promise<void> => {
    const seq = nextLoadSeq(projectId)
    const epochAtStart = mutationEpochByProject.get(projectId) ?? 0
    set((state) => ({
      loadingByProject: { ...state.loadingByProject, [projectId]: true }
    }))

    const key = PersistenceKeys.snapshots(projectId)
    try {
      const result = await persistenceApi.read<PersistedSnapshotList>(key)

      // A newer load (or a clear) superseded this request: discard its result
      // and leave the loading flag to the newer request.
      if (loadSeqByProject.get(projectId) !== seq) return
      // A local mutation happened while this read was in flight: keep the
      // newer local bucket, but still close this project's loading flag.
      if ((mutationEpochByProject.get(projectId) ?? 0) !== epochAtStart) {
        set((state) => ({
          loadingByProject: { ...state.loadingByProject, [projectId]: false }
        }))
        return
      }

      const snapshots =
        result.success && result.data ? result.data.snapshots.map(persistedToSnapshot) : []
      set((state) => ({
        snapshotsByProject: { ...state.snapshotsByProject, [projectId]: snapshots },
        loadingByProject: { ...state.loadingByProject, [projectId]: false }
      }))
    } catch (error) {
      if (loadSeqByProject.get(projectId) === seq) {
        set((state) => ({
          loadingByProject: { ...state.loadingByProject, [projectId]: false }
        }))
      }
      throw error
    }
  },
  // Story 9: rename mirrors deleteSnapshot's read-modify-write persistence —
  // optimistic local rename, then rewrite the persisted list with the new name
  // (all other fields byte-identical), rolling back if the write fails.
  // CodeRabbit hardening: the read-modify-write is serialized per project;
  // a list that cannot be READ rolls back (previously skipped the write and
  // silently kept the optimistic name); failures get durable logs.
  renameSnapshot: async (id: string, name: string): Promise<void> => {
    const located = findSnapshotInBuckets(get().snapshotsByProject, id)
    if (!located) return
    const { snapshot: snapshotToRename, projectId } = located

    // Update local state first (optimistic), invalidating earlier loads.
    bumpMutationEpoch(projectId)
    set((state) => ({
      snapshotsByProject: {
        ...state.snapshotsByProject,
        [projectId]: (state.snapshotsByProject[projectId] ?? []).map((s) =>
          s.id === id ? { ...s, name } : s
        )
      }
    }))

    let droppedIds: string[] = []
    try {
      droppedIds = await enqueueSnapshotMutation(projectId, async () => {
        const key = PersistenceKeys.snapshots(projectId)
        const existingResult = await persistenceApi.read<PersistedSnapshotList>(key)

        // An unreadable/missing list is an ERROR for a rename: the snapshot
        // exists locally, so the persisted copy must exist too — treating it
        // as "nothing to do" would leave the optimistic name un-persisted
        // (it reverts after reload). Roll back via the catch below.
        if (!existingResult.success || !existingResult.data) {
          const reason =
            !existingResult.success && 'error' in existingResult
              ? String(existingResult.error)
              : 'missing data'
          throw new Error(`snapshot list unreadable for rename: ${reason}`)
        }

        const updatedList: PersistedSnapshotList = {
          snapshots: existingResult.data.snapshots.map((s) => (s.id === id ? { ...s, name } : s)),
          updatedAt: new Date().toISOString()
        }
        const removed = await writeSnapshotList(
          projectId,
          updatedList,
          'Failed to persist snapshot rename'
        )
        logSnapshotBoundary('rename', projectId, 'ok')
        return removed
      })
    } catch (error) {
      // Rollback optimistic update on any failure
      set((state) => ({
        snapshotsByProject: {
          ...state.snapshotsByProject,
          [projectId]: (state.snapshotsByProject[projectId] ?? []).map((s) =>
            s.id === id ? { ...s, name: snapshotToRename.name } : s
          )
        }
      }))
      logSnapshotBoundary(
        'rename',
        projectId,
        'failed',
        error instanceof Error ? error.message : String(error)
      )
      throw error
    }
    if (droppedIds.length > 0) {
      set((state) => ({
        snapshotsByProject: {
          ...state.snapshotsByProject,
          [projectId]: (state.snapshotsByProject[projectId] ?? []).filter(
            (s) => !droppedIds.includes(s.id)
          )
        }
      }))
    }
  },
  deleteSnapshot: async (id: string): Promise<void> => {
    const located = findSnapshotInBuckets(get().snapshotsByProject, id)
    if (!located) return
    const { snapshot: snapshotToDelete, projectId, index: originalIndex } = located

    // Remove from local state optimistically and invalidate earlier loads.
    bumpMutationEpoch(projectId)
    set((state) => ({
      snapshotsByProject: {
        ...state.snapshotsByProject,
        [projectId]: (state.snapshotsByProject[projectId] ?? []).filter((s) => s.id !== id)
      }
    }))

    // Serialized per project so a concurrent rename cannot resurrect this
    // snapshot by rewriting a pre-delete list (CodeRabbit).
    try {
      await enqueueSnapshotMutation(projectId, async () => {
        const key = PersistenceKeys.snapshots(projectId)
        const existingResult = await persistenceApi.read<PersistedSnapshotList>(key)

        // Only a MISSING key is benign (the list is gone — the delete's end
        // state already holds). An operational read failure must NOT skip
        // the write silently: the persisted list may still contain the
        // snapshot (it would reappear on reload) — surface it so the
        // failure log records it and the caller knows the delete is
        // unconfirmed (CodeRabbit: do not treat read failures as empty).
        if (!existingResult.success && existingResult.code !== 'KEY_NOT_FOUND') {
          throw new Error(
            `Failed to read persisted snapshots for delete: ${existingResult.error ?? existingResult.code}`
          )
        }
        // Malformed success without data (CodeRabbit minor): reject rather
        // than silently skipping the write (the list may still contain the
        // snapshot).
        if (existingResult.success && existingResult.data === undefined) {
          throw new Error(
            'Failed to read persisted snapshots for delete: success reply carried no data'
          )
        }
        if (existingResult.success && existingResult.data) {
          const updatedList: PersistedSnapshotList = {
            snapshots: existingResult.data.snapshots.filter((s) => s.id !== id),
            updatedAt: new Date().toISOString()
          }
          await writeSnapshotList(projectId, updatedList, 'Failed to persist snapshot delete')
        }
        logSnapshotBoundary('delete', projectId, 'ok')
      })
    } catch (error) {
      // Rollback the optimistic removal: put the snapshot back at its
      // original position (clamped to the current bucket and skipped if a
      // concurrent operation already restored that id).
      set((state) => {
        const current = state.snapshotsByProject[projectId] ?? []
        if (current.some((s) => s.id === snapshotToDelete.id)) return {}
        const insertAt = Math.min(originalIndex, current.length)
        return {
          snapshotsByProject: {
            ...state.snapshotsByProject,
            [projectId]: [
              ...current.slice(0, insertAt),
              snapshotToDelete,
              ...current.slice(insertAt)
            ]
          }
        }
      })
      logSnapshotBoundary(
        'delete',
        projectId,
        'failed',
        error instanceof Error ? error.message : String(error)
      )
      throw error
    }
  },

  getSnapshot: async (id: string): Promise<PersistedSnapshot | null> => {
    const located = findSnapshotInBuckets(get().snapshotsByProject, id)
    if (!located) return null

    // Read from persistence to get full terminal data
    const key = PersistenceKeys.snapshots(located.projectId)
    const result = await persistenceApi.read<PersistedSnapshotList>(key)

    if (result.success && result.data) {
      return result.data.snapshots.find((s) => s.id === id) || null
    }
    return null
  },

  clearSnapshots: (projectId?: string): void => {
    if (projectId === undefined) {
      loadSeqByProject.clear()
      mutationEpochByProject.clear()
      snapshotMutationQueues.clear()
      set({ snapshotsByProject: {}, loadingByProject: {} })
      return
    }
    nextLoadSeq(projectId)
    set((state) => {
      const snapshotsByProject = { ...state.snapshotsByProject }
      delete snapshotsByProject[projectId]
      const loadingByProject = { ...state.loadingByProject }
      delete loadingByProject[projectId]
      return { snapshotsByProject, loadingByProject }
    })
  }
}))

// Selectors for performance
export function useSnapshots(projectId?: string | null): Snapshot[] {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const bucketId = projectTargetId(projectId === undefined ? activeProjectId : projectId)
  return useSnapshotStore((state) =>
    bucketId ? (state.snapshotsByProject[bucketId] ?? EMPTY_SNAPSHOTS) : EMPTY_SNAPSHOTS
  )
}

export function useSnapshotActions(): Pick<
  SnapshotState,
  | 'createSnapshot'
  | 'loadSnapshots'
  | 'deleteSnapshot'
  | 'renameSnapshot'
  | 'getSnapshot'
  | 'clearSnapshots'
> {
  return useSnapshotStore(
    useShallow((state) => ({
      createSnapshot: state.createSnapshot,
      loadSnapshots: state.loadSnapshots,
      deleteSnapshot: state.deleteSnapshot,
      renameSnapshot: state.renameSnapshot,
      getSnapshot: state.getSnapshot,
      clearSnapshots: state.clearSnapshots
    }))
  )
}

export function useSnapshotLoading(projectId?: string | null): boolean {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const bucketId = projectTargetId(projectId === undefined ? activeProjectId : projectId)
  return useSnapshotStore((state) =>
    bucketId ? (state.loadingByProject[bucketId] ?? false) : false
  )
}
