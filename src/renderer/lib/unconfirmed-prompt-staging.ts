/**
 * Unconfirmed prompt recovery staging (degraded, memory-only implementation).
 *
 * The approved temporary retention is capped at 10 minutes from the first
 * staging write. Device-store persistence (`persistenceApi`) has no TTL and a
 * record written there can outlive an app exit/crash until the next startup
 * cleanup — that would not guarantee the 10-minute upper bound. This module
 * therefore deliberately has NO durable device-store write: it holds only the
 * unconfirmed text and necessary ids in process memory, so app exit/crash
 * removes everything immediately (zero retained plaintext) and every live
 * entry expires within exactly 10 minutes from first staging.
 *
 * Retries/re-staging of the same turn never extend the deadline. Matching
 * receipt, explicit abandon, or session deletion clears only the matching
 * project/session/turn/agent scope; late writes cannot resurrect a cleared
 * entry. No attachments, display blocks, credentials or logs are stored here;
 * at most optional display-only text (never non-text blocks), and no automatic
 * resend is provided (unknown prompt recovery only).
 */

import { logFrontendError } from '@/lib/log-api'

export const UNCONFIRMED_PROMPT_TTL_MS = 10 * 60_000
/** Bound matching the host's prompt text limit; oversized prompts are not staged. */
export const MAX_UNCONFIRMED_PROMPT_TEXT_CHARS = 8_000

export interface UnconfirmedPromptIds {
  projectId: string
  sessionId: string
  turnId: string
  /** Original agent that received the prompt; resend must still match it. */
  agentId: string
}

export interface StagedUnconfirmedPrompt extends UnconfirmedPromptIds {
  /** Original text byte-for-byte (leading/trailing whitespace preserved). */
  text: string
  /**
   * Optional display-only text when wire and display differ (handoff handoff
   * summary wire vs draft display, token retries). Absent means display == wire;
   * empty string means the original send had no display override.
   */
  displayText?: string
  createdAt: number
  expiresAt: number
}

export interface StageUnconfirmedPromptInput extends UnconfirmedPromptIds {
  text: string
  displayText?: string
}

export interface RecoverableUnknownPrompt extends StagedUnconfirmedPrompt {
  /** Restored records are always unknown: the caller only shows a manual prompt, never resends. */
  outcomeUnknown: true
}

export type StagedPromptExpiryListener = (ids: UnconfirmedPromptIds) => void

function recordKey(projectId: string, sessionId: string, turnId: string, agentId: string): string {
  return `${projectId}\u0000${sessionId}\u0000${turnId}\u0000${agentId}`
}

function turnKey(projectId: string, sessionId: string, turnId: string): string {
  return `${projectId}\u0000${sessionId}\u0000${turnId}`
}

function sessionKey(projectId: string, sessionId: string): string {
  return `${projectId}\u0000${sessionId}`
}

