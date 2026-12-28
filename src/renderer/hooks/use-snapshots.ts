import { useCallback, useEffect, useRef } from 'react'
import { terminalApi } from '@/lib/api'
import { passThroughProjectEnv } from '@/lib/env-parser'
import { logFrontendError } from '@/lib/log-api'
import { forgetTerminalAttachCursor, getTerminalAttachCursor } from '@/lib/terminal-attach-cursor'
import { projectTargetId } from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useSnapshotActions } from '@/stores/snapshot-store'
import { useTerminalStore } from '@/stores/terminal-store'
import type { Snapshot } from '@/types/project'
import { extractScrollback, getTerminalModes } from '@/utils/terminal-registry'
import type { PreservedTerminalEntry } from '../../shared/types/ipc.types'
import type { PersistedSnapshot, PersistedTerminal } from '../../shared/types/persistence.types'
import { DEFAULT_SCROLLBACK_LIMIT } from '../../shared/types/persistence.types'

// Hook to load snapshots when project changes. The optional explicit target
// wins over the project store; bot/group/empty targets are ignored.
export function useSnapshotLoader(projectId?: string | null): void {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const target = projectTargetId(projectId === undefined ? activeProjectId : projectId)
  const { loadSnapshots } = useSnapshotActions()

  useEffect(() => {
    if (target) {
      loadSnapshots(target)
    }
  }, [target, loadSnapshots])
}

// Hook to create a snapshot of current workspace
export function useCreateSnapshot(
  projectId?: string | null
): (name: string, description?: string) => Promise<Snapshot> {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const target = projectTargetId(projectId === undefined ? activeProjectId : projectId)
  const terminals = useTerminalStore((state) => state.terminals)
  const activeTerminalId = useTerminalStore((state) => state.activeTerminalId)
  const { createSnapshot } = useSnapshotActions()

  return useCallback(
    async (name: string, description?: string): Promise<Snapshot> => {
      if (!target) {
        throw new Error('No active project')
      }

      // Get terminals for the active project
      const projectTerminals = terminals.filter((t) => t.projectId === target)

      // Use a reasonable limit for snapshots (1/10th of default to save space)
      const snapshotScrollbackLimit = Math.min(1000, DEFAULT_SCROLLBACK_LIMIT / 10)

      // Serialize terminals for persistence
      const persistedTerminals: PersistedTerminal[] = projectTerminals.map((terminal) => {
        // xterm instances live in the registry keyed by PTY id (spawn binds a
        // different store id than the host PTY id), so fall back to the store
        // id only for records that never received a PTY id.
        const registryId = terminal.ptyId ?? terminal.id
        const scrollback = extractScrollback(registryId, snapshotScrollbackLimit) ?? []
        const modes = getTerminalModes(registryId)

        return {
          id: terminal.id,
          name: terminal.name,
          shell: terminal.shell,
          cwd: terminal.cwd,
          scrollback,
          ...(terminal.transcript ? { transcript: terminal.transcript } : {}),
          ...(modes ? { modes } : {})
        }
      })

      return createSnapshot(name, description, target, persistedTerminals, activeTerminalId || null)
    },
    [target, terminals, activeTerminalId, createSnapshot]
  )
}

// Hook to restore workspace from a snapshot
export function useRestoreSnapshot(
  projectId?: string | null
): (snapshotId: string) => Promise<void> {
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const target = projectTargetId(projectId === undefined ? activeProjectId : projectId)
  const { getSnapshot } = useSnapshotActions()
  // Preserved PTYs whose preflight attachment succeeded in this hook instance.
  // A failed restore retry reuses that single live forwarder instead of
  // attaching again and replaying the retained output a second time.
  const livePreservedAttachmentsRef = useRef(new Map<string, { projectId: string }>())
  // Tracks the latest effective target so an in-flight snapshot fetch cannot
  // be committed after the user switched projects or left the hook.
  const currentTargetRef = useRef<string | null>(target)
  currentTargetRef.current = target
  useEffect(() => {
    currentTargetRef.current = target
    return () => {
      currentTargetRef.current = null
    }
  }, [target])

  return useCallback(
    async (snapshotId: string): Promise<void> => {
      if (!target) {
        throw new Error('No active project')
      }

      // Get full snapshot data from persistence
      const snapshot = await getSnapshot(snapshotId)
      if (!snapshot) {
        throw new Error('Snapshot not found')
      }
      if (snapshot.projectId !== target || currentTargetRef.current !== target) {
        throw restoreFailure(
          'Snapshot restore was stopped because the snapshot does not belong to the current project.'
        )
      }

      // Restore terminals from snapshot
      await restoreFromSnapshot(target, snapshot, livePreservedAttachmentsRef.current)
    },
    [target, getSnapshot]
  )
}

