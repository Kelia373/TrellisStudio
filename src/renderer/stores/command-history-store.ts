import { PersistenceKeys } from '@shared/types/persistence.types'
import { create } from 'zustand'
import { persistenceApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import { trimListToCap } from '@/lib/persistence-trim'
import { projectTargetId } from '@/lib/workspace-target'

export interface CommandHistoryEntry {
  id: string
  command: string
  terminalName: string
  terminalId: string
  projectId: string
  timestamp: number
}

/**
 * One terminal session's Arrow Up/Down walk. The cursor lives in this store,
 * keyed by the terminal/session id, so it resets on submit, survives a
 * remount-free re-render and never leaks into another terminal or project.
 */
export interface CommandHistoryRecall {
  projectId: string
  /** The unsent draft before the walk began, given back past the newest match. */
  draft: string
  /** The first line of the draft; history entries must start with it. */
  prefix: string
  /** How far back from the newest match, -1 when on the draft itself. */
  offset: number
}

export interface CommandHistoryRecallResult {
  /** Text to put in the editor, or null when the key is handled with no change. */
  text: string | null
  /** Whether the walk continues from this cursor. */
  active: boolean
}

export interface CommandHistoryState {
  /** Every project's entries, each project's newest first (global aggregate source). */
  entries: CommandHistoryEntry[]
  /** Arrow Up/Down cursors keyed by terminal session id (session scope). */
  recalls: Record<string, CommandHistoryRecall>

  /**
   * Adds one command to its project bucket (project scope): trims, drops blanks
   * and virtual targets, skips a consecutive duplicate and enforces the cap.
   * Returns the new entry, or null when nothing was added.
   */
  addCommand: (entry: Omit<CommandHistoryEntry, 'id'>) => CommandHistoryEntry | null
  /** Clears one project's in-memory list only (see clearProjectHistory for persistence). */
  clearHistory: (projectId: string) => void
  /** Replaces the whole store (test/reset helper). */
  setHistory: (entries: CommandHistoryEntry[]) => void

  /** Writes one project's list through the serialized persistence queue. */
  persistProjectHistory: (projectId: string) => Promise<void>
  /** Reads one project's persisted list, merging early commands and guarding races. */
  loadProjectHistory: (projectId: string) => Promise<void>
  /** Persists an empty list, then clears the project locally once the host accepts it. */
  clearProjectHistory: (projectId: string) => Promise<void>
  /** Accepted submit: records the command, resets its session cursor and persists. */
  recordCommand: (
    command: string,
    terminalName: string,
    terminalId: string,
    projectId: string
  ) => Promise<void>

  /** One Arrow Up (-1) or Down (1) history step for a terminal session. */
  stepRecall: (
    sessionId: string,
    projectId: string | null | undefined,
    history: readonly string[],
    direction: -1 | 1,
    draft: string
  ) => CommandHistoryRecallResult | null
  /** Drops a terminal session's recall cursor (edit, submit or unmount). */
  resetRecall: (sessionId: string) => void
}

export const MAX_HISTORY_ENTRIES = 500

/**
 * Per-project persistence coordination. All reads/writes live here so no hook
 * or component owns a second write path:
 * - `readProjects` records projects whose stored list was read (or cleared), so
 *   commands submitted before the first read wait in memory and merge into the
 *   stored list instead of overwriting it with a partial one.
 * - `inFlightLoads` shares one read per project.
 * - `loadSeqByProject` / `mutationEpochByProject` drop stale reads.
 * - `enqueueProjectWrite` serializes writes per project.
 */
let trackingGeneration = 0
let queueGeneration = 0
const readProjects = new Set<string>()
const inFlightLoads = new Map<string, Promise<void>>()
const loadSeqByProject = new Map<string, number>()
const mutationEpochByProject = new Map<string, number>()
const projectWriteQueues = new Map<string, Promise<void>>()
const pendingWritesByProject = new Map<string, number>()

function resetTracking(): void {
  trackingGeneration += 1
  queueGeneration += 1
  readProjects.clear()
  inFlightLoads.clear()
  loadSeqByProject.clear()
  mutationEpochByProject.clear()
  projectWriteQueues.clear()
  pendingWritesByProject.clear()
}

function nextLoadSeq(projectId: string): number {
  const next = (loadSeqByProject.get(projectId) ?? 0) + 1
  loadSeqByProject.set(projectId, next)
  return next
}

function bumpMutationEpoch(projectId: string): void {
  mutationEpochByProject.set(projectId, (mutationEpochByProject.get(projectId) ?? 0) + 1)
}

function enqueueProjectWrite<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  const generation = queueGeneration
  pendingWritesByProject.set(projectId, (pendingWritesByProject.get(projectId) ?? 0) + 1)
  const tail = projectWriteQueues.get(projectId) ?? Promise.resolve()
  const next = tail.then(run, run)
  projectWriteQueues.set(
    projectId,
    next.then(
      () => undefined,
      () => undefined
    )
  )
  const done = () => {
    if (generation !== queueGeneration) return
    const remaining = (pendingWritesByProject.get(projectId) ?? 1) - 1
    if (remaining > 0) pendingWritesByProject.set(projectId, remaining)
    else pendingWritesByProject.delete(projectId)
  }
  return next.then(
    (value) => {
      done()
      return value
    },
    (error) => {
      done()
      throw error
    }
  )
}

