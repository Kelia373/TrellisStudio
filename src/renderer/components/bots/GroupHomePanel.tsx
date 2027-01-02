/**
 * Group workspace right-panel Home: aggregates items with a matching
 * `groupId` across every member bot and feeds them through the same
 * `BotHomePanelView` cards as single-bot Home. Inline needs_you answers,
 * comments, close actions, peer-mail capsules and read-only replay all work
 * against the item's owning bot.
 */

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  type BotHomeEvent,
  type BotHomeItem,
  type BotHomePanelData,
  BotHomePanelView,
  type BotHomeReplay
} from '@/components/bots/BotHomePanel'
import { Button } from '@/components/ui/button'
import { SIDEBAR_SCROLL_CLASS } from '@/components/ui/panel-styles'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { loadSessionPayload } from '@/lib/acp-history-persistence'
import { type BotHomeItemTaskSession, listItemTaskSessions } from '@/lib/bot-home-threads'
import {
  answerBotItem,
  type BotItem,
  cancelBotItem,
  commentBotItem,
  doneBotItem,
  getBotItem,
  isOwnerNeedsYouItem,
  setBotItemStatus
} from '@/lib/bot-items-api'
import type { BotMail } from '@/lib/bot-mail-api'
import { getBotMailThread, listBotMail } from '@/lib/bot-mail-api'
import {
  acquireItemActionLock,
  itemActionLockKey,
  releaseItemActionLock,
  useItemActionLocks
} from '@/lib/item-action-locks'
import { logFrontendError } from '@/lib/log-api'
import { groupWorkspaceId } from '@/lib/workspace-target'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useHomeNavigation } from './home-navigation'
import { useHomeItemOriginActions } from './use-home-item-origin-actions'

function toHomeItem(
  item: BotItem,
  events?: readonly BotHomeEvent[],
  mails?: readonly BotMail[],
  taskSessionId?: string | null,
  taskSessions?: readonly BotHomeItemTaskSession[]
): BotHomeItem {
  return {
    id: item.id,
    title: item.title,
    detail: item.description,
    status: item.status,
    description: item.description,
    waitingNote: item.waitingNote ?? null,
    pendingAsk: item.pendingAsk ?? null,
    doneMeans: item.doneMeans,
    closedAt: item.closedAt ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    events,
    mails,
    taskSessionId,
    taskSessions,
    botSlug: item.botSlug,
    links: item.links,
    groupId: item.groupId ?? null,
    parentItemId: item.parentItemId ?? null,
    handoffToBotSlug: item.handoffToBotSlug ?? null,
    worktreePath: item.worktreePath ?? null,
    worktreeBranch: item.worktreeBranch ?? null
  }
}

const EMPTY_ITEMS: BotItem[] = []