// Hook to rename a snapshot (Story 9: optimistic store update + persistence)
export function useRenameSnapshot(): (snapshotId: string, name: string) => Promise<void> {
  const { renameSnapshot } = useSnapshotActions()

  return useCallback(
    async (snapshotId: string, name: string): Promise<void> => {
      await renameSnapshot(snapshotId, name)
    },
    [renameSnapshot]
  )
}

function normalizeRestorePath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized || '/'
}

function snapshotShellMatches(candidate: string, expected: string): boolean {
  if (candidate === expected) return true
  const bare = (shell: string): string =>
    (shell.split(/[\\/]/).pop() ?? shell).replace(/\.exe$/i, '')
  return bare(candidate) === bare(expected)
}

function isDescendantSnapshotCwd(cwd: string, ancestor: string): boolean {
  const candidate = normalizeRestorePath(cwd)
  const parent = normalizeRestorePath(ancestor)
  if (!candidate || !parent || candidate === parent) return false
  const caseInsensitive = /^[A-Za-z]:\//.test(candidate) && /^[A-Za-z]:\//.test(parent)
  const comparableCandidate = caseInsensitive ? candidate.toLowerCase() : candidate
  const comparableParent = caseInsensitive ? parent.toLowerCase() : parent
  if (comparableParent === '/') {
    return comparableCandidate.startsWith('/') && comparableCandidate.length > 1
  }
  return comparableCandidate.startsWith(`${comparableParent}/`)
}

interface PreservedMatchPlan {
  matches: Map<number, PreservedTerminalEntry>
  /** Snapshot terminals with plausible preserved candidates but no safe unique match. */
  ambiguousSnapshotIndices: Set<number>
  /** PTYs that cleanup must never kill (cross-project, live attachment, ambiguous candidates). */
  protectedPtyIds: Set<string>
}

type SnapshotLocalTerminal = { id: string; ptyId?: string }
type SnapshotCandidate = { entry: PreservedTerminalEntry; valid: boolean }

/**
 * Plan snapshot -> preserved-PTY matches without guessing.
 *
 * 1. Reliable identity first: a snapshot terminal id matching the current
 *    local project terminal id (or a preserved id directly) selects only that
 *    terminal's PTY, even when metadata is identical or list order is swapped.
 * 2. Otherwise only a symmetric (bidirectional) unique match with sufficient
 *    information is allowed: shell and non-empty cwd on both sides, and the
 *    preserved entry must be the only candidate for the snapshot terminal
 *    while no other snapshot terminal can claim it.
 * 3. Missing cwd or multiple plausible candidates make the snapshot terminal
 *    ambiguous: no attach, no kill, and no replacement spawn (which would
 *    duplicate a live/background process).
 * 4. Cross-project local records are excluded before matching; live-attached
 *    preserved entries are protected from kill but may still be matched using
 *    their shared claim (host semantics: issue_shared joins the same PTY).
 */