export class UnconfirmedPromptStager {
  private readonly records = new Map<string, StagedUnconfirmedPrompt>()
  /** Cleared turn/session ids that a late write must not resurrect. */
  private readonly clearedTurns = new Map<string, number>()
  private readonly clearedSessions = new Map<string, number>()
  private readonly clearedSessionIds = new Map<string, number>()
  /** Expiry notifications carry identifiers only — never the text reference. */
  private readonly expiryListeners = new Set<StagedPromptExpiryListener>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly now: () => number

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now())
  }

  /** Stage one unconfirmed prompt. Existing unexpired entry keeps its original deadline. */
  stage(input: StageUnconfirmedPromptInput, now = this.now()): boolean {
    this.sweep(now)
    if (!input.projectId || !input.sessionId || !input.turnId || !input.agentId) return false
    // Whitespace-only is empty, but the stored/resend text is never trimmed.
    if (!input.text.trim() || input.text.length > MAX_UNCONFIRMED_PROMPT_TEXT_CHARS) return false
    if (
      input.displayText !== undefined &&
      input.displayText.length > MAX_UNCONFIRMED_PROMPT_TEXT_CHARS
    ) {
      return false
    }
    const key = recordKey(input.projectId, input.sessionId, input.turnId, input.agentId)
    const existing = this.records.get(key)
    if (existing && existing.expiresAt > now) {
      this.scheduleTimer(now)
      return true
    }
    const clearedUntil =
      this.clearedTurns.get(turnKey(input.projectId, input.sessionId, input.turnId)) ??
      this.clearedSessions.get(sessionKey(input.projectId, input.sessionId)) ??
      this.clearedSessionIds.get(input.sessionId)
    if (clearedUntil !== undefined && clearedUntil > now) return false
    this.records.set(key, {
      projectId: input.projectId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      agentId: input.agentId,
      text: input.text,
      ...(input.displayText !== undefined ? { displayText: input.displayText } : {}),
      createdAt: now,
      expiresAt: now + UNCONFIRMED_PROMPT_TTL_MS
    })
    this.scheduleTimer(now)
    return true
  }

  get(ids: UnconfirmedPromptIds, now = this.now()): StagedUnconfirmedPrompt | undefined {
    this.sweep(now)
    const record = this.records.get(
      recordKey(ids.projectId, ids.sessionId, ids.turnId, ids.agentId)
    )
    return record && record.expiresAt > now ? record : undefined
  }

  listForSession(
    projectId: string,
    sessionId: string,
    now = this.now()
  ): StagedUnconfirmedPrompt[] {
    this.sweep(now)
    return Array.from(this.records.values()).filter(
      (record) =>
        record.projectId === projectId && record.sessionId === sessionId && record.expiresAt > now
    )
  }

  /** Subscribe to expiry notifications (identifiers only, no text reference). */
  subscribeExpiry(listener: StagedPromptExpiryListener): () => void {
    this.expiryListeners.add(listener)
    return () => {
      this.expiryListeners.delete(listener)
    }
  }

  /** Drop every expired entry immediately; called on startup/wake and by timers. */
  sweep(now = this.now()): number {
    const expired: UnconfirmedPromptIds[] = []
    for (const [key, record] of this.records) {
      if (now >= record.expiresAt) {
        this.records.delete(key)
        // Expired ids stay tombstoned for the same window so a late retry write
        // cannot resurrect content whose 10-minute window has passed.
        this.clearedTurns.set(
          turnKey(record.projectId, record.sessionId, record.turnId),
          now + UNCONFIRMED_PROMPT_TTL_MS
        )
        // Copy identifiers only: listeners must never retain the text reference.
        expired.push({
          projectId: record.projectId,
          sessionId: record.sessionId,
          turnId: record.turnId,
          agentId: record.agentId
        })
      }
    }
    for (const [key, until] of this.clearedTurns) {
      if (now >= until) this.clearedTurns.delete(key)
    }
    for (const [key, until] of this.clearedSessions) {
      if (now >= until) this.clearedSessions.delete(key)
    }
    for (const [key, until] of this.clearedSessionIds) {
      if (now >= until) this.clearedSessionIds.delete(key)
    }
    this.scheduleTimer(now)
    for (const ids of expired) {
      for (const listener of Array.from(this.expiryListeners)) {
        try {
          listener(ids)
        } catch (error) {
          void logFrontendError({
            level: 'warn',
            source: 'unconfirmed-prompt-staging.expiry',
            message: `Unconfirmed prompt expiry listener failed: ${
              error instanceof Error ? error.message : String(error)
            }`
          })
        }
      }
    }
    return expired.length
  }

  /** A matching receipt/terminator clears only that project/session/turn/agent. */
  clearForReceipt(ids: UnconfirmedPromptIds, now = this.now()): boolean {
    const existed = this.records.delete(
      recordKey(ids.projectId, ids.sessionId, ids.turnId, ids.agentId)
    )
    // A late retry write after the receipt must not resurrect the record (for
    // any agent variant of the same turn).
    this.clearedTurns.set(
      turnKey(ids.projectId, ids.sessionId, ids.turnId),
      now + UNCONFIRMED_PROMPT_TTL_MS
    )
    this.scheduleTimer(now)
    return existed
  }

  /** Explicit abandon/Stop clears that turn (all agent variants), with late-write guard. */
  clearForAbandon(ids: UnconfirmedPromptIds, now = this.now()): boolean {
    const prefix = `${turnKey(ids.projectId, ids.sessionId, ids.turnId)}\u0000`
    let removed = false
    for (const key of Array.from(this.records.keys())) {
      if (key.startsWith(prefix)) {
        this.records.delete(key)
        removed = true
      }
    }
    this.clearedTurns.set(
      turnKey(ids.projectId, ids.sessionId, ids.turnId),
      now + UNCONFIRMED_PROMPT_TTL_MS
    )
    this.scheduleTimer(now)
    return removed
  }

  /** Deleting/removing a session clears every staged turn for it. */
  clearForSession(projectId: string, sessionId: string, now = this.now()): number {
    const prefix = `${sessionKey(projectId, sessionId)}\u0000`
    let removed = 0
    for (const key of Array.from(this.records.keys())) {
      if (key.startsWith(prefix)) {
        this.records.delete(key)
        removed += 1
      }
    }
    this.clearedSessions.set(sessionKey(projectId, sessionId), now + UNCONFIRMED_PROMPT_TTL_MS)
    this.scheduleTimer(now)
    return removed
  }

  /** Session deletion invoked with only its id (all projects). */
  clearForSessionId(sessionId: string, now = this.now()): number {
    let removed = 0
    for (const [key, record] of Array.from(this.records)) {
      if (record.sessionId === sessionId) {
        this.records.delete(key)
        removed += 1
      }
    }
    this.clearedSessionIds.set(sessionId, now + UNCONFIRMED_PROMPT_TTL_MS)
    this.scheduleTimer(now)
    return removed
  }

  /**
   * Histories already containing `turn:<turnId>` (accepted prompt echo/payload)
   * clear the corresponding staged entry and are never surfaced for recovery.
   */
  recoverableAgainstHistory(
    projectId: string,
    sessionId: string,
    historyMessages: readonly { id?: string; role?: string }[],
    now = this.now()
  ): RecoverableUnknownPrompt[] {
    this.sweep(now)
    const historyTurnIds = new Set<string>()
    for (const message of historyMessages) {
      if (typeof message.id === 'string' && message.id.startsWith('turn:')) {
        historyTurnIds.add(message.id.slice('turn:'.length))
      }
    }
    const recoverable: RecoverableUnknownPrompt[] = []
    for (const record of this.listForSession(projectId, sessionId, now)) {
      if (historyTurnIds.has(record.turnId)) {
        this.clearForReceipt(record, now)
        continue
      }
      recoverable.push({ ...record, outcomeUnknown: true })
    }
    return recoverable
  }

  dispose(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  /** Test seam: forget every entry, tombstone and timer (subscribers stay attached). */
  __resetForTesting(): void {
    this.dispose()
    this.records.clear()
    this.clearedTurns.clear()
    this.clearedSessions.clear()
    this.clearedSessionIds.clear()
  }

  private scheduleTimer(now: number): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    let earliest = Infinity
    for (const record of this.records.values()) {
      if (record.expiresAt < earliest) earliest = record.expiresAt
    }
    for (const until of this.clearedTurns.values()) {
      if (until < earliest) earliest = until
    }
    for (const until of this.clearedSessions.values()) {
      if (until < earliest) earliest = until
    }
    for (const until of this.clearedSessionIds.values()) {
      if (until < earliest) earliest = until
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.max(0, earliest - now)
    this.timer = setTimeout(() => {
      this.timer = null
      this.sweep(this.now())
    }, delay)
  }
}

