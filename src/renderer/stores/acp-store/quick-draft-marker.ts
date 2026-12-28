/**
 * Cross-restart marker for a prepared quick-chat draft.
 *
 * A quick draft must be a real host quick session (the host rejects
 * quick + ephemeral), so it is durable from `session/new`. Until the first
 * send claims it, the draft must stay out of history — including after a
 * crash/restart where the in-memory `ephemeralSessionIds` set is gone. The
 * renderer already owns a durable per-session draft string under
 * `PersistenceKeys.chatDraft(...)`; storing a reserved marker value there uses
 * that existing device-scoped key (no protocol/Rust/storage-shape change) and
 * identifies exactly the unconsumed quick drafts. Real user text under the
 * same key is never overwritten or deleted, and only zero-message quick rows
 * are checked, so sent history or unknown counts can never be hidden.
 */
import { PersistenceKeys } from '@shared/types/persistence.types'
import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { persistenceApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'

/** Reserved value, never a user prompt (starts with a NUL the composer cannot show). */
export const QUICK_DRAFT_MARKER = '\u0000trellis:quick-draft'

const markedQuickDraftIds = new Set<string>()
const unmarkedQuickIds = new Set<string>()
const markerKey = (sessionId: string): string =>
  PersistenceKeys.chatDraft(UNASSIGNED_PROJECT_ID, sessionId)

function warn(action: string, sessionId: string, error: unknown): void {
  void logFrontendError({
    level: 'warn',
    source: 'acp-store.quickDraftMarker',
    message: `${action} failed for quick draft ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
  })
}

type MarkerState = 'marker' | 'absent' | 'occupied' | 'unknown'

async function readMarkerState(sessionId: string): Promise<MarkerState> {
  try {
    const result = await persistenceApi.read<string>(markerKey(sessionId))
    if (result.success) {
      if (result.data === QUICK_DRAFT_MARKER) return 'marker'
      if (result.data === undefined || result.data === null || result.data === '') return 'absent'
      return 'occupied'
    }
    if ((result as { code?: string }).code === 'KEY_NOT_FOUND') return 'absent'
    // Legacy/simple test doubles return bare `{ success: false }` for a missing
    // key; a real store read failure carries an error code (or throws).
    if (!('code' in result) && !('error' in result)) return 'absent'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Persist the marker before the draft is exposed. Returns false on a write
 * failure/exception or when the same key already holds real user text; the
 * caller must then not publish the persistent draft.
 */
export async function markQuickDraftSession(sessionId: string): Promise<boolean> {
  const current = await readMarkerState(sessionId)
  if (current === 'occupied' || current === 'unknown') {
    if (current === 'unknown') warn('mark verify', sessionId, 'marker read failed')
    unmarkedQuickIds.add(sessionId)
    return false
  }
  if (current === 'marker') {
    markedQuickDraftIds.add(sessionId)
    unmarkedQuickIds.delete(sessionId)
    return true
  }
  try {
    const result = await persistenceApi.write<string>(markerKey(sessionId), QUICK_DRAFT_MARKER)
    if (result && result.success === false) {
      warn('mark', sessionId, result.error)
      unmarkedQuickIds.add(sessionId)
      return false
    }
    markedQuickDraftIds.add(sessionId)
    unmarkedQuickIds.delete(sessionId)
    return true
  } catch (error) {
    warn('mark', sessionId, error)
    unmarkedQuickIds.add(sessionId)
    return false
  }
}

/**
 * Drop our marker after the draft is claimed or torn down. Returns true when
 * our marker is gone (or was never there); false when a read/write failure or
 * exception left it uncertain. Real user text under the same key is preserved.
 */
export async function clearQuickDraftSession(sessionId: string): Promise<boolean> {
  const current = await readMarkerState(sessionId)
  if (current === 'absent' || current === 'occupied') {
    markedQuickDraftIds.delete(sessionId)
    unmarkedQuickIds.add(sessionId)
    return true
  }
  if (current === 'unknown') {
    warn('clear verify', sessionId, 'marker read failed')
    return false
  }
  try {
    const result = await persistenceApi.delete(markerKey(sessionId))
    if (result && result.success === false) {
      warn('clear', sessionId, result.error)
      return false
    }
    markedQuickDraftIds.delete(sessionId)
    unmarkedQuickIds.add(sessionId)
    return true
  } catch (error) {
    warn('clear', sessionId, error)
    return false
  }
}

export function isQuickDraftMarkedInMemory(sessionId: string): boolean {
  return markedQuickDraftIds.has(sessionId)
}

async function hasQuickDraftMarker(sessionId: string): Promise<boolean> {
  if (unmarkedQuickIds.has(sessionId)) return false
  const state = await readMarkerState(sessionId)
  if (state === 'marker') {
    markedQuickDraftIds.add(sessionId)
    return true
  }
  if (state !== 'unknown') unmarkedQuickIds.add(sessionId)
  return false
}

/**
 * Filter exact unconsumed quick drafts out of a host index (including after a
 * restart). Only quick rows whose count is explicitly zero are checked; sent
 * rows (or any unknown count) stay visible even if a stale marker survived.
 * Real empty chats carry no marker and stay too.
 */
export async function filterVisibleSessionIndexEntries(
  entries: SessionIndexEntry[]
): Promise<SessionIndexEntry[]> {
  const candidates = entries.filter((entry) => entry.kind === 'quick' && entry.messageCount === 0)
  if (candidates.length === 0) return entries
  const flagged = await Promise.all(candidates.map((entry) => hasQuickDraftMarker(entry.id)))
  const hidden = new Set<string>()
  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i]
    if (entry && flagged[i]) hidden.add(entry.id)
  }
  return hidden.size > 0 ? entries.filter((entry) => !hidden.has(entry.id)) : entries
}

/** Test-only: forget in-memory marker ids to simulate a fresh process. */
export function _resetQuickDraftMarkersForTesting(): void {
  markedQuickDraftIds.clear()
  unmarkedQuickIds.clear()
}