function planPreservedSnapshotMatches(
  snapshot: PersistedSnapshot,
  preservedById: Map<string, PreservedTerminalEntry>,
  existingProjectTerminals: readonly SnapshotLocalTerminal[],
  otherProjectPtyIds: ReadonlySet<string>
): PreservedMatchPlan {
  const matches = new Map<number, PreservedTerminalEntry>()
  const ambiguousSnapshotIndices = new Set<number>()
  const protectedPtyIds = new Set<string>(otherProjectPtyIds)
  for (const entry of preservedById.values()) {
    if (entry.hasLiveAttachment) protectedPtyIds.add(entry.id)
  }

  // Preserved PTYs referenced by another project's local record never match
  // this project's snapshot and are protected from cleanup.
  const matchablePool = new Map<string, PreservedTerminalEntry>()
  for (const [id, entry] of preservedById) {
    if (!otherProjectPtyIds.has(id)) matchablePool.set(id, entry)
  }

  const localById = new Map(existingProjectTerminals.map((terminal) => [terminal.id, terminal]))
  const identityResolved = new Set<number>()
  const reliableTargets = new Map<number, string>()
  for (let index = 0; index < snapshot.terminals.length; index++) {
    const persistedTerminal = snapshot.terminals[index]
    const local = localById.get(persistedTerminal.id)
    if (local) {
      // The local record is the authoritative identity; it must not fall back
      // to metadata matching some other preserved PTY when its own is gone.
      identityResolved.add(index)
      if (local.ptyId) {
        reliableTargets.set(index, local.ptyId)
      } else if (
        preservedById.has(persistedTerminal.id) &&
        !otherProjectPtyIds.has(persistedTerminal.id)
      ) {
        reliableTargets.set(index, persistedTerminal.id)
      }
      continue
    }
    if (preservedById.has(persistedTerminal.id) && !otherProjectPtyIds.has(persistedTerminal.id)) {
      identityResolved.add(index)
      reliableTargets.set(index, persistedTerminal.id)
    }
  }

  const reliableByTarget = new Map<string, number[]>()
  for (const [index, ptyId] of reliableTargets) {
    if (!matchablePool.has(ptyId)) continue
    const indices = reliableByTarget.get(ptyId) ?? []
    indices.push(index)
    reliableByTarget.set(ptyId, indices)
  }
  const consumedEntryIds = new Set<string>()
  for (const [ptyId, indices] of reliableByTarget) {
    if (indices.length !== 1) {
      for (const index of indices) ambiguousSnapshotIndices.add(index)
      protectedPtyIds.add(ptyId)
      continue
    }
    const index = indices[0]
    const entry = matchablePool.get(ptyId)!
    if (!entry.claim) {
      // The host still has this process but no usable credential: leave it
      // alone and do not start a duplicate shell for the snapshot slot.
      ambiguousSnapshotIndices.add(index)
      protectedPtyIds.add(ptyId)
      continue
    }
    matches.set(index, entry)
    consumedEntryIds.add(ptyId)
  }

  const candidateByIndex = new Map<number, Map<string, SnapshotCandidate>>()
  const incomingIndicesByEntry = new Map<string, Set<number>>()
  for (let index = 0; index < snapshot.terminals.length; index++) {
    if (matches.has(index) || identityResolved.has(index)) continue
    const persistedTerminal = snapshot.terminals[index]
    const candidates = new Map<string, SnapshotCandidate>()
    for (const [entryId, entry] of matchablePool) {
      if (consumedEntryIds.has(entryId)) continue
      if (!persistedTerminal.shell || !entry.shell) continue
      if (!snapshotShellMatches(entry.shell, persistedTerminal.shell)) continue

      const persistedCwd =
        typeof persistedTerminal.cwd === 'string' && persistedTerminal.cwd.trim()
          ? persistedTerminal.cwd
          : undefined
      const entryCwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd : undefined
      if (!persistedCwd || !entryCwd) {
        // Shell matches but directory information is insufficient: this is a
        // plausible candidate that prevents a safe unique match.
        candidates.set(entryId, { entry, valid: false })
        continue
      }
      const sameCwd = normalizeRestorePath(entryCwd) === normalizeRestorePath(persistedCwd)
      if (!sameCwd && !isDescendantSnapshotCwd(persistedCwd, entryCwd)) continue
      candidates.set(entryId, { entry, valid: Boolean(entry.claim) })
    }
    if (candidates.size === 0) continue
    candidateByIndex.set(index, candidates)
    for (const entryId of candidates.keys()) {
      const incoming = incomingIndicesByEntry.get(entryId) ?? new Set<number>()
      incoming.add(index)
      incomingIndicesByEntry.set(entryId, incoming)
    }
  }

  for (const [index, candidates] of candidateByIndex) {
    if (candidates.size !== 1) {
      ambiguousSnapshotIndices.add(index)
      for (const entryId of candidates.keys()) protectedPtyIds.add(entryId)
      continue
    }
    const [entryId, candidate] = candidates.entries().next().value as [string, SnapshotCandidate]
    const incoming = incomingIndicesByEntry.get(entryId)
    if (candidate.valid && incoming?.size === 1) {
      matches.set(index, candidate.entry)
      consumedEntryIds.add(entryId)
    } else {
      ambiguousSnapshotIndices.add(index)
      protectedPtyIds.add(entryId)
    }
  }

  return { matches, ambiguousSnapshotIndices, protectedPtyIds }
}

