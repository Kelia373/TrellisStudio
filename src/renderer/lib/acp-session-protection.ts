/**
 * Pure ACP session protection rules (Item #269).
 *
 * A background chat may only be cold-suspended when it is idle and has durable
 * history to lazy-load on return. Anything the user or an agent is still
 * waiting on (running/replaying turns, queued prompts, pending approvals /
 * questions / elicitations / installs / browser consents, running subagents
 * or background commands, pending prompt reconciliation, launch handoff and
 * prewarm claims, history restores and resyncs) pins the session warm.
 */

import type { AcpState } from '@/stores/acp-store/types'
import { sessionTurnBusy } from '@/stores/prompt-queue-orchestration'

const LAUNCH_PLACEHOLDER_PREFIX = 'launch-'

function hasPendingForSession(record: unknown, sessionId: string): boolean {
  if (!record || typeof record !== 'object') return false
  return Object.values(record as Record<string, { sessionId?: string }>).some(
    (item) => item?.sessionId === sessionId
  )
}

/** True while this session must stay mounted and its live snapshot retained. */
export function isAcpSessionProtected(state: AcpState, sessionId: string): boolean {
  if (!sessionId) return false
  const safe = state as Partial<AcpState>
  if (safe.launchingSessionIds?.[sessionId]) return true
  if (
    sessionId.startsWith(LAUNCH_PLACEHOLDER_PREFIX) &&
    !safe.sessionIndex?.some((entry) => entry.id === sessionId)
  ) {
    return true
  }
  if (safe.openingHistoryIds?.[sessionId]) return true
  if (safe.restoringChatIds?.[sessionId]) return true
  if (safe.reloadingChatIds?.[sessionId]) return true
  if (safe.resyncingSessions?.[sessionId]) return true
  if (safe.degradedRecoverySessions?.[sessionId]) return true
  if (safe.promptCommandStates?.[sessionId]) return true
  if (Object.values(safe.preparedSessions ?? {}).includes(sessionId)) return true
  if ((safe.promptQueues?.[sessionId]?.length ?? 0) > 0) return true
  if (hasPendingForSession(safe.pendingPermissions, sessionId)) return true
  if (hasPendingForSession(safe.pendingQuestions, sessionId)) return true
  if (hasPendingForSession(safe.pendingElicitations, sessionId)) return true
  if (hasPendingForSession(safe.pendingMcpInstalls, sessionId)) return true
  if (hasPendingForSession(safe.pendingBrowserConsents, sessionId)) return true
  const session = safe.sessions?.[sessionId]
  if (!session) return false
  if (session.status === 'initializing') return true
  if (session.replaying) return true
  if (sessionTurnBusy(session)) return true
  if (session.backgroundCommands?.commands?.some((command) => command.state === 'running')) {
    return true
  }
  const calls = safe.toolCalls?.[sessionId]
  if (
    calls?.some(
      (call) =>
        call.subagent?.activity === 'running' || call.subagent?.activity === 'requires_action'
    )
  ) {
    return true
  }
  return false
}

let cachedRefs: unknown[] = []
let cachedSignature = ''

function signatureRefs(state: AcpState): unknown[] {
  return [
    state.sessions,
    state.toolCalls,
    state.launchingSessionIds,
    state.openingHistoryIds,
    state.restoringChatIds,
    state.reloadingChatIds,
    state.resyncingSessions,
    state.degradedRecoverySessions,
    state.promptCommandStates,
    state.preparedSessions,
    state.promptQueues,
    state.pendingPermissions,
    state.pendingQuestions,
    state.pendingElicitations,
    state.pendingMcpInstalls,
    state.pendingBrowserConsents,
    state.sessionIndex
  ]
}

/**
 * Stable comma-separated signature of every protected session id. Used by
 * workspace/panel tier selectors as a primitive subscription value so streams
 * that do not change protection never re-render the host.
 */
export function protectedAcpSessionSignature(state: AcpState): string {
  const refs = signatureRefs(state)
  if (refs.length === cachedRefs.length && refs.every((ref, i) => ref === cachedRefs[i])) {
    return cachedSignature
  }
  const candidates = new Set<string>()
  const safe = state as Partial<AcpState>
  for (const id of Object.keys(safe.launchingSessionIds ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.openingHistoryIds ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.restoringChatIds ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.reloadingChatIds ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.resyncingSessions ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.degradedRecoverySessions ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.promptCommandStates ?? {})) candidates.add(id)
  for (const id of Object.values(safe.preparedSessions ?? {})) candidates.add(id)
  for (const [id, queue] of Object.entries(safe.promptQueues ?? {})) {
    if (queue && queue.length > 0) candidates.add(id)
  }
  const collectPending = (record: unknown): void => {
    if (!record || typeof record !== 'object') return
    for (const item of Object.values(record as Record<string, { sessionId?: string }>)) {
      if (item?.sessionId) candidates.add(item.sessionId)
    }
  }
  collectPending(safe.pendingPermissions)
  collectPending(safe.pendingQuestions)
  collectPending(safe.pendingElicitations)
  collectPending(safe.pendingMcpInstalls)
  collectPending(safe.pendingBrowserConsents)
  for (const id of Object.keys(safe.sessions ?? {})) candidates.add(id)
  for (const id of Object.keys(safe.toolCalls ?? {})) candidates.add(id)
  const protectedIds = [...candidates].filter((id) => isAcpSessionProtected(state, id)).sort()
  cachedRefs = refs
  cachedSignature = protectedIds.join(',')
  return cachedSignature
}

/** Parse a protected-session signature into ids. */
export function parseSessionSignature(signature: string): Set<string> {
  if (!signature) return new Set()
  return new Set(signature.split(',').filter(Boolean))
}

/** Test-only: clear the memoized signature. */
export function _resetProtectedAcpSessionSignatureForTesting(): void {
  cachedRefs = []
  cachedSignature = ''
}