function logHistoryBoundary(
  operation: 'load' | 'persist' | 'clear' | 'record',
  projectId: string,
  outcome: 'ok' | 'waiting' | 'invalid' | 'failed',
  detail?: string
): void {
  void logFrontendError({
    level: outcome === 'failed' || outcome === 'invalid' ? 'error' : 'info',
    source: `command-history-store.${operation}`,
    message: `command history ${operation} ${outcome} project=${projectId}${detail ? ` ${detail}` : ''}`
  })
}

/** Only a real project owns a terminal command-history bucket. */
export function projectHistoryEntries(
  entries: readonly CommandHistoryEntry[],
  projectId: string | null | undefined
): CommandHistoryEntry[] {
  const target = projectTargetId(projectId)
  if (!target) return []
  return entries.filter((entry) => entry.projectId === target)
}

/** Global aggregate view: every project's history, newest first. */
export function allHistoryEntriesNewestFirst(
  entries: readonly CommandHistoryEntry[]
): CommandHistoryEntry[] {
  return [...entries].sort((a, b) => b.timestamp - a.timestamp)
}

function newestWithinCap(projectEntries: CommandHistoryEntry[]): readonly CommandHistoryEntry[] {
  return trimListToCap(projectEntries, (kept) => kept, 'head').items
}

function prependProjectEntry(
  entries: CommandHistoryEntry[],
  entry: CommandHistoryEntry
): CommandHistoryEntry[] | null {
  const own = entries.filter((e) => e.projectId === entry.projectId)
  // Consecutive duplicate: the newest command for this project is the same.
  if (own[0]?.command === entry.command) return null
  const others = entries.filter((e) => e.projectId !== entry.projectId)
  const projectEntries = [entry, ...own].slice(0, MAX_HISTORY_ENTRIES)
  return [...projectEntries, ...others]
}

function mergeLoadedProjectHistory(
  remote: CommandHistoryEntry[],
  early: CommandHistoryEntry[]
): { entries: CommandHistoryEntry[]; changed: boolean } {
  let merged = remote.slice()
  let changed = false
  // Re-admit commands accepted before the stored list was read, oldest first so
  // the newest early command ends on top (same order as `History::loaded`).
  for (const entry of [...early].reverse()) {
    const next = prependProjectEntry(merged, entry)
    if (!next) continue
    merged = next
    changed = true
  }
  return { entries: merged, changed }
}

function sanitizeStoredEntries(data: unknown[], projectId: string): CommandHistoryEntry[] {
  const entries: CommandHistoryEntry[] = []
  for (let index = 0; index < data.length && entries.length < MAX_HISTORY_ENTRIES; index += 1) {
    const raw = data[index]
    if (!raw || typeof raw !== 'object') continue
    const value = raw as Record<string, unknown>
    if (typeof value.command !== 'string' || value.command.trim().length === 0) continue
    const timestamp =
      typeof value.timestamp === 'number' && Number.isFinite(value.timestamp) ? value.timestamp : 0
    const id =
      typeof value.id === 'string' && value.id.length > 0
        ? value.id
        : `stored-${timestamp}-${index}`
    entries.push({
      id,
      command: value.command,
      terminalName: typeof value.terminalName === 'string' ? value.terminalName : '',
      terminalId: typeof value.terminalId === 'string' ? value.terminalId : '',
      // The storage key owns the scope, so a corrupt/mixed entry cannot leak.
      projectId,
      timestamp
    })
  }
  return entries
}

