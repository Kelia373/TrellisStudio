/**
 * Bot workspace right-panel Home: clean two-section layout —
 * Top: Items (list + dedicated Orca-grade Item Detail subview)
 * Bottom: Automations (bot-bound scheduled/event automations & attention runs).
 */

import type { Automation, AutomationRun } from '@shared/types/automation.types'
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BotSidePanelShell } from '@/components/bots/BotSidePanelShell'
import { RUNNING_STATUS_COLOR_CLASS } from '@/components/chat/activity-row/ActivityStatusRow'
import {
  CalendarClock,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock,
  ListChecks
} from '@/components/icons'
import { SidePanelHeader } from '@/components/shell/SidePanelHeader'
import { Button } from '@/components/ui/button'
import { CollapseExpandMotion } from '@/components/ui/collapse-expand-motion'
import { FOCUS_RING_CLASS, SIDEBAR_SCROLL_CLASS } from '@/components/ui/panel-styles'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import {
  createBotAutomation,
  listAutomationRuns,
  listBotAutomations,
  onAutomationChanged,
  runAutomationNow,
  setAutomationEnabled
} from '@/lib/automation-api'
import {
  type BotHomeItemTaskSession,
  listItemTaskSessions,
  mailBelongsToBot,
  selectItemTaskSession
} from '@/lib/bot-home-threads'
import type {
  BotApprovalOriginLink,
  BotGroupOriginLink,
  BotMailThreadOriginLink
} from '@/lib/bot-item-origin-links'
import {
  answerBotItem,
  type BotItem,
  type BotItemAsk,
  type BotItemDetail,
  type BotItemEvent,
  type BotItemStatus,
  cancelBotItem,
  commentBotItem,
  doneBotItem,
  getBotItem,
  isOwnerNeedsYouItem,
  setBotItemStatus
} from '@/lib/bot-items-api'
import { type BotMail, getBotMailThread, listBotMail } from '@/lib/bot-mail-api'
import { useT } from '@/lib/i18n'
import {
  acquireItemActionLock,
  itemActionLockKey,
  releaseItemActionLock,
  useItemActionLocks
} from '@/lib/item-action-locks'
import { openAgentChatInOwnProject } from '@/lib/open-agent-chat'
import { cn } from '@/lib/utils'
import { botWorkspaceId } from '@/lib/workspace-target'
import { READ_ONLY_SERVER_REASON } from '@/lib/write-gate'
import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { sessionTurnBusy } from '@/stores/prompt-queue-orchestration'
import {
  type BotHomeAutomation,
  type BotHomeAutomationRun,
  type BotHomeEvent,
  type BotHomeItem,
  type BotHomePanelData,
  type BotHomeReplay,
  buildBotNameLookup,
  callSnoozeBotItem,
  EMPTY_BOT_HOME_DATA,
  triggerSummary
} from './home/bot-home-types'
import { HomeAutomationsSection } from './home/HomeAutomationsSection'
import { HomeItemDetailView } from './home/HomeItemDetailView'
import { HomeItemRow } from './home/HomeItemRow'
import { HomeReplayDrawer } from './home/HomeReplayDrawer'
import { useHomeNavigation } from './home-navigation'
import { useHomeItemOriginActions } from './use-home-item-origin-actions'

export type {
  BotHomeAutomation,
  BotHomeAutomationRun,
  BotHomeEvent,
  BotHomeItem,
  BotHomeMailThread,
  BotHomePanelData,
  BotHomeReplay,
  BotHomeRunStatus
} from './home/bot-home-types'
export {
  buildBotNameLookup,
  EMPTY_BOT_HOME_DATA,
  triggerSummary
} from './home/bot-home-types'

const EMPTY_MAILS: readonly BotMail[] = []

/**
 * Forward-compatible extensions that the parallel backend contract adds to
 * `BotItem` / `BotItemEvent` without modifying `src/renderer/lib/bot-items-api.ts`.
 */
type ExtendedBotItem = Omit<BotItem, 'status'> & {
  status: BotItemStatus | 'snoozed' | (string & {})
  number?: number | null
  sessionId?: string | null
  sessionTitle?: string | null
  cancelReason?: string | null
  snoozedUntil?: number | null
}

type ExtendedBotItemEvent = BotItemEvent & {
  authorName?: string | null
  authorSlug?: string | null
  attachments?: readonly unknown[]
}

function toHomeEvent(event: ExtendedBotItemEvent): BotHomeEvent {
  return {
    id: event.id,
    authorKind: event.authorKind,
    authorName: event.authorName ?? null,
    authorSlug: event.authorSlug ?? null,
    kind: event.kind,
    body: event.body,
    createdAt: event.createdAt,
    attachments: event.attachments
  }
}

