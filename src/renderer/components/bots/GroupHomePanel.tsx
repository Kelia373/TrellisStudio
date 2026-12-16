/**
 * Group workspace right-panel Home: aggregates items with a matching
 * `groupId` across every member bot and feeds them through the same
 * `BotHomePanelView` cards as single-bot Home. Inline needs_you answers,
 * comments, close actions, peer-mail capsules and read-only replay all work
 * against the item's owning bot.
 */

import { startTransition, useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  type BotHomeEvent,
  type BotHomeItem,
  type BotHomePanelData,
  BotHomePanelView,
  type BotHomeReplay
} from '@/components/bots/BotHomePanel'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { loadSessionPayload } from '@/lib/acp-history-persistence'
import {
  answerBotItem,
  type BotItem,
  cancelBotItem,
  commentBotItem,
  doneBotItem,
  getBotItem
} from '@/lib/bot-items-api'
import type { BotMail } from '@/lib/bot-mail-api'
import { getBotMailThread, listBotMail } from '@/lib/bot-mail-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'

function toHomeItem(
  item: BotItem,
  events?: readonly BotHomeEvent[],
  mails?: readonly BotMail[],
  taskSessionId?: string | null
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
    events,
    mails,
    taskSessionId,
    botSlug: item.botSlug,
    worktreePath: item.worktreePath ?? null,
    worktreeBranch: item.worktreeBranch ?? null
  }
}

const EMPTY_ITEMS: BotItem[] = []

export function GroupHomePanel({ groupId }: { groupId: string }): React.JSX.Element {
  const home = useBotGroupsStore((state) => state.homesByGroup[groupId])
  const refreshHome = useBotGroupsStore((state) => state.refreshHome)
  const homeItems = home?.items
  const items = homeItems ?? EMPTY_ITEMS
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const [mails, setMails] = useState<BotMail[]>([])
  const [eventsById, setEventsById] = useState<Record<string, BotHomeEvent[]>>({})
  const [replay, setReplay] = useState<BotHomeReplay | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void refreshHome(groupId)
  }, [groupId, refreshHome])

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
    const result = await getBotMailThread(mail.fromBotSlug, mail.threadId)
    const thread = result.ok ? result.data : undefined
    startTransition(() =>
      setReplay({ kind: 'mail', title: mail.subject, mails: thread?.messages ?? [mail] })
    )
  }, [])

  const openTaskSession = useCallback(async (sessionId: string) => {
    setReplay({ kind: 'session', title: 'Task session', messages: [] })
    try {
      const payload = await loadSessionPayload(sessionId)
      startTransition(() =>
        setReplay({ kind: 'session', title: 'Task session', messages: payload?.messages ?? [] })
      )
    } catch {
      startTransition(() => setReplay({ kind: 'session', title: 'Task session', messages: [] }))
    }
  }, [])

  const run = useCallback(
    async (work: () => Promise<{ ok: boolean; message?: string }>, botSlug?: string) => {
      setBusy(true)
      try {
        const outcome = await work()
        if (!outcome.ok) toast.error(outcome.message ?? 'Could not update the item')
        if (botSlug) void useBotItemsStore.getState().refresh(botSlug, true)
        await refreshHome(groupId)
      } finally {
        setBusy(false)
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
    const taskByItem = new Map<string, string>()
    for (const entry of sessionIndex as readonly SessionIndexEntry[]) {
      if (entry.botSessionKind !== 'task' || !entry.refId?.startsWith('item:')) continue
      const itemId = entry.refId.slice(5)
      const current = taskByItem.get(itemId)
      if (current) continue
      taskByItem.set(itemId, entry.id)
    }
    const view = (item: BotItem): BotHomeItem =>
      toHomeItem(
        item,
        eventsById[item.id],
        mailsByItem.get(item.id),
        taskByItem.get(item.id) ?? null
      )
    return {
      needsYou: items.filter((item) => item.status === 'needs_you').map(view),
      active: items
        .filter((item) => ['planned', 'in_progress', 'waiting'].includes(item.status))
        .map(view),
      closed: items.filter((item) => ['done', 'cancelled'].includes(item.status)).map(view),
      automations: [],
      automationRuns: []
    }
  }, [items, eventsById, mails, sessionIndex])

  return (
    <div data-testid="group-home-panel" data-group-id={groupId} className="h-full min-h-0">
      <BotHomePanelView
        data={data}
        busy={busy}
        replay={replay}
        showAutomations={false}
        onCloseReplay={() => setReplay(null)}
        onOpenMailThread={(mail) => void openMailThread(mail)}
        onOpenTaskSession={(sessionId) => void openTaskSession(sessionId)}
        onAnswer={(item, input) =>
          item.botSlug
            ? void run(() => answerBotItem(item.botSlug ?? '', item.id, input), item.botSlug)
            : undefined
        }
        onComment={(item, body) =>
          item.botSlug
            ? void run(() => commentBotItem(item.botSlug ?? '', item.id, body), item.botSlug)
            : undefined
        }
        onDone={(item) =>
          item.botSlug
            ? void run(() => doneBotItem(item.botSlug ?? '', item.id), item.botSlug)
            : undefined
        }
        onCancel={(item) =>
          item.botSlug
            ? void run(() => cancelBotItem(item.botSlug ?? '', item.id), item.botSlug)
            : undefined
        }
        onExpand={(item) => void openDetail(item)}
      />
    </div>
  )
}
