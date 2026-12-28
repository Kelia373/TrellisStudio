/**
 * Frontend-only sequence cursor for desktop terminal attach streams.
 *
 * Desktop `terminal_attach` returns the host log cursor `(logEpoch, latestSeq)`
 * after delivering its replay. Live output chunks on the same raw-bytes
 * Channel are one host broadcast batch each, so each received live chunk
 * advances `latestSeq` by one. Remembering that cursor lets a later attach
 * (for example a snapshot-restore retry verifying this renderer's current
 * connection) resume strictly after output already rendered instead of
 * replaying the retained log again.
 *
 * This does not change the wire protocol. Implementations without cursor
 * tracking (web) simply have no entry and callers fall back to full replay.
 */
export interface TerminalAttachCursor {
  lastSeq: number
  logEpoch: string
}

const cursors = new Map<string, TerminalAttachCursor>()

export function rememberTerminalAttachCursor(
  terminalId: string,
  cursor: TerminalAttachCursor
): void {
  cursors.set(terminalId, { lastSeq: cursor.lastSeq, logEpoch: cursor.logEpoch })
}

/** Advance by one host broadcast chunk delivered as live output. */
export function advanceTerminalAttachCursor(terminalId: string): void {
  const current = cursors.get(terminalId)
  if (!current) return
  cursors.set(terminalId, { ...current, lastSeq: current.lastSeq + 1 })
}

export function forgetTerminalAttachCursor(terminalId: string): void {
  cursors.delete(terminalId)
}

export function getTerminalAttachCursor(terminalId: string): TerminalAttachCursor | undefined {
  const current = cursors.get(terminalId)
  return current ? { ...current } : undefined
}

/** @internal Testing only */
export function _resetTerminalAttachCursorsForTesting(): void {
  cursors.clear()
}