export interface BotHomePanelViewProps {
  data?: BotHomePanelData
  /** When set, wraps the view in `BotSidePanelShell`. */
  botSlug?: string
  /** Optional section rendered at the top of the scrollable body, below the panel header. */
  topSection?: React.ReactNode
  onAnswer?: (item: BotHomeItem, input: { answer?: string; optionIndex?: number }) => void
  onComment?: (item: BotHomeItem, body: string) => void
  onDone?: (item: BotHomeItem) => void
  onSnooze?: (item: BotHomeItem, snoozedUntil: number) => void
  onCancel?: (item: BotHomeItem, note?: string) => void
  onSetStatus?: (item: BotHomeItem, status: BotItemStatus, note?: string) => void
  onExpand?: (item: BotHomeItem) => void
  onToggleAutomation?: (automation: BotHomeAutomation) => void
  onRunAutomation?: (automation: BotHomeAutomation) => void
  onCreateAutomation?: (name: string) => void
  onOpenMailThread?: (mail: BotMail) => void
  onOpenTaskSession?: (sessionId: string) => void
  replay?: BotHomeReplay | null
  onCloseReplay?: () => void
  busy?: boolean
  isItemBusy?: (item: BotHomeItem) => boolean
  focusedItemId?: string | null
  onOpenGroupSource?: (item: BotHomeItem, link: BotGroupOriginLink) => void
  onOpenMailSource?: (item: BotHomeItem, link: BotMailThreadOriginLink) => void
  onOpenApprovalSource?: (item: BotHomeItem, link: BotApprovalOriginLink) => void
  /** Group aggregate Home hides the single-bot automations sections. */
  showAutomations?: boolean
  /** Disables item & automation write controls when the remote server is read-only. */
  readOnly?: boolean
}

function CollapsibleItemGroup({
  id,
  title,
  icon,
  count,
  open,
  onToggle,
  children
}: {
  id: string
  title: string
  icon: React.ReactNode
  count: number
  open: boolean
  onToggle: (open: boolean) => void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section
      data-testid={`bot-home-${id}`}
      data-group={id}
      aria-label={title}
      className="flex flex-col py-2"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(!open)}
        className={cn(
          'flex w-full items-center gap-1.5 px-3 py-1 text-left text-2xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground',
          FOCUS_RING_CLASS
        )}
      >
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">{icon}</span>
        <span>{title}</span>
        <span className="ml-auto tabular-nums">{count} 项</span>
        <ChevronRight
          size={12}
          aria-hidden="true"
          className={cn(
            'shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none',
            open && 'rotate-90'
          )}
        />
      </button>
      <CollapseExpandMotion open={open}>
        <div className="divide-y-[0.5px] divide-border/60">{children}</div>
      </CollapseExpandMotion>
    </section>
  )
}

