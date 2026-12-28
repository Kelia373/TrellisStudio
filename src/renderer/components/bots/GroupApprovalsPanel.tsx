/**
 * Group-scoped ACP approval surface for the group workspace main canvas.
 *
 * A host-created group session is not opened as an ordinary chat tab, so the
 * desktop renderer never subscribed to its relay stream. This component
 * subscribes to the active group's live session ids (the existing `subscribe`
 * request also restores requests already waiting on the host), retries a
 * transiently failed subscribe without duplicating successful ones, then
 * renders only pending permissions whose session belongs to this group through
 * the existing PermissionPrompt. The right-panel session replay stays untouched.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react'
import { PermissionPrompt } from '@/components/chat/PermissionPrompt'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { getAcpTransport } from '@/lib/acp-transport'
import { logFrontendError } from '@/lib/log-api'
import { useAcpStore } from '@/stores/acp-store'

const SUBSCRIBE_RETRY_BASE_MS = 250
const SUBSCRIBE_RETRY_MAX_MS = 2_000
const SUBSCRIBE_MAX_RETRIES = 5

function isLiveGroupSession(entry: SessionIndexEntry, groupId: string): boolean {
  return (
    entry.botSessionKind === 'group' &&
    entry.refId === `group:${groupId}` &&
    entry.archivedAt === undefined &&
    entry.status !== 'closed' &&
    entry.status !== 'error'
  )
}

function verifiedOwnerLabel(entry: SessionIndexEntry | undefined): string {
  const slug = entry?.botSlug?.trim()
  return slug ? `@${slug}` : 'Unknown member'
}

export function GroupApprovalsPanel({ groupId }: { groupId: string }): React.JSX.Element | null {
  const sessionIndex = useAcpStore((s) => s.sessionIndex)
  const pendingPermissions = useAcpStore((s) => s.pendingPermissions)
  const sessions = useMemo(
    () => sessionIndex.filter((entry) => isLiveGroupSession(entry, groupId)),
    [sessionIndex, groupId]
  )
  const subscriptionKey = useMemo(
    () => [...new Set(sessions.map((entry) => entry.id))].sort().join('\n'),
    [sessions]
  )
  const activeIdsRef = useRef<Set<string>>(new Set())
  const subscribedRef = useRef<Set<string>>(new Set())
  const inFlightRef = useRef<Set<string>>(new Set())
  const retryAttemptsRef = useRef<Map<string, number>>(new Map())
  const retryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const retrySubscribeRef = useRef<(sessionId: string) => void>(() => undefined)

  // Group sessions are created by the host dispatcher rather than the chat
  // launcher, so nothing else subscribes this renderer to their stream. The
  // existing subscribe request validates the session and attaches its pending
  // permissions; live permission_request events then arrive like a chat's.
  const subscribeSessionOnce = useCallback((sessionId: string) => {
    const transport = getAcpTransport()
    if (!transport.subscribeSession) return
    if (
      subscribedRef.current.has(sessionId) ||
      inFlightRef.current.has(sessionId) ||
      retryTimersRef.current.has(sessionId)
    ) {
      return
    }
    inFlightRef.current.add(sessionId)
    void transport.subscribeSession(sessionId).then(
      () => {
        inFlightRef.current.delete(sessionId)
        if (!activeIdsRef.current.has(sessionId)) return
        subscribedRef.current.add(sessionId)
        retryAttemptsRef.current.delete(sessionId)
      },
      (error) => {
        inFlightRef.current.delete(sessionId)
        if (!activeIdsRef.current.has(sessionId)) return
        void logFrontendError({
          level: 'warn',
          source: 'GroupApprovalsPanel.subscribe',
          message: `Could not subscribe to a group session for approvals: ${
            error instanceof Error ? error.message : String(error)
          }`
        })
        const attempt = (retryAttemptsRef.current.get(sessionId) ?? 0) + 1
        if (attempt > SUBSCRIBE_MAX_RETRIES) return
        retryAttemptsRef.current.set(sessionId, attempt)
        const delay = Math.min(SUBSCRIBE_RETRY_BASE_MS * 2 ** (attempt - 1), SUBSCRIBE_RETRY_MAX_MS)
        const timer = setTimeout(() => {
          retryTimersRef.current.delete(sessionId)
          if (activeIdsRef.current.has(sessionId)) retrySubscribeRef.current(sessionId)
        }, delay)
        retryTimersRef.current.set(sessionId, timer)
      }
    )
  }, [])
  retrySubscribeRef.current = subscribeSessionOnce

  useEffect(() => {
    const ids = subscriptionKey === '' ? [] : subscriptionKey.split('\n')
    const active = new Set(ids)
    activeIdsRef.current = active

    for (const [sessionId, timer] of retryTimersRef.current) {
      if (!active.has(sessionId)) {
        clearTimeout(timer)
        retryTimersRef.current.delete(sessionId)
        retryAttemptsRef.current.delete(sessionId)
      }
    }
    for (const sessionId of [...subscribedRef.current]) {
      if (!active.has(sessionId)) subscribedRef.current.delete(sessionId)
    }
    for (const sessionId of ids) subscribeSessionOnce(sessionId)
  }, [subscriptionKey, subscribeSessionOnce])

  useEffect(
    () => () => {
      activeIdsRef.current = new Set()
      for (const timer of retryTimersRef.current.values()) clearTimeout(timer)
      retryTimersRef.current.clear()
    },
    []
  )

  const approvals = useMemo(() => {
    if (subscriptionKey === '') return []
    const sessionIds = new Set(subscriptionKey.split('\n'))
    return Object.values(pendingPermissions).filter((permission) =>
      sessionIds.has(permission.sessionId)
    )
  }, [pendingPermissions, subscriptionKey])

  if (approvals.length === 0) return null
  const sessionById = new Map(sessions.map((entry) => [entry.id, entry]))

  return (
    <section
      data-testid="group-approvals"
      data-group-id={groupId}
      aria-label="Group approvals"
      className="max-h-72 shrink-0 overflow-y-auto border-b-[0.5px] border-border bg-warning/[0.02] px-4 py-3"
    >
      <div className="flex flex-col gap-2">
        {approvals.map((permission) => {
          const entry = sessionById.get(permission.sessionId)
          const owner = verifiedOwnerLabel(entry)
          const verifiedSlug = entry?.botSlug?.trim() ?? ''
          return (
            <section
              key={permission.requestId}
              aria-label={`Approval for ${owner} in session ${permission.sessionId}`}
              data-testid={`group-approval-${permission.requestId}`}
              data-session-id={permission.sessionId}
              data-bot-slug={verifiedSlug}
            >
              <div className="mb-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1 text-2xs">
                <span
                  data-testid={`group-approval-owner-${permission.requestId}`}
                  className="font-semibold text-foreground"
                >
                  {owner}
                </span>
                <span
                  data-testid={`group-approval-session-${permission.requestId}`}
                  className="font-mono text-muted-foreground break-all"
                >
                  Session {permission.sessionId}
                </span>
              </div>
              <PermissionPrompt permission={permission} embedded={false} />
            </section>
          )
        })}
      </div>
    </section>
  )
}