function restoreFailure(reason: string): Error {
  return new Error(`${reason} Your current terminals were left unchanged. Try again.`)
}

/** Enumerate preserved PTYs as a preflight: failure is never treated as an empty list. */
async function listPreservedForRestore(projectId: string): Promise<PreservedTerminalEntry[]> {
  if (typeof terminalApi.listPreserved !== 'function') {
    throw restoreFailure('Preserved terminal listing is unavailable; restore was not started.')
  }
  let result: Awaited<ReturnType<typeof terminalApi.listPreserved>>
  try {
    result = await terminalApi.listPreserved(projectId)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw restoreFailure(
      `Failed to inspect preserved terminals before restore${detail ? `: ${detail}` : ''}.`
    )
  }
  if (!result?.success) {
    const detail = result ? [result.code, result.error].filter(Boolean).join(': ') : ''
    throw restoreFailure(
      `Failed to inspect preserved terminals before restore${detail ? ` (${detail})` : ''}.`
    )
  }
  if (!Array.isArray(result.data)) {
    throw restoreFailure(
      'Failed to inspect preserved terminals before restore (invalid host response).'
    )
  }
  return result.data
}

/**
 * Restore terminals from a persisted snapshot.
 *
 * Prefers verified reattachment to matching host-preserved PTYs (no duplicate
 * shell). All checks that can fail (preserved listing, ambiguous matches,
 * attaching known preserved PTYs, creating fresh PTYs) are staged BEFORE any
 * destructive kill/close, so a failure leaves the current workspace intact and
 * the restore can be retried. Existing local project records are the replacement
 * scope: only their superseded PTYs may be killed, and only when not reused,
 * protected by a live attachment, owned by another project, or part of an
 * ambiguous match. Preserved background PTYs outside this replacement scope are
 * never killed just because they are unmatched.
 */
/**
 * A nonzero cursor with no log epoch asks the host to reset the terminal and
 * replay the retained log from the start. Snapshot restore preflight attaches
 * before closing old terminals, so resetting first prevents a matching live
 * terminal from being appended twice; a retry then reuses the same forwarder.
 */
const SNAPSHOT_RESTORE_REPLAY_RESET_CURSOR = 1

