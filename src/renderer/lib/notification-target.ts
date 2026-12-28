/**
 * Stable identifiers carried by Windows desktop notifications so a click can
 * be resolved against the renderer's live stores instead of a send-time
 * snapshot.
 */
export type NotificationTarget =
  | { kind: 'chat'; sessionId: string }
  | { kind: 'terminal'; terminalId: string }

export interface NotificationClickedPayload {
  target: NotificationTarget
}

function nonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Parse an untrusted Tauri event / invoke payload; unknown shapes are rejected. */
export function parseNotificationTarget(raw: unknown): NotificationTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.kind === 'chat' && nonEmptyId(record.sessionId)) {
    return { kind: 'chat', sessionId: record.sessionId }
  }
  if (record.kind === 'terminal' && nonEmptyId(record.terminalId)) {
    return { kind: 'terminal', terminalId: record.terminalId }
  }
  return null
}

export function notificationTargetKey(target: NotificationTarget): string {
  return target.kind === 'chat' ? `chat:${target.sessionId}` : `terminal:${target.terminalId}`
}