function omitRecall(
  recalls: Record<string, CommandHistoryRecall>,
  sessionId: string
): Record<string, CommandHistoryRecall> {
  const { [sessionId]: _removed, ...rest } = recalls
  return rest
}

function dropProjectRecalls(
  recalls: Record<string, CommandHistoryRecall>,
  projectId: string
): Record<string, CommandHistoryRecall> {
  let changed = false
  const next: Record<string, CommandHistoryRecall> = {}
  for (const [sessionId, recall] of Object.entries(recalls)) {
    if (recall.projectId === projectId) {
      changed = true
      continue
    }
    next[sessionId] = recall
  }
  return changed ? next : recalls
}

export const useCommandHistoryStore = create<CommandHistoryState>((set, get) => ({
  entries: [],
  recalls: {},

  addCommand: (entry) => {
    const command = entry.command.trim()
    const projectId = projectTargetId(entry.projectId)
    if (!command || !projectId) return null
    const newEntry: CommandHistoryEntry = {
      ...entry,
      command,
      projectId,
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
    }
    const next = prependProjectEntry(get().entries, newEntry)
    if (!next) return null
    bumpMutationEpoch(projectId)
    set({ entries: next })
    return newEntry
  },

  clearHistory: (rawProjectId) => {
    const projectId = projectTargetId(rawProjectId)
    if (!projectId) return
    bumpMutationEpoch(projectId)
    nextLoadSeq(projectId)
    set((state) => ({
      entries: state.entries.filter((entry) => entry.projectId !== projectId),
      recalls: dropProjectRecalls(state.recalls, projectId)
    }))
  },

  setHistory: (entries) => {
    resetTracking()
    set({ entries, recalls: {} })
  },

  persistProjectHistory: async (rawProjectId) => {
    const projectId = projectTargetId(rawProjectId)
    if (!projectId) return
    await enqueueProjectWrite(projectId, async () => {
      const projectEntries = projectHistoryEntries(get().entries, projectId)
      const payload = newestWithinCap(projectEntries)
      try {
        const result = await persistenceApi.write(
          PersistenceKeys.commandHistory(projectId),
          payload
        )
        if (!result.success) {
          throw new Error(result.error ?? 'persistence write failed')
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'unknown error'
        logHistoryBoundary('persist', projectId, 'failed', `error=${detail}`)
        throw error instanceof Error ? error : new Error(detail)
      }
    })
  },

  loadProjectHistory: (rawProjectId) => {
    const projectId = projectTargetId(rawProjectId)
    if (!projectId) return Promise.resolve()
    const existing = inFlightLoads.get(projectId)
    if (existing) return existing

    const generation = trackingGeneration
    const seq = nextLoadSeq(projectId)
    const startedEpoch = mutationEpochByProject.get(projectId) ?? 0

    let run: Promise<void>
    run = (async () => {
      let remote: CommandHistoryEntry[] | null = null
      try {
        const result = await persistenceApi.read<CommandHistoryEntry[]>(
          PersistenceKeys.commandHistory(projectId)
        )
        if (generation !== trackingGeneration || seq !== loadSeqByProject.get(projectId)) return
        if (!result.success) {
          if (result.code === 'KEY_NOT_FOUND') {
            remote = []
          } else {
            logHistoryBoundary('load', projectId, 'failed', `code=${result.code ?? 'unknown'}`)
            return
          }
        } else if (!Array.isArray(result.data)) {
          logHistoryBoundary('load', projectId, 'invalid', 'reason=missing-or-not-array')
          return
        } else {
          remote = sanitizeStoredEntries(result.data, projectId)
        }
      } catch (error) {
        if (generation !== trackingGeneration) return
        const detail = error instanceof Error ? error.message : 'unknown error'
        logHistoryBoundary('load', projectId, 'failed', `error=${detail}`)
        return
      }

      if (generation !== trackingGeneration || seq !== loadSeqByProject.get(projectId)) return
      const state = get()
      const others = state.entries.filter((entry) => entry.projectId !== projectId)

      if (!readProjects.has(projectId)) {
        const early = state.entries.filter((entry) => entry.projectId === projectId)
        const { entries: merged, changed } = mergeLoadedProjectHistory(remote, early)
        readProjects.add(projectId)
        set({ entries: [...merged, ...others] })
        if (changed) {
          try {
            await get().persistProjectHistory(projectId)
          } catch {
            // persistProjectHistory already logged the failure.
          }
        }
        return
      }

      // A reload must not replace commands added while it was in flight.
      const currentEpoch = mutationEpochByProject.get(projectId) ?? 0
      if (currentEpoch !== startedEpoch || (pendingWritesByProject.get(projectId) ?? 0) > 0) {
        return
      }
      set({ entries: [...remote, ...others] })
    })().finally(() => {
      if (inFlightLoads.get(projectId) === run) inFlightLoads.delete(projectId)
    })
    inFlightLoads.set(projectId, run)
    return run
  },

  clearProjectHistory: async (rawProjectId) => {
    const projectId = projectTargetId(rawProjectId)
    if (!projectId) return
    nextLoadSeq(projectId)
    const existingIds = new Set(
      projectHistoryEntries(get().entries, projectId).map((entry) => entry.id)
    )
    await enqueueProjectWrite(projectId, async () => {
      try {
        const result = await persistenceApi.write(PersistenceKeys.commandHistory(projectId), [])
        if (!result.success) {
          throw new Error(result.error ?? 'persistence write failed')
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'unknown error'
        logHistoryBoundary('clear', projectId, 'failed', `error=${detail}`)
        throw error instanceof Error ? error : new Error(detail)
      }
      const state = get()
      const remaining = state.entries.filter(
        (entry) => entry.projectId !== projectId || !existingIds.has(entry.id)
      )
      bumpMutationEpoch(projectId)
      readProjects.add(projectId)
      set({
        entries: remaining,
        recalls: dropProjectRecalls(state.recalls, projectId)
      })
      if (remaining.some((entry) => entry.projectId === projectId)) {
        // A command accepted while the clear was in flight stays after it.
        void get()
          .persistProjectHistory(projectId)
          .catch(() => undefined)
      }
    })
  },

  recordCommand: async (command, terminalName, terminalId, rawProjectId) => {
    if (terminalId) get().resetRecall(terminalId)
    const projectId = projectTargetId(rawProjectId)
    if (!projectId) return
    const added = get().addCommand({
      command,
      terminalName,
      terminalId,
      projectId,
      timestamp: Date.now()
    })
    if (!added) return
    if (!readProjects.has(projectId)) {
      // Wait for the first read so a partial list cannot overwrite the stored one.
      logHistoryBoundary('record', projectId, 'waiting', 'reason=history-not-read')
      return
    }
    await get().persistProjectHistory(projectId)
  },

  stepRecall: (sessionId, rawProjectId, history, direction, draft) => {
    const projectId = projectTargetId(rawProjectId) ?? ''
    const stored = get().recalls[sessionId]
    if (stored && stored.projectId !== projectId) {
      set((state) => ({ recalls: omitRecall(state.recalls, sessionId) }))
    }
    const current = stored && stored.projectId === projectId ? stored : undefined
    if (!current && direction === 1) return null
    const session: CommandHistoryRecall = current ?? {
      projectId,
      draft,
      prefix: draft.split('\n')[0] ?? '',
      offset: -1
    }
    const matches = history.filter((entry) => entry.startsWith(session.prefix))
    const offset = session.offset - direction
    if (offset >= matches.length) {
      return { text: null, active: Boolean(current) }
    }
    if (offset < 0) {
      if (current) set((state) => ({ recalls: omitRecall(state.recalls, sessionId) }))
      return { text: session.draft, active: false }
    }
    set((state) => ({
      recalls: { ...state.recalls, [sessionId]: { ...session, offset } }
    }))
    return { text: matches[matches.length - 1 - offset] ?? null, active: true }
  },

  resetRecall: (sessionId) => {
    if (!get().recalls[sessionId]) return
    set((state) => ({ recalls: omitRecall(state.recalls, sessionId) }))
  }
}))

/** Full test reset: clears entries, cursors and persistence coordination state. */
export function resetCommandHistoryStore(): void {
  resetTracking()
  useCommandHistoryStore.setState({ entries: [], recalls: {} })
}