export function GroupHomePanel({ groupId }: { groupId: string }): React.JSX.Element {
  const admitsWrites = useServerAdmitsRemoteWrites()
  const home = useBotGroupsStore((state) => state.homesByGroup[groupId])
  const refreshHome = useBotGroupsStore((state) => state.refreshHome)
  const homeItems = home?.items
  const items = homeItems ?? EMPTY_ITEMS
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const groupSessions = sessionIndex.filter(
    (entry) => entry.botSessionKind === 'group' && entry.refId === `group:${groupId}`
  )
  const [mails, setMails] = useState<BotMail[]>([])
  const [eventsById, setEventsById] = useState<Record<string, BotHomeEvent[]>>({})
  const [replay, setReplay] = useState<BotHomeReplay | null>(null)
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null)
  const [readyGroupId, setReadyGroupId] = useState<string | null>(null)
  const busyKeys = useItemActionLocks()
  const activeGroupRef = useRef<string | null>(groupId)
  const replayRequestRef = useRef(0)
  const workspaceId = groupWorkspaceId(groupId)
  const itemFocus = useHomeNavigation((state) => state.homeItemRequests[workspaceId])
  const { openGroupSource, openMailSource, openApprovalSource } = useHomeItemOriginActions({
    workspaceId,
    replayRequestRef,
    onMailReplay: setReplay
  })

  useEffect(() => {
    let cancelled = false
    void Promise.resolve(refreshHome(groupId)).finally(() => {
      if (!cancelled) setReadyGroupId(groupId)
    })
    return () => {
      cancelled = true
    }
  }, [groupId, refreshHome])

  useEffect(() => {
    void groupId
    activeGroupRef.current = groupId
    replayRequestRef.current += 1
    setReplay(null)
    setFocusedItemId(null)
    return () => {
      activeGroupRef.current = null
      replayRequestRef.current += 1
    }
  }, [groupId])

  useEffect(() => {
    if (!itemFocus) return
    const current = useHomeNavigation.getState().homeItemRequests[workspaceId]
    if (!current || current.requestId !== itemFocus.requestId) return
    if (readyGroupId !== groupId) return
    const present =
      home !== undefined &&
      home.group.id === groupId &&
      home.items.some((item) => item.id === itemFocus.itemId && item.groupId === groupId)
    useHomeNavigation.getState().clearHomeItem(workspaceId, itemFocus.requestId)
    if (!present) {
      toast.error('Original Home item is no longer available', {
        description: 'The original task is no longer in this group Home.'
      })
      return
    }
    setFocusedItemId(itemFocus.itemId)
  }, [itemFocus, home, readyGroupId, groupId, workspaceId])

  const loadMails = useCallback(async () => {
    const slugs = new Set<string>()
    for (const member of home?.group.members ?? []) slugs.add(member.botSlug)
    for (const item of items) if (item.botSlug) slugs.add(item.botSlug)
    if (slugs.size === 0) {
      startTransition(() => setMails([]))
      return
    }
    const results = await Promise.all([...slugs].map((slug) => listBotMail(slug)))
    const byId = new Map<string, BotMail>()
    for (const result of results) {
      if (!result.ok || !result.data) continue
      for (const mail of result.data) byId.set(mail.id, mail)
    }
    startTransition(() => setMails([...byId.values()]))
  }, [home?.group.members, items])

  useEffect(() => {
    void loadMails()
  }, [loadMails])

  const openMailThread = useCallback(async (mail: BotMail) => {
    replayRequestRef.current += 1
    const requestId = replayRequestRef.current
    const result = await getBotMailThread(mail.fromBotSlug, mail.threadId)
    if (replayRequestRef.current !== requestId) return
    const thread = result.ok ? result.data : undefined
    startTransition(() =>
      setReplay({ kind: 'mail', title: mail.subject, mails: thread?.messages ?? [mail] })
    )
  }, [])

  const openTaskSession = useCallback(async (sessionId: string, title = 'Task session') => {
    replayRequestRef.current += 1
    const requestId = replayRequestRef.current
    setReplay({ kind: 'session', title, messages: [] })
    try {
      const payload = await loadSessionPayload(sessionId)
      if (replayRequestRef.current !== requestId) return
      startTransition(() =>
        setReplay({ kind: 'session', title, messages: payload?.messages ?? [] })
      )
    } catch {
      if (replayRequestRef.current !== requestId) return
      void logFrontendError({
        level: 'warn',
        source: 'GroupHomePanel.openTaskSession',
        message: 'Could not load group session replay'
      })
      toast.error('Could not load the session')
      startTransition(() => setReplay({ kind: 'session', title, messages: [] }))
    }
  }, [])

  const closeReplay = useCallback(() => {
    replayRequestRef.current += 1
    setReplay(null)
  }, [])

  const runItem = useCallback(
    async (
      item: BotHomeItem,
      botSlug: string,
      work: () => Promise<{ ok: boolean; message?: string }>
    ) => {
      const token = acquireItemActionLock(botSlug, item.id)
      if (!token) return
      try {
        const outcome = await work()
        if (!outcome.ok && activeGroupRef.current === groupId) {
          toast.error(outcome.message ?? 'Could not update the item')
        }
        void useBotItemsStore.getState().refresh(botSlug, true)
        await refreshHome(groupId)
      } finally {
        releaseItemActionLock(botSlug, item.id, token)
      }
    },
    [groupId, refreshHome]
  )

  const openDetail = useCallback(async (item: BotHomeItem) => {
    if (!item.botSlug) return
    const detail = await getBotItem(item.botSlug, item.id)
    if (detail.ok && detail.data) {
      startTransition(() =>
        setEventsById((current) => ({
          ...current,
          [item.id]: detail.data?.events ?? []
        }))
      )
    }
  }, [])

  const data = useMemo<BotHomePanelData>(() => {
    const mailsByItem = new Map<string, BotMail[]>()
    for (const mail of mails) {
      if (!mail.itemId) continue
      const bucket = mailsByItem.get(mail.itemId) ?? []
      bucket.push(mail)
      mailsByItem.set(mail.itemId, bucket)
    }
    const view = (item: BotItem): BotHomeItem => {
      const sessions = listItemTaskSessions(sessionIndex, item.botSlug, item.id)
      return toHomeItem(
        item,
        eventsById[item.id],
        mailsByItem.get(item.id),
        sessions[0]?.id ?? null,
        sessions
      )
    }
    return {
      needsYou: items.filter((item) => isOwnerNeedsYouItem(item)).map(view),
      active: items.filter((item) => ['planned', 'in_progress'].includes(item.status)).map(view),
      waiting: items.filter((item) => item.status === 'waiting').map(view),
      closed: items.filter((item) => ['done', 'cancelled'].includes(item.status)).map(view),
      automations: [],
      automationRuns: []
    }
  }, [items, eventsById, mails, sessionIndex])

  const groupSessionsSection =
    groupSessions.length > 0 && !replay ? (
      <section
        className={`${SIDEBAR_SCROLL_CLASS} max-h-40 shrink-0 overflow-y-auto overflow-x-hidden py-2.5 pr-1.5 pl-3`}
      >
        <h2 className="mb-1.5 text-2xs font-medium text-muted-foreground">Group sessions</h2>
        {groupSessions.map((entry) => (
          <Button
            key={entry.id}
            variant="ghost"
            size="xs"
            className="flex w-full justify-start"
            data-testid={`group-session-${entry.id}`}
            data-session-status={
              entry.status === 'error' ? 'failed' : entry.turnActive ? 'running' : entry.status
            }
            onClick={() => void openTaskSession(entry.id, entry.title || 'Group session')}
          >
            <span className="truncate">
              @{entry.botSlug ?? 'bot'} · {entry.title || 'Group session'}
            </span>
            <span className="ml-auto text-muted-foreground">
              {entry.turnActive ? 'Running' : entry.status === 'error' ? 'failed' : entry.status}
            </span>
          </Button>
        ))}
      </section>
    ) : null

  return (
    <div
      data-testid="group-home-panel"
      data-group-id={groupId}
      className="flex h-full min-h-0 flex-col"
    >
      <div className="min-h-0 flex-1">
        <BotHomePanelView
          data={data}
          readOnly={!admitsWrites}
          topSection={groupSessionsSection}
          isItemBusy={(item) =>
            item.botSlug ? busyKeys.has(itemActionLockKey(item.botSlug, item.id)) : false
          }
          focusedItemId={focusedItemId}
          onOpenGroupSource={(item, link) => void openGroupSource(item, link)}
          onOpenMailSource={(item, link) => void openMailSource(item, link)}
          onOpenApprovalSource={(item, link) => void openApprovalSource(item, link)}
          replay={replay}
          showAutomations={false}
          onCloseReplay={closeReplay}
          onOpenMailThread={(mail) => void openMailThread(mail)}
          onOpenTaskSession={(sessionId) => void openTaskSession(sessionId)}
          onAnswer={(item, input) => {
            const botSlug = item.botSlug
            if (!botSlug) return
            void runItem(item, botSlug, () => answerBotItem(botSlug, item.id, input))
          }}
          onComment={(item, body) => {
            const botSlug = item.botSlug
            if (!botSlug) return
            void runItem(item, botSlug, () => commentBotItem(botSlug, item.id, body))
          }}
          onDone={(item) => {
            const botSlug = item.botSlug
            if (!botSlug) return
            void runItem(item, botSlug, () => doneBotItem(botSlug, item.id))
          }}
          onCancel={(item) => {
            const botSlug = item.botSlug
            if (!botSlug) return
            void runItem(item, botSlug, () => cancelBotItem(botSlug, item.id))
          }}
          onSetStatus={(item, status) => {
            const botSlug = item.botSlug
            if (!botSlug) return
            if (status === 'done') {
              void runItem(item, botSlug, () => doneBotItem(botSlug, item.id))
              return
            }
            if (status === 'cancelled') {
              void runItem(item, botSlug, () => cancelBotItem(botSlug, item.id))
              return
            }
            void runItem(item, botSlug, () => setBotItemStatus(botSlug, item.id, { status }))
          }}
          onExpand={(item) => void openDetail(item)}
        />
      </div>
    </div>
  )
}