async function restoreFromSnapshot(
  projectId: string,
  snapshot: PersistedSnapshot,
  livePreservedAttachments: Map<string, { projectId: string }>
): Promise<void> {
  // Defense in depth: never let a snapshot owned by another project touch this
  // project's terminals, even if a caller skipped the hook-level check.
  if (snapshot.projectId !== projectId) {
    throw restoreFailure(
      'Snapshot restore was stopped because the snapshot does not belong to the current project.'
    )
  }
  const terminalStore = useTerminalStore.getState()
  const projectStore = useProjectStore.getState()
  const project = projectStore.projects.find((p) => p.id === projectId)

  // Resolve project env vars for spawn
  const { env, hasProjectEnv } = passThroughProjectEnv(project?.envVars)

  // Preflight 1: enumerate preserved PTYs. A thrown error or failed reply must
  // abort before kill/close/spawn rather than acting like a real empty list.
  const preservedEntries = await listPreservedForRestore(projectId)
  const preservedById = new Map<string, PreservedTerminalEntry>()
  for (const entry of preservedEntries) preservedById.set(entry.id, entry)

  // Forget tracked attachments this project no longer lists (terminal exited).
  for (const [ptyId, tracked] of livePreservedAttachments) {
    if (tracked.projectId === projectId && !preservedById.has(ptyId)) {
      livePreservedAttachments.delete(ptyId)
      forgetTerminalAttachCursor(ptyId)
    }
  }

  const existingTerminals = terminalStore.terminals.filter((t) => t.projectId === projectId)
  const otherProjectPtyIds = new Set(
    terminalStore.terminals
      .filter((t) => t.projectId !== projectId && t.ptyId)
      .map((t) => t.ptyId as string)
  )
  const plan = planPreservedSnapshotMatches(
    snapshot,
    preservedById,
    existingTerminals,
    otherProjectPtyIds
  )

  // Preflight 2: ambiguity must not silently drop snapshot entries or mutate
  // the current workspace.
  if (plan.ambiguousSnapshotIndices.size > 0) {
    const names = Array.from(plan.ambiguousSnapshotIndices)
      .map((index) => snapshot.terminals[index]?.name || `Terminal ${index + 1}`)
      .join(', ')
    throw restoreFailure(
      `Snapshot restore was stopped because preserved terminal matches are ambiguous (${names}).`
    )
  }

  const preservedMatches = plan.matches
  const reusedPtyIds = new Set(Array.from(preservedMatches.values(), (entry) => entry.id))

  const killPtyIds = new Set<string>()
  for (const terminal of existingTerminals) {
    if (
      terminal.ptyId &&
      !reusedPtyIds.has(terminal.ptyId) &&
      !plan.protectedPtyIds.has(terminal.ptyId)
    ) {
      killPtyIds.add(terminal.ptyId)
    }
  }

  type StagedRestoreTerminal = { kind: 'attached' | 'spawned'; ptyId: string; claim?: string }
  const staged = new Map<number, StagedRestoreTerminal>()

  // Preflight 3: attach all matched preserved PTYs before touching old
  // terminals. A failure must not fall back to spawning a duplicate shell.
  // A previous failed attempt in this hook may still own a live desktop
  // forwarder, while `hasLiveAttachment` can also be true only because another
  // connection is attached. Always verify THIS connection with a fresh attach:
  // when a tracked cursor exists, resume strictly after output already
  // rendered (no retained-log replay); otherwise reset and replay once.
  for (let index = 0; index < snapshot.terminals.length; index++) {
    const preservedMatch = preservedMatches.get(index)
    if (!preservedMatch) continue
    if (!preservedMatch.claim || typeof terminalApi.attach !== 'function') {
      throw restoreFailure('Could not reconnect to a known preserved terminal.')
    }
    const trackedAttachment = livePreservedAttachments.get(preservedMatch.id)
    const resumeCursor =
      trackedAttachment?.projectId === projectId
        ? getTerminalAttachCursor(preservedMatch.id)
        : undefined
    let attachResult: Awaited<ReturnType<typeof terminalApi.attach>> | undefined
    try {
      attachResult = resumeCursor
        ? await terminalApi.attach(
            preservedMatch.id,
            preservedMatch.claim,
            resumeCursor.lastSeq,
            resumeCursor.logEpoch
          )
        : await terminalApi.attach(
            preservedMatch.id,
            preservedMatch.claim,
            SNAPSHOT_RESTORE_REPLAY_RESET_CURSOR
          )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw restoreFailure(
        `Could not reconnect to a known preserved terminal${detail ? `: ${detail}` : ''}.`
      )
    }
    if (!attachResult?.success) {
      const detail = attachResult
        ? [attachResult.code, attachResult.error].filter(Boolean).join(': ')
        : 'no response'
      throw restoreFailure(
        `Could not reconnect to a known preserved terminal${detail ? ` (${detail})` : ''}.`
      )
    }
    livePreservedAttachments.set(preservedMatch.id, { projectId })
    staged.set(index, {
      kind: 'attached',
      ptyId: preservedMatch.id,
      claim: preservedMatch.claim
    })
  }

  // Preflight 4: create fresh PTYs for unmatched snapshot entries before any
  // destructive step. On failure clean up only the PTYs created in this pass.
  const stagedSpawnedPtyIds: string[] = []
  type StagedCleanupFailure = { ptyId: string; detail: string }
  const formatCleanupFailures = (failures: StagedCleanupFailure[]): string => {
    if (failures.length === 0) return ''
    const detail = failures
      .map(({ ptyId, detail: reason }) => `${ptyId}${reason ? ` (${reason})` : ''}`)
      .join('; ')
    return ` Cleanup failed for ${failures.length} newly created terminal${
      failures.length === 1 ? '' : 's'
    }: ${detail}. Those terminals were not added to the workspace; retry or close them manually.`
  }
  const rollbackStagedSpawns = async (): Promise<StagedCleanupFailure[]> => {
    const failures: StagedCleanupFailure[] = []
    for (const ptyId of stagedSpawnedPtyIds) {
      try {
        const killResult = await terminalApi.kill(ptyId)
        if (!killResult?.success) {
          const detail = killResult
            ? [killResult.code, killResult.error].filter(Boolean).join(': ')
            : 'no response'
          failures.push({ ptyId, detail })
          void logFrontendError({
            level: 'warn',
            source: 'use-snapshots.rollbackStagedSpawns',
            message: `Could not clean up staged terminal ${ptyId}${detail ? `: ${detail}` : ''}`
          })
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        failures.push({ ptyId, detail })
        void logFrontendError({
          level: 'warn',
          source: 'use-snapshots.rollbackStagedSpawns',
          message: `Could not clean up staged terminal ${ptyId}: ${detail}`
        })
      }
    }
    return failures
  }

  for (let index = 0; index < snapshot.terminals.length; index++) {
    if (staged.has(index)) continue
    const persistedTerminal = snapshot.terminals[index]
    const shell = persistedTerminal.shell as
      | 'powershell'
      | 'cmd'
      | 'bash'
      | 'zsh'
      | 'fish'
      | undefined
    let spawnResult: Awaited<ReturnType<typeof terminalApi.spawn>>
    try {
      spawnResult = await terminalApi.spawn({
        projectId,
        shell,
        cwd: persistedTerminal.cwd,
        ...(hasProjectEnv ? { env } : {})
      })
    } catch (error) {
      const cleanupFailures = await rollbackStagedSpawns()
      const detail = error instanceof Error ? error.message : String(error)
      throw restoreFailure(
        `Could not create a terminal for the snapshot${detail ? `: ${detail}` : ''}.${formatCleanupFailures(cleanupFailures)}`
      )
    }
    if (!spawnResult?.success || !spawnResult.data) {
      const cleanupFailures = await rollbackStagedSpawns()
      const detail =
        spawnResult && !spawnResult.success
          ? [spawnResult.code, spawnResult.error].filter(Boolean).join(': ')
          : 'no terminal returned'
      throw restoreFailure(
        `Could not create a terminal for the snapshot${detail ? ` (${detail})` : ''}.${formatCleanupFailures(cleanupFailures)}`
      )
    }
    stagedSpawnedPtyIds.push(spawnResult.data.id)
    staged.set(index, {
      kind: 'spawned',
      ptyId: spawnResult.data.id,
      claim: spawnResult.data.claim
    })
  }

  if (staged.size !== snapshot.terminals.length) {
    const cleanupFailures = await rollbackStagedSpawns()
    throw restoreFailure(
      `Snapshot restore preflight did not stage every terminal.${formatCleanupFailures(cleanupFailures)}`
    )
  }

  // Commit: only now terminate unprotected superseded project PTYs and close
  // their old store records. Background preserved PTYs are not touched. A
  // failed/thrown kill keeps that terminal's record recoverable and aborts the
  // completion instead of silently closing a still-running terminal.
  const failedKillPtyIds = new Map<string, string>()
  for (const ptyId of killPtyIds) {
    try {
      const killResult = await terminalApi.kill(ptyId)
      if (!killResult?.success) {
        const detail = killResult
          ? [killResult.code, killResult.error].filter(Boolean).join(': ')
          : 'no response'
        failedKillPtyIds.set(ptyId, detail)
        void logFrontendError({
          level: 'warn',
          source: 'use-snapshots.restoreCommit',
          message: `Could not stop terminal ${ptyId}${detail ? `: ${detail}` : ''}`
        })
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      failedKillPtyIds.set(ptyId, detail)
      void logFrontendError({
        level: 'warn',
        source: 'use-snapshots.restoreCommit',
        message: `Could not stop terminal ${ptyId}: ${detail}`
      })
    }
  }

  if (failedKillPtyIds.size > 0) {
    const cleanupFailures = await rollbackStagedSpawns()
    const failedLabels = Array.from(failedKillPtyIds.entries()).map(([ptyId, detail]) => {
      const terminal = existingTerminals.find((candidate) => candidate.ptyId === ptyId)
      const label = terminal?.name ? `${terminal.name} (${ptyId})` : ptyId
      return detail ? `${label}: ${detail}` : label
    })
    const stoppedPtyIds = new Set(
      Array.from(killPtyIds).filter((ptyId) => !failedKillPtyIds.has(ptyId))
    )
    for (const terminal of existingTerminals) {
      // Only records with an explicit successful kill are closed. Failed,
      // unattempted, reused, protected, and PTY-less records must remain as
      // recoverable entries because no new record is bound on this abort path.
      if (!terminal.ptyId || !stoppedPtyIds.has(terminal.ptyId)) continue
      terminalStore.closeTerminal(terminal.id, projectId)
    }
    const someStopped = killPtyIds.size > failedKillPtyIds.size
    throw new Error(
      `Partial failure: could not stop ${
        failedLabels.join(', ') || `${failedKillPtyIds.size} terminal(s)`
      }. Snapshot restore was not completed; ${
        someStopped ? 'terminals that stopped were closed, and ' : ''
      }still-running terminals were kept so you can retry or close them manually.${formatCleanupFailures(cleanupFailures)}`
    )
  }

  // A reused live PTY that was detached already captured its replay into the
  // old record's transcript. Carry that content to the replacement record when
  // this retry reused the forwarder instead of attaching (and replaying) again.
  const inheritedAttachedTranscripts = new Map<string, string>()
  for (const stagedTerminal of staged.values()) {
    if (stagedTerminal.kind !== 'attached') continue
    const oldTerminal = existingTerminals.find(
      (terminal) => terminal.ptyId === stagedTerminal.ptyId
    )
    if (oldTerminal && (oldTerminal.rendererAttachmentCount ?? 0) === 0 && oldTerminal.transcript) {
      inheritedAttachedTranscripts.set(stagedTerminal.ptyId, oldTerminal.transcript)
    }
  }

  for (const terminal of existingTerminals) {
    terminalStore.closeTerminal(terminal.id, projectId)
  }

  // Create terminals from staged results and track the active one.
  let activeCreatedId: string | null = null
  let firstCreatedId: string | null = null

  for (let index = 0; index < snapshot.terminals.length; index++) {
    const persistedTerminal = snapshot.terminals[index]
    const stagedTerminal = staged.get(index)!
    const shell = persistedTerminal.shell as
      | 'powershell'
      | 'cmd'
      | 'bash'
      | 'zsh'
      | 'fish'
      | undefined

    let created: ReturnType<typeof terminalStore.addTerminal>
    if (stagedTerminal.kind === 'attached') {
      // The live attach replay owns the terminal content; do not replay the
      // persisted scrollback/transcript a second time. A reused preflight
      // forwarder may have accumulated detached output in the old record.
      const inheritedTranscript = inheritedAttachedTranscripts.get(stagedTerminal.ptyId)
      created = inheritedTranscript
        ? terminalStore.addTerminal(
            persistedTerminal.name,
            projectId,
            shell,
            persistedTerminal.cwd,
            undefined,
            { transcript: inheritedTranscript }
          )
        : terminalStore.addTerminal(persistedTerminal.name, projectId, shell, persistedTerminal.cwd)
    } else {
      const addOptions =
        persistedTerminal.transcript || persistedTerminal.modes
          ? {
              ...(persistedTerminal.transcript ? { transcript: persistedTerminal.transcript } : {}),
              ...(persistedTerminal.modes ? { pendingModes: persistedTerminal.modes } : {})
            }
          : undefined
      created = addOptions
        ? terminalStore.addTerminal(
            persistedTerminal.name,
            projectId,
            shell,
            persistedTerminal.cwd,
            persistedTerminal.scrollback,
            addOptions
          )
        : terminalStore.addTerminal(
            persistedTerminal.name,
            projectId,
            shell,
            persistedTerminal.cwd,
            persistedTerminal.scrollback
          )
    }

    terminalStore.setTerminalPtyId(created.id, stagedTerminal.ptyId)
    // CAP-3: the attach/spawn lease is captured in-memory only (never persisted).
    if (stagedTerminal.claim) {
      terminalStore.setTerminalClaim(stagedTerminal.ptyId, stagedTerminal.claim)
    }

    if (!firstCreatedId) {
      firstCreatedId = created.id
    }

    // Track the terminal that should be active
    if (persistedTerminal.id === snapshot.activeTerminalId) {
      activeCreatedId = created.id
    }
  }

  // Set active terminal - use tracked ID from creation
  if (activeCreatedId) {
    terminalStore.selectTerminal(activeCreatedId)
  } else if (firstCreatedId) {
    // Fallback to first created if no active terminal in snapshot
    terminalStore.selectTerminal(firstCreatedId)
  }
}

// Re-export for convenience
export { useSnapshotActions, useSnapshotLoading, useSnapshots } from '@/stores/snapshot-store'