export function BotHomePanelView({
  data = EMPTY_BOT_HOME_DATA,
  botSlug,
  topSection,
  onAnswer,
  onComment,
  onDone,
  onSnooze,
  onCancel,
  onSetStatus,
  onExpand,
  onToggleAutomation,
  onRunAutomation,
  onCreateAutomation,
  onOpenMailThread,
  onOpenTaskSession,
  replay,
  onCloseReplay,
  busy,
  isItemBusy,
  focusedItemId,
  onOpenGroupSource,
  onOpenMailSource,
  onOpenApprovalSource,
  showAutomations = true,
  readOnly = false
}: BotHomePanelViewProps): React.JSX.Element {
  const t = useT()
  const readOnlyReason = readOnly ? t(READ_ONLY_SERVER_REASON) : undefined
  const bots = useBotWorkspaceStore((state) => state.bots)
  const botNames = useMemo(() => buildBotNameLookup(bots), [bots])
  const [fallbackReplay, setFallbackReplay] = useState<BotHomeReplay | null>(null)
  const [plannedOpen, setPlannedOpen] = useState(true)
  const [waitingOpen, setWaitingOpen] = useState(true)
  const [snoozedOpen, setSnoozedOpen] = useState(true)
  const [closedOpen, setClosedOpen] = useState(false)
  const [closedLimit, setClosedLimit] = useState(5)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)

  useEffect(() => {
    void botSlug
    setSelectedItemId(null)
  }, [botSlug])

  const activeReplay = replay ?? fallbackReplay
  const itemBusy = (item: BotHomeItem): boolean => busy === true || isItemBusy?.(item) === true

  const openMail = (mail: BotMail): void => {
    if (onOpenMailThread) {
      onOpenMailThread(mail)
      return
    }
    setFallbackReplay({ kind: 'mail', title: mail.subject, mails: [mail] })
  }

  const openTask = (sessionId: string): void => {
    if (onOpenTaskSession) {
      onOpenTaskSession(sessionId)
      return
    }
    openAgentChatInOwnProject(sessionId, 'bot-home-item-session')
  }

  const closeReplay = (): void => {
    if (onCloseReplay) onCloseReplay()
    else setFallbackReplay(null)
  }

  const plannedItems = data.planned ?? data.active.filter((item) => item.status === 'planned')
  const snoozedItems =
    data.snoozed ??
    [...data.active, ...(data.waiting ?? [])].filter(
      (item, index, list) =>
        item.status === 'snoozed' && list.findIndex((entry) => entry.id === item.id) === index
    )
  const waitingItems = (
    data.waiting ?? data.active.filter((item) => item.status === 'waiting')
  ).filter((item) => item.status !== 'snoozed')
  const activeItems = data.active.filter(
    (item) => item.status !== 'waiting' && item.status !== 'planned' && item.status !== 'snoozed'
  )
  const closedItems = [...data.closed].sort(
    (left, right) =>
      (right.closedAt ?? right.updatedAt ?? 0) - (left.closedAt ?? left.updatedAt ?? 0)
  )
  const visibleClosed = closedItems.slice(0, closedLimit)
  const hiddenClosedCount = Math.max(0, closedItems.length - visibleClosed.length)
  const totalItems =
    data.needsYou.length +
    activeItems.length +
    plannedItems.length +
    waitingItems.length +
    snoozedItems.length +
    closedItems.length
  const automationRuns = data.automationRuns ?? []

  const allItems = useMemo(
    () => [
      ...data.needsYou,
      ...activeItems,
      ...plannedItems,
      ...waitingItems,
      ...snoozedItems,
      ...closedItems
    ],
    [data.needsYou, activeItems, plannedItems, waitingItems, snoozedItems, closedItems]
  )
  const selectedItem = useMemo(
    () => (selectedItemId ? (allItems.find((item) => item.id === selectedItemId) ?? null) : null),
    [allItems, selectedItemId]
  )

  const handleSelectItem = useCallback(
    (item: BotHomeItem) => {
      setSelectedItemId(item.id)
      onExpand?.(item)
    },
    [onExpand]
  )

  const body = (
    <div className="relative flex h-full min-h-0 flex-col">
      {readOnly && readOnlyReason ? (
        <div
          role="status"
          data-testid="bot-home-read-only-notice"
          data-write-gate="read-only"
          className="shrink-0 border-b-[0.5px] border-border bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground"
        >
          {readOnlyReason}
        </div>
      ) : null}
      {selectedItem ? (
        <HomeItemDetailView
          item={selectedItem}
          botNames={botNames}
          busy={itemBusy(selectedItem)}
          readOnly={readOnly}
          readOnlyReason={readOnlyReason}
          onBack={() => setSelectedItemId(null)}
          onAnswer={onAnswer}
          onComment={onComment}
          onDone={onDone}
          onSnooze={onSnooze}
          onCancel={onCancel}
          onSetStatus={onSetStatus}
          onOpenMailThread={openMail}
          onOpenTaskSession={openTask}
          onOpenGroupSource={onOpenGroupSource}
          onOpenMailSource={onOpenMailSource}
          onOpenApprovalSource={onOpenApprovalSource}
        />
      ) : (
        <div
          className={cn(
            SIDEBAR_SCROLL_CLASS,
            'flex min-h-0 flex-1 flex-col divide-y-[0.5px] divide-border overflow-y-auto overflow-x-hidden'
          )}
        >
          {topSection}

          {/* Top Section: Items */}
          <div data-testid="bot-home-items-section" className="flex flex-col">
            {totalItems === 0 ? (
              <div
                data-testid="bot-home-items-empty"
                className="flex flex-col items-center gap-2 px-5 py-8 text-center"
              >
                <ListChecks size={16} aria-hidden="true" className="text-muted-foreground/70" />
                <div className="flex flex-col gap-0.5">
                  <p className="text-xs font-medium text-foreground">
                    没有需要你处理的事项，也没有正在运行的工作
                  </p>
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    当该 Bot 创建任务、等待拍板或挂起确认时，会实时汇总在这里。
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex flex-col divide-y-[0.5px] divide-border">
                {data.needsYou.length > 0 ? (
                  <section
                    data-testid="bot-home-needs-you"
                    data-group="needs-you"
                    aria-label="需要你处理"
                    className="flex flex-col gap-2 px-3 py-3"
                  >
                    <div className="flex items-center justify-between px-0.5">
                      <h3 className="flex items-center gap-1.5 text-2xs font-medium text-warning">
                        <ListChecks size={12} aria-hidden="true" />
                        <span>需要你处理</span>
                      </h3>
                      <span className="text-2xs font-medium tabular-nums text-warning">
                        {data.needsYou.length}
                      </span>
                    </div>
                    <div className="flex flex-col gap-2">
                      {data.needsYou.map((item) => (
                        <HomeItemRow
                          key={item.id}
                          item={item}
                          botNames={botNames}
                          needsYou
                          busy={itemBusy(item)}
                          readOnly={readOnly}
                          readOnlyReason={readOnlyReason}
                          focused={focusedItemId === item.id}
                          onSelect={handleSelectItem}
                          onAnswer={onAnswer}
                          onDone={onDone}
                          onSnooze={onSnooze}
                          onCancel={onCancel}
                          onOpenMailThread={openMail}
                          onOpenTaskSession={openTask}
                          onOpenGroupSource={onOpenGroupSource}
                          onOpenMailSource={onOpenMailSource}
                          onOpenApprovalSource={onOpenApprovalSource}
                        />
                      ))}
                    </div>
                  </section>
                ) : null}

                {activeItems.length > 0 ? (
                  <section
                    data-testid="bot-home-active"
                    data-group="active"
                    aria-label="进行中"
                    className="flex flex-col py-2"
                  >
                    <div className="flex items-center justify-between px-3 py-1">
                      <h3 className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                        <CircleDot
                          size={12}
                          aria-hidden="true"
                          className={RUNNING_STATUS_COLOR_CLASS}
                        />
                        <span>进行中</span>
                      </h3>
                      <span className="text-2xs tabular-nums text-muted-foreground">
                        {activeItems.length}
                      </span>
                    </div>
                    <div className="divide-y-[0.5px] divide-border/60">
                      {activeItems.map((item) => (
                        <HomeItemRow
                          key={item.id}
                          item={item}
                          botNames={botNames}
                          busy={itemBusy(item)}
                          readOnly={readOnly}
                          readOnlyReason={readOnlyReason}
                          focused={focusedItemId === item.id}
                          onSelect={handleSelectItem}
                          onDone={onDone}
                          onSnooze={onSnooze}
                          onCancel={onCancel}
                        />
                      ))}
                    </div>
                  </section>
                ) : null}

                {plannedItems.length > 0 ? (
                  <CollapsibleItemGroup
                    id="planned"
                    title="已计划"
                    icon={<CircleDashed size={12} aria-hidden="true" />}
                    count={plannedItems.length}
                    open={plannedOpen}
                    onToggle={setPlannedOpen}
                  >
                    {plannedItems.map((item) => (
                      <HomeItemRow
                        key={item.id}
                        item={item}
                        botNames={botNames}
                        busy={itemBusy(item)}
                        readOnly={readOnly}
                        readOnlyReason={readOnlyReason}
                        focused={focusedItemId === item.id}
                        onSelect={handleSelectItem}
                        onDone={onDone}
                        onSnooze={onSnooze}
                        onCancel={onCancel}
                      />
                    ))}
                  </CollapsibleItemGroup>
                ) : null}

                {waitingItems.length > 0 ? (
                  <CollapsibleItemGroup
                    id="waiting"
                    title="等待中"
                    icon={<Clock size={12} aria-hidden="true" />}
                    count={waitingItems.length}
                    open={waitingOpen}
                    onToggle={setWaitingOpen}
                  >
                    {waitingItems.map((item) => (
                      <HomeItemRow
                        key={item.id}
                        item={item}
                        botNames={botNames}
                        busy={itemBusy(item)}
                        readOnly={readOnly}
                        readOnlyReason={readOnlyReason}
                        focused={focusedItemId === item.id}
                        onSelect={handleSelectItem}
                        onDone={onDone}
                        onSnooze={onSnooze}
                        onCancel={onCancel}
                      />
                    ))}
                  </CollapsibleItemGroup>
                ) : null}

                {snoozedItems.length > 0 ? (
                  <CollapsibleItemGroup
                    id="snoozed"
                    title="已暂缓"
                    icon={<CalendarClock size={12} aria-hidden="true" />}
                    count={snoozedItems.length}
                    open={snoozedOpen}
                    onToggle={setSnoozedOpen}
                  >
                    {snoozedItems.map((item) => (
                      <HomeItemRow
                        key={item.id}
                        item={item}
                        botNames={botNames}
                        busy={itemBusy(item)}
                        readOnly={readOnly}
                        readOnlyReason={readOnlyReason}
                        focused={focusedItemId === item.id}
                        onSelect={handleSelectItem}
                        onDone={onDone}
                        onSnooze={onSnooze}
                        onCancel={onCancel}
                      />
                    ))}
                  </CollapsibleItemGroup>
                ) : null}

                {closedItems.length > 0 ? (
                  <CollapsibleItemGroup
                    id="closed"
                    title="已关闭"
                    icon={<CircleCheck size={12} aria-hidden="true" />}
                    count={closedItems.length}
                    open={closedOpen}
                    onToggle={setClosedOpen}
                  >
                    {visibleClosed.map((item) => (
                      <HomeItemRow
                        key={item.id}
                        item={item}
                        botNames={botNames}
                        busy={itemBusy(item)}
                        focused={focusedItemId === item.id}
                        onSelect={handleSelectItem}
                      />
                    ))}
                    {hiddenClosedCount > 0 ? (
                      <div className="px-2 py-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          className="w-full text-2xs text-muted-foreground"
                          data-testid="bot-home-closed-show-more"
                          onClick={() => setClosedLimit(closedItems.length)}
                        >
                          显示更多 {hiddenClosedCount} 项
                        </Button>
                      </div>
                    ) : null}
                  </CollapsibleItemGroup>
                ) : null}
              </div>
            )}
          </div>

          {/* Bottom Section: Automations */}
          {showAutomations ? (
            <HomeAutomationsSection
              automations={data.automations}
              automationRuns={automationRuns}
              readOnly={readOnly}
              readOnlyReason={readOnlyReason}
              onToggleAutomation={onToggleAutomation}
              onRunAutomation={onRunAutomation}
              onCreateAutomation={onCreateAutomation}
            />
          ) : null}
        </div>
      )}

      {activeReplay ? (
        <HomeReplayDrawer
          replay={activeReplay}
          onClose={closeReplay}
          botNames={botNames}
          onOpenTaskSession={openTask}
        />
      ) : null}
    </div>
  )

  if (botSlug) {
    return (
      <BotSidePanelShell botSlug={botSlug} activeTab="home" testId="bot-home-panel">
        {body}
      </BotSidePanelShell>
    )
  }

  return (
    <div
      className="relative flex h-full min-h-0 flex-col bg-background"
      data-testid="bot-home-panel"
    >
      <SidePanelHeader title="事项" />
      <div className="min-h-0 flex-1 overflow-hidden">{body}</div>
    </div>
  )
}