export const unconfirmedPromptStager = new UnconfirmedPromptStager()

/**
 * Startup/wake prune hooks: expired entries are removed before any recovery
 * read. The stager is memory-only, so a fresh process already starts empty;
 * these listeners still prune entries that expire while the app was suspended.
 */
export function attachUnconfirmedPromptWakeSweeper(
  stager: UnconfirmedPromptStager = unconfirmedPromptStager,
  options?: { onPowerResume?: (callback: () => void) => () => void }
): () => void {
  const sweep = (): void => {
    stager.sweep()
  }
  // Startup/sweep runs before any recovery read can see an expired entry.
  stager.sweep()
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', sweep)
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', sweep)
    window.addEventListener('pageshow', sweep)
  }
  let offPowerResume: (() => void) | undefined
  try {
    offPowerResume = options?.onPowerResume?.(sweep)
  } catch {
    // Non-Tauri surfaces may not expose a power-resume callback.
  }
  return () => {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', sweep)
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', sweep)
      window.removeEventListener('pageshow', sweep)
    }
    offPowerResume?.()
  }
}

/**
 * Boundary log helper for callers that refuse/drop a staging attempt (failed
 * validation/oversize). Never accepts prompt text — identifiers/counts only.
 */
export function logUnconfirmedPromptStagingSkipped(source: string, reason: string): void {
  void logFrontendError({
    level: 'warn',
    source,
    message: `Unconfirmed prompt staging skipped (${reason})`
  })
}
