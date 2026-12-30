/**
 * Per-session active binding host facade (Item 221/222/238).
 *
 * The Rust host (`session_active_bindings.json`) is the single source of truth.
 * The renderer keeps no independent localStorage mirror: an absent host record
 * is authoritative (never resurrected from cache), and a failed host write is
 * reported as a failure instead of being masked by a local "success".
 */

import { logFrontendError } from '@/lib/log-api'
import {
  getSessionActiveBinding,
  type SessionActiveBinding,
  setSessionActiveBinding
} from '@/lib/model-pools-api'

const SOURCE = 'session-active-binding'

/** Read the session's binding from the host. `ok:false` means host unavailable. */
export async function loadSessionActiveBinding(sessionId: string): Promise<{
  ok: boolean
  binding: SessionActiveBinding | null
}> {
  if (!sessionId.trim()) return { ok: true, binding: null }
  const outcome = await getSessionActiveBinding(sessionId)
  if (!outcome.ok) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Could not read the active binding for ${sessionId}: ${outcome.code ?? 'error'} ${outcome.message ?? ''}`
    })
    return { ok: false, binding: null }
  }
  return { ok: true, binding: outcome.data ?? null }
}

/** Persist a session's own binding on the host. Returns false when it failed. */
export async function persistSessionActiveBinding(
  sessionId: string,
  binding: SessionActiveBinding
): Promise<boolean> {
  if (!sessionId.trim()) return false
  const outcome = await setSessionActiveBinding(sessionId, binding)
  if (!outcome.ok) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `Could not persist the active binding for ${sessionId}: ${outcome.code ?? 'error'} ${outcome.message ?? ''}`
    })
    return false
  }
  return true
}