function askFor(item: BotItem): BotItemAsk | null {
  return item.pendingAsk ?? null
}

function toViewItem(
  raw: BotItem,
  events?: readonly BotHomeEvent[],
  mails?: readonly BotMail[],
  taskSessionId?: string | null,
  taskSessions?: readonly BotHomeItemTaskSession[],
  options?: { isLiveBusy?: boolean; resolvedSessionTitle?: string | null }
): BotHomeItem {
  const item = raw as unknown as ExtendedBotItem
  return {
    id: item.id,
    number: item.number ?? null,
    title: item.title,
    detail: item.description,
    status: item.status,
    description: item.description,
    waitingNote: item.waitingNote ?? null,
    cancelReason: item.cancelReason ?? null,
    snoozedUntil: item.snoozedUntil ?? null,
    isLiveBusy: options?.isLiveBusy ?? false,
    pendingAsk: askFor(raw),
    doneMeans: item.doneMeans,
    closedAt: item.closedAt ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    events,
    mails,
    sessionId: item.sessionId ?? null,
    sessionTitle: item.sessionTitle?.trim() || options?.resolvedSessionTitle || null,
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

interface RecentAutomationRun {
  id: string
  automationName: string
  status: AutomationRun['status']
  detail?: string | null
  finishedAt?: number | null
}

function itemNeedsRunApproval(item: BotItem, runId: string): boolean {
  if (!isOwnerNeedsYouItem(item) || !Array.isArray(item.links)) return false
  return item.links.some((entry) => {
    if (!entry || typeof entry !== 'object') return false
    const link = entry as Record<string, unknown>
    return link.run_id === runId || link.runId === runId
  })
}

/** Bot workspace Home panel wired to SQLite items and bot-bound automations. */
export function BotHomePanel({ botSlug }: { botSlug: string }): React.JSX.Element {
  const items = useBotItemsStore((state) => state.itemsBySlug[botSlug])
  const refresh = useBotItemsStore((state) => state.refresh)
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const sessions = useAcpStore((state) => state.sessions)
  const [automations, setAutomations] = useState<Automation[]>([])
  const [recentRuns, setRecentRuns] = useState<RecentAutomationRun[]>([])
  const [mailsByBot, setMailsByBot] = useState<Record<string, BotMail[]>>({})
  const [replay, setReplay] = useState<BotHomeReplay | null>(null)
  const [eventsById, setEventsById] = useState<Record<string, BotHomeEvent[]>>({})
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null)
  const [readySlug, setReadySlug] = useState<string | null>(null)
  const busyKeys = useItemActionLocks()
  const activeBotRef = useRef<string | null>(botSlug)
  const replayRequestRef = useRef(0)
  const mails = mailsByBot[botSlug] ?? EMPTY_MAILS
  const workspaceId = botWorkspaceId(botSlug)
  const itemFocus = useHomeNavigation((state) => state.homeItemRequests[workspaceId])
  const { openGroupSource, openMailSource, openApprovalSource } = useHomeItemOriginActions({
    workspaceId,
    replayRequestRef,
    onMailReplay: setReplay
  })

  useEffect(() => {
    void workspaceId
    setFocusedItemId(null)
  }, [workspaceId])

  useEffect(() => {
    if (!itemFocus) return
    const current = useHomeNavigation.getState().homeItemRequests[workspaceId]
    if (!current || current.requestId !== itemFocus.requestId) return
    if (readySlug !== botSlug) return
    const list = items ?? []
    const present = list.some((item) => item.id === itemFocus.itemId)
    useHomeNavigation.getState().clearHomeItem(workspaceId, itemFocus.requestId)
    if (!present) {
      toast.error('原事项已不存在', {
        description: '该任务已不在当前 Bot 事项列表中。'
      })
      return
    }
    setFocusedItemId(itemFocus.itemId)
  }, [itemFocus, items, readySlug, botSlug, workspaceId])

  const openMailThread = useCallback(
    async (mail: BotMail) => {
      replayRequestRef.current += 1
      const requestId = replayRequestRef.current
      let threadMails: readonly BotMail[] | undefined
      try {
        const result = await getBotMailThread(botSlug, mail.threadId)
        threadMails = result.ok ? result.data?.messages : undefined
      } catch {
        threadMails = undefined
      }
      if (replayRequestRef.current !== requestId) return
      setReplay({ kind: 'mail', title: mail.subject, mails: threadMails ?? [mail] })
    },
    [botSlug]
  )

  const openTaskSession = useCallback(
    async (sessionId: string) => {
      // Opening a chat supersedes the drawer, including an in-flight mail fetch.
      const requestId = ++replayRequestRef.current
      setReplay(null)
      const workspace = useBotWorkspaceStore.getState()
      let bot = workspace.bots.find((entry) => entry.slug === botSlug)
      if (!bot) {
        const bots = await workspace.refreshBots().catch(() => [])
        if (replayRequestRef.current !== requestId) return
        bot = bots.find((entry) => entry.slug === botSlug)
      }
      if (!bot) {
        toast.error('无法打开该任务会话，未找到所属 Bot')
        return
      }
      useBotWorkspaceStore.getState().openBotChat(bot, sessionId)
    },
    [botSlug]
  )

  const closeReplay = useCallback(() => {
    replayRequestRef.current += 1
    setReplay(null)
  }, [])

  const loadAutomations = useCallback(async () => {
    const result = await listBotAutomations(botSlug)
    if (!result.success || !result.data) return
    const loaded = result.data
    startTransition(() => setAutomations(loaded))
    const perAutomation = await Promise.all(
      loaded.map(async (automation): Promise<RecentAutomationRun[]> => {
        const runs = await listAutomationRuns(automation.id, 5)
        if (runs.success && runs.data && runs.data.length > 0) {
          return runs.data.map((run) => ({
            id: run.id,
            automationName: automation.name,
            status: run.status,
            detail: run.stop_reason ?? run.summary ?? null,
            finishedAt: run.finished_at
          }))
        }
        if (!automation.last_run) return []
        return [
          {
            id: automation.last_run.run_id,
            automationName: automation.name,
            status: automation.last_run.status,
            detail: null,
            finishedAt: automation.last_run.finished_at
          }
        ]
      })
    )
    startTransition(() =>
      setRecentRuns(
        perAutomation.flat().sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0))
      )
    )
  }, [botSlug])

  useEffect(() => {
    let cancelled = false
    void Promise.resolve(refresh(botSlug, true)).finally(() => {
      if (!cancelled) setReadySlug(botSlug)
    })
    return () => {
      cancelled = true
    }
  }, [botSlug, refresh])

  useEffect(() => {
    void botSlug
    activeBotRef.current = botSlug
    replayRequestRef.current += 1
    setReplay(null)
    return () => {
      activeBotRef.current = null
      replayRequestRef.current += 1
    }
  }, [botSlug])

  useEffect(() => {
    void items
    let cancelled = false
    void (async () => {
      const result = await listBotMail(botSlug)
      if (cancelled || !result.ok || !result.data) return
      const loaded = result.data ?? []
      startTransition(() => setMailsByBot((current) => ({ ...current, [botSlug]: loaded })))
    })()
    return () => {
      cancelled = true
    }
  }, [botSlug, items])

  useEffect(() => {
    void loadAutomations()
    return onAutomationChanged(() => {
      void refresh(botSlug, true)
      void loadAutomations()
    })
  }, [botSlug, loadAutomations, refresh])

  const openDetail = useCallback(
    async (item: BotHomeItem) => {
      const detail = await getBotItem(botSlug, item.id)
      if (detail.ok && detail.data && activeBotRef.current === botSlug) {
        const events = (detail.data.events ?? []).map((entry) =>
          toHomeEvent(entry as ExtendedBotItemEvent)
        )
        startTransition(() =>
          setEventsById((current) => ({
            ...current,
            [item.id]: events
          }))
        )
      }
    },
    [botSlug]
  )

  const runItem = useCallback(
    async (
      item: BotHomeItem,
      work: () => Promise<{ ok: boolean; data?: BotItemDetail; message?: string }>
    ) => {
      const token = acquireItemActionLock(botSlug, item.id)
      if (!token) return
      try {
        const outcome = await work()
        if (!outcome.ok && activeBotRef.current === botSlug) {
          toast.error(outcome.message ?? '无法更新该事项')
        } else if (outcome.ok && outcome.data?.events && activeBotRef.current === botSlug) {
          const nextEvents = outcome.data.events.map((entry) =>
            toHomeEvent(entry as ExtendedBotItemEvent)
          )
          startTransition(() =>
            setEventsById((current) => ({
              ...current,
              [item.id]: nextEvents
            }))
          )
        }
        await refresh(botSlug, true)
      } finally {
        releaseItemActionLock(botSlug, item.id, token)
      }
    },
    [botSlug, refresh]
  )

  const run = useCallback(
    async (work: () => Promise<{ ok: boolean; message?: string }>) => {
      const outcome = await work()
      if (!outcome.ok && activeBotRef.current === botSlug) {
        toast.error(outcome.message ?? '操作失败')
      }
      await refresh(botSlug, true)
    },
    [botSlug, refresh]
  )

  const data = useMemo<BotHomePanelData>(() => {
    const list = items ?? []
    const visibleMails = mails.filter((mail) => mailBelongsToBot(mail, botSlug))
    const mailsByItem = new Map<string, BotMail[]>()
    for (const mail of visibleMails) {
      if (!mail.itemId) continue
      const bucket = mailsByItem.get(mail.itemId) ?? []
      bucket.push(mail)
      mailsByItem.set(mail.itemId, bucket)
    }
    const indexById = new Map<string, SessionIndexEntry>()
    for (const entry of sessionIndex as readonly SessionIndexEntry[]) {
      indexById.set(entry.id, entry)
    }
    const isSessionBusy = (sessionId: string | null | undefined): boolean => {
      const id = sessionId?.trim()
      if (!id) return false
      if (sessionTurnBusy(sessions?.[id])) return true
      return indexById.get(id)?.turnActive === true
    }
    const view = (item: BotItem): BotHomeItem => {
      const ext = item as unknown as ExtendedBotItem
      const taskSessions = listItemTaskSessions(sessionIndex, item.botSlug, item.id)
      const primaryTaskId = selectItemTaskSession(sessionIndex, item.botSlug, item.id)
      const linkedIds = [
        ext.sessionId ?? null,
        primaryTaskId,
        ...taskSessions.map((entry) => entry.id)
      ]
      const isLiveBusy = linkedIds.some((id) => isSessionBusy(id))
      const primaryIndexEntry = ext.sessionId ? indexById.get(ext.sessionId) : undefined
      return toViewItem(
        item,
        eventsById[item.id],
        mailsByItem.get(item.id),
        primaryTaskId,
        taskSessions,
        {
          isLiveBusy,
          resolvedSessionTitle: primaryIndexEntry?.title?.trim() || null
        }
      )
    }
    const runsById = new Map<string, BotHomeAutomationRun>()
    for (const entry of sessionIndex as readonly SessionIndexEntry[]) {
      if (entry.botSlug !== botSlug || entry.botSessionKind !== 'automation') continue
      const runId = entry.refId ?? entry.id
      if (runsById.has(runId)) continue
      runsById.set(runId, {
        id: runId,
        automationName: entry.title,
        status:
          entry.status === 'error' ? 'failed' : entry.status === 'active' ? 'running' : 'succeeded',
        detail: entry.title,
        finishedAt: entry.lastActivityAt
      })
    }
    for (const entry of recentRuns) {
      runsById.set(entry.id, {
        id: entry.id,
        automationName: entry.automationName,
        status: entry.status,
        detail: entry.detail,
        finishedAt: entry.finishedAt
      })
    }
    const automationRuns = [...runsById.values()].map((entry) => {
      const needsYou = list.some((item) => itemNeedsRunApproval(item, entry.id))
      return {
        ...entry,
        status: needsYou ? ('needs_you' as const) : entry.status,
        detail: needsYou ? '等待你的审批' : entry.detail
      }
    })
    return {
      needsYou: list.filter((item) => isOwnerNeedsYouItem(item)).map(view),
      active: list.filter((item) => item.status === 'in_progress').map(view),
      planned: list.filter((item) => item.status === 'planned').map(view),
      waiting: list.filter((item) => item.status === 'waiting').map(view),
      snoozed: list.filter((item) => (item.status as string) === 'snoozed').map(view),
      closed: list.filter((item) => ['done', 'cancelled'].includes(item.status)).map(view),
      automations: automations.map((automation) => ({
        id: automation.id,
        name: automation.name,
        schedule: triggerSummary(automation),
        detail: automation.enabled ? '已启用' : '已暂停',
        enabled: automation.enabled,
        approved: automation.approved_revision === automation.revision
      })),
      automationRuns
    }
  }, [items, eventsById, automations, recentRuns, sessionIndex, sessions, botSlug, mails])

  const admitsWrites = useServerAdmitsRemoteWrites()

  return (
    <BotHomePanelView
      botSlug={botSlug}
      data={data}
      readOnly={!admitsWrites}
      isItemBusy={(item) => busyKeys.has(itemActionLockKey(botSlug, item.id))}
      focusedItemId={focusedItemId}
      onOpenGroupSource={(item, link) => void openGroupSource(item, link)}
      onOpenMailSource={(item, link) => void openMailSource(item, link)}
      onOpenApprovalSource={(item, link) => void openApprovalSource(item, link)}
      replay={replay}
      onCloseReplay={closeReplay}
      onOpenMailThread={(mail) => void openMailThread(mail)}
      onOpenTaskSession={openTaskSession}
      onAnswer={(item, input) => void runItem(item, () => answerBotItem(botSlug, item.id, input))}
      onComment={(item, body) => void runItem(item, () => commentBotItem(botSlug, item.id, body))}
      onDone={(item) => void runItem(item, () => doneBotItem(botSlug, item.id))}
      onSnooze={(item, snoozedUntil) =>
        void runItem(item, () => callSnoozeBotItem(botSlug, item.id, snoozedUntil))
      }
      onCancel={(item, note) => void runItem(item, () => cancelBotItem(botSlug, item.id, note))}
      onSetStatus={(item, status, note) => {
        if (status === 'done') {
          void runItem(item, () => doneBotItem(botSlug, item.id))
          return
        }
        if (status === 'cancelled') {
          void runItem(item, () => cancelBotItem(botSlug, item.id, note))
          return
        }
        if (status === 'waiting') {
          void runItem(item, () =>
            setBotItemStatus(botSlug, item.id, {
              status: 'waiting',
              ...(note ? { waitingNote: note } : {})
            })
          )
          return
        }
        void runItem(item, () => setBotItemStatus(botSlug, item.id, { status }))
      }}
      onExpand={(item) => void openDetail(item)}
      onToggleAutomation={(automation) =>
        void run(async () => {
          const target = automations.find((entry) => entry.id === automation.id)
          if (!target) return { ok: true }
          const result = await setAutomationEnabled(target.id, !target.enabled)
          await loadAutomations()
          return result.success
            ? { ok: true }
            : { ok: false, message: result.error ?? '无法更新自动化状态' }
        })
      }
      onRunAutomation={(automation) =>
        void run(async () => {
          const result = await runAutomationNow(automation.id as never)
          return result.success
            ? { ok: true }
            : { ok: false, message: result.error ?? '无法运行自动化' }
        })
      }
      onCreateAutomation={(name) =>
        void run(async () => {
          const result = await createBotAutomation(botSlug, name)
          await loadAutomations()
          return result.success
            ? { ok: true }
            : { ok: false, message: result.error ?? '无法创建自动化' }
        })
      }
    />
  )
}
