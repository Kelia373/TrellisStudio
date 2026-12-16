/**
 * Bot workspace right-panel Home: the bot's live Items + Automations.
 * Needs-you items stay pinned on top with quick options and a custom reply;
 * active and closed items expand to their event trail, comment box and close
 * actions; automations bound to the bot can be toggled, run and created here.
 */

import type { Automation, AutomationRun } from '@shared/types/automation.types'
import { startTransition, useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ChatMessage } from '@/components/chat/ChatMessage'
import { AlertTriangle, CircleCheck, ListChecks, Zap } from '@/components/icons'
import { SidePanelHeader } from '@/components/shell/SidePanelHeader'
import { Button } from '@/components/ui/button'
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { loadSessionPayload } from '@/lib/acp-history-persistence'
import {
  createBotAutomation,
  listAutomationRuns,
  listBotAutomations,
  onAutomationChanged,
  runAutomationNow,
  setAutomationEnabled
} from '@/lib/automation-api'
import {
  answerBotItem,
  type BotItem,
  type BotItemAsk,
  cancelBotItem,
  commentBotItem,
  doneBotItem,
  getBotItem
} from '@/lib/bot-items-api'
import { type BotMail, getBotMailThread, listBotMail } from '@/lib/bot-mail-api'
import { cn } from '@/lib/utils'
import type { ChatMessage as ChatMessageType } from '@/stores/acp-store'
import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'

export interface BotHomeItem {
  id: string
  title: string
  detail?: string
  status?: string
  description?: string
  waitingNote?: string | null
  pendingAsk?: BotItemAsk | null
  doneMeans?: string
  closedAt?: number | null
  events?: readonly BotHomeEvent[]
  /** Peer mail messages linked to this item. */
  mails?: readonly BotMail[]
  /** Linked task session id (`item:<id>` ref) for read-only replay. */
  taskSessionId?: string | null
  /** Owning bot slug when items are aggregated across a group. */
  botSlug?: string
  /** Managed worktree bound to this item while it is open. */
  worktreePath?: string | null
  worktreeBranch?: string | null
}

export interface BotHomeEvent {
  id: string
  authorKind: string
  kind: string
  body: string
  createdAt: number
}

export interface BotHomeAutomation {
  id: string
  name: string
  schedule?: string
  detail?: string
  enabled?: boolean
  approved?: boolean
}

export type BotHomeRunStatus = AutomationRun['status'] | 'needs_you'

export interface BotHomeAutomationRun {
  id: string
  automationName: string
  status: BotHomeRunStatus
  detail?: string | null
  finishedAt?: number | null
}

export type BotHomeReplay =
  | { kind: 'mail'; title: string; mails: readonly BotMail[] }
  | { kind: 'session'; title: string; messages: readonly ChatMessageType[] }

/** What the presentational Home panel renders. */
export interface BotHomePanelData {
  needsYou: readonly BotHomeItem[]
  active: readonly BotHomeItem[]
  closed: readonly BotHomeItem[]
  automations: readonly BotHomeAutomation[]
  /** Recent automation runs; failures and needs-you are surfaced, routine successes collapsed. */
  automationRuns?: readonly BotHomeAutomationRun[]
}

export const EMPTY_BOT_HOME_DATA: BotHomePanelData = {
  needsYou: [],
  active: [],
  closed: [],
  automations: [],
  automationRuns: []
}

function runStatusLabel(status: BotHomeRunStatus): string {
  switch (status) {
    case 'needs_you':
      return 'Needs you'
    case 'failed':
      return 'Failed'
    case 'running':
      return 'Running'
    case 'cancelled':
      return 'Cancelled'
    case 'skipped':
      return 'Skipped'
    default:
      return 'Succeeded'
  }
}

function RunRow({ run }: { run: BotHomeAutomationRun }): React.JSX.Element {
  const attention = run.status === 'failed' || run.status === 'needs_you'
  return (
    <div
      data-testid={`bot-home-run-${run.id}`}
      data-status={run.status}
      data-attention={attention ? 'true' : undefined}
      className={
        attention
          ? 'flex flex-col gap-0.5 rounded-md border-[0.5px] border-destructive/50 bg-destructive/5 px-2.5 py-2'
          : 'flex flex-col gap-0.5 rounded-md border-[0.5px] border-border bg-background/50 px-2.5 py-2'
      }
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-medium text-foreground">{run.automationName}</span>
        <span
          className={
            attention
              ? 'shrink-0 text-2xs font-medium text-destructive'
              : 'shrink-0 text-2xs text-muted-foreground'
          }
        >
          {runStatusLabel(run.status)}
        </span>
      </div>
      {run.detail ? (
        <span className="text-2xs leading-relaxed text-muted-foreground">{run.detail}</span>
      ) : null}
    </div>
  )
}

export function triggerSummary(automation: Pick<Automation, 'trigger'>): string {
  if (automation.trigger.kind === 'manual') return 'Manual'
  const schedule = automation.trigger.schedule
  if (schedule.kind === 'cron') return `${schedule.expr} (${schedule.timezone})`
  if (schedule.kind === 'every') {
    const minutes = Math.round(schedule.every_ms / 60_000)
    return minutes >= 60 ? `Every ${Math.round(minutes / 60)}h` : `Every ${minutes}m`
  }
  return new Date(schedule.at).toLocaleString()
}

function askFor(item: BotItem): BotItemAsk | null {
  return item.pendingAsk ?? null
}

function eventLine(event: BotHomeEvent): string {
  const label =
    event.kind === 'answer'
      ? 'Answer'
      : event.kind === 'ask'
        ? 'Ask'
        : event.kind === 'comment'
          ? 'Comment'
          : 'Status'
  return `${label}: ${event.body}`
}

function ItemLinks({
  item,
  onOpenMailThread,
  onOpenTaskSession
}: {
  item: BotHomeItem
  onOpenMailThread?: (mail: BotMail) => void
  onOpenTaskSession?: (sessionId: string) => void
}): React.JSX.Element | null {
  const mails = item.mails ?? []
  if (mails.length === 0 && !item.taskSessionId) return null
  return (
    <div
      data-testid={`bot-home-item-collab-${item.id}`}
      className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2"
    >
      {mails.map((mail) => (
        <button
          key={mail.id}
          type="button"
          data-testid={`bot-home-mail-capsule-${mail.id}`}
          onClick={() => onOpenMailThread?.(mail)}
          className="inline-flex max-w-full items-center gap-1 rounded-full border-[0.5px] border-border bg-background px-2 py-0.5 text-left text-2xs text-secondary-foreground transition-colors hover:bg-foreground/[0.04]"
        >
          <span className="truncate">
            {mail.fromBotSlug} → {mail.toBotSlug}: {mail.subject}
          </span>
          <span
            className={
              mail.msgType === 'nack'
                ? 'shrink-0 font-medium text-destructive'
                : 'shrink-0 text-muted-foreground'
            }
          >
            {mail.msgType}
          </span>
        </button>
      ))}
      {item.taskSessionId ? (
        <button
          type="button"
          data-testid={`bot-home-task-session-${item.id}`}
          onClick={() => onOpenTaskSession?.(item.taskSessionId ?? '')}
          className="inline-flex items-center gap-1 rounded-full border-[0.5px] border-border bg-background px-2 py-0.5 text-2xs text-secondary-foreground transition-colors hover:bg-foreground/[0.04]"
        >
          Task session
        </button>
      ) : null}
    </div>
  )
}

function mailToChatMessage(mail: BotMail, index: number): ChatMessageType {
  const text = `${mail.fromBotSlug} → ${mail.toBotSlug} · ${mail.msgType} · ${mail.subject}\n\n${mail.body}`
  return {
    id: `peer-mail-${mail.id}`,
    role: 'agent',
    blocks: [{ type: 'text', text }],
    streaming: false,
    timestamp: mail.createdAt,
    seq: index + 1
  }
}

function ReplayDrawer({
  replay,
  onClose
}: {
  replay: BotHomeReplay
  onClose: () => void
}): React.JSX.Element {
  const messages =
    replay.kind === 'mail'
      ? replay.mails.map((mail, index) => ({
          key: mail.id,
          message: mailToChatMessage(mail, index)
        }))
      : replay.messages.map((message) => ({ key: message.id, message }))
  return (
    <aside
      data-testid="bot-home-replay"
      role="dialog"
      aria-label="Read-only replay"
      className="absolute inset-y-0 right-0 z-30 flex w-[min(24rem,100%)] flex-col border-l border-border bg-card shadow-xl"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-xs font-medium text-foreground">{replay.title}</span>
          <span className="text-2xs text-muted-foreground">Read-only replay</span>
        </div>
        <Button size="xs" variant="ghost" aria-label="Close replay" onClick={onClose}>
          Close
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
        {messages.length === 0 ? (
          <p className="m-auto max-w-[16rem] text-center text-xs text-muted-foreground">
            No replay messages yet.
          </p>
        ) : (
          messages.map(({ key, message }) => (
            <div key={key} data-testid={`bot-home-replay-message-${key}`}>
              <ChatMessage message={message} showHeader={false} animateEnter={false} />
            </div>
          ))
        )}
      </div>
    </aside>
  )
}

function HomeSection({
  id,
  title,
  icon,
  emptyTitle,
  emptyDetail,
  children
}: {
  id: string
  title: string
  icon: React.ReactNode
  emptyTitle?: string
  emptyDetail?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section
      data-testid={`bot-home-${id}`}
      aria-label={title}
      className="flex flex-col gap-2 rounded-lg border-[0.5px] border-border bg-card p-3"
    >
      <div className="flex items-center gap-1.5">
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {icon}
        </span>
        <h3 className="text-xs font-medium text-foreground">{title}</h3>
      </div>
      {children}
      {emptyTitle ? (
        <div className="flex flex-col gap-1 rounded-md border-[0.5px] border-dashed border-border px-3 py-3">
          <p className="text-xs font-medium text-secondary-foreground">{emptyTitle}</p>
          {emptyDetail ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{emptyDetail}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

export interface BotHomePanelViewProps {
  data?: BotHomePanelData
  onAnswer?: (item: BotHomeItem, input: { answer?: string; optionIndex?: number }) => void
  onComment?: (item: BotHomeItem, body: string) => void
  onDone?: (item: BotHomeItem) => void
  onCancel?: (item: BotHomeItem) => void
  onExpand?: (item: BotHomeItem) => void
  onToggleAutomation?: (automation: BotHomeAutomation) => void
  onRunAutomation?: (automation: BotHomeAutomation) => void
  onCreateAutomation?: (name: string) => void
  onOpenMailThread?: (mail: BotMail) => void
  onOpenTaskSession?: (sessionId: string) => void
  replay?: BotHomeReplay | null
  onCloseReplay?: () => void
  busy?: boolean
  /** Group aggregate Home hides the single-bot automations sections. */
  showAutomations?: boolean
}

interface ItemCardProps {
  item: BotHomeItem
  needsYou?: boolean
  busy?: boolean
  onAnswer?: BotHomePanelViewProps['onAnswer']
  onComment?: BotHomePanelViewProps['onComment']
  onDone?: BotHomePanelViewProps['onDone']
  onCancel?: BotHomePanelViewProps['onCancel']
  onExpand?: BotHomePanelViewProps['onExpand']
  onOpenMailThread?: BotHomePanelViewProps['onOpenMailThread']
  onOpenTaskSession?: BotHomePanelViewProps['onOpenTaskSession']
}

function worktreeStatusLabel(item: BotHomeItem): string | null {
  if (!item.worktreePath) return null
  const label = item.worktreeBranch
    ? `${item.worktreeBranch} · ${item.worktreePath}`
    : item.worktreePath
  return `Worktree: ${label}`
}

function WorktreeStatus({ item }: { item: BotHomeItem }): React.JSX.Element | null {
  const label = worktreeStatusLabel(item)
  if (!label) return null
  return (
    <span
      data-testid={`bot-home-item-worktree-${item.id}`}
      className="truncate text-2xs text-muted-foreground"
    >
      {label}
    </span>
  )
}

function ItemCard({
  item,
  needsYou,
  busy,
  onAnswer,
  onComment,
  onDone,
  onCancel,
  onExpand,
  onOpenMailThread,
  onOpenTaskSession
}: ItemCardProps): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const [comment, setComment] = useState('')
  const ask = item.pendingAsk ?? null
  if (needsYou) {
    return (
      <div
        data-testid={`bot-home-item-${item.id}`}
        className="flex flex-col gap-2 rounded-md border-[0.5px] border-border bg-background/60 p-2.5"
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-xs font-medium text-foreground">{item.title}</span>
          {ask?.question ? (
            <span className="text-xs leading-relaxed text-secondary-foreground">
              {ask.question}
            </span>
          ) : item.description ? (
            <span className="text-xs text-muted-foreground">{item.description}</span>
          ) : null}
          {item.waitingNote ? (
            <span className="text-2xs text-muted-foreground">{item.waitingNote}</span>
          ) : null}
          <WorktreeStatus item={item} />
        </div>
        {ask?.options?.length ? (
          <div className="flex flex-wrap gap-1.5">
            {ask.options.map((option, index) => (
              <Button
                key={`${item.id}-option-${index}`}
                size="xs"
                variant={index === ask.recommended ? 'default' : 'secondary'}
                disabled={busy}
                onClick={() => onAnswer?.(item, { optionIndex: index })}
              >
                {option}
              </Button>
            ))}
          </div>
        ) : null}
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            const answer = draft.trim()
            if (!answer) return
            onAnswer?.(item, { answer })
            setDraft('')
          }}
        >
          <input
            aria-label={`Reply to ${item.title}`}
            placeholder="Reply…"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-0 flex-1 px-2')}
          />
          <Button size="xs" variant="secondary" type="submit" disabled={busy || !draft.trim()}>
            Reply
          </Button>
        </form>
        <ItemLinks
          item={item}
          onOpenMailThread={onOpenMailThread}
          onOpenTaskSession={onOpenTaskSession}
        />
      </div>
    )
  }

  const closed = item.status === 'done' || item.status === 'cancelled'
  return (
    <details
      data-testid={`bot-home-item-${item.id}`}
      className="rounded-md border-[0.5px] border-border bg-background/50 px-2.5 py-2"
      onToggle={(event) => {
        if (event.currentTarget.open) onExpand?.(item)
      }}
    >
      <summary className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-foreground">
        <span className="truncate">{item.title}</span>
        <span className="shrink-0 text-2xs font-normal text-muted-foreground">
          {item.status === 'done'
            ? 'Done'
            : item.status === 'cancelled'
              ? 'Cancelled'
              : item.status === 'waiting'
                ? 'Waiting'
                : item.status === 'in_progress'
                  ? 'In progress'
                  : 'Planned'}
        </span>
      </summary>
      <div className="mt-2 flex flex-col gap-2 text-xs">
        {item.description ? (
          <p className="leading-relaxed text-muted-foreground">{item.description}</p>
        ) : null}
        {item.doneMeans ? (
          <p className="text-2xs text-muted-foreground">Done means: {item.doneMeans}</p>
        ) : null}
        {item.waitingNote ? (
          <p className="text-2xs text-muted-foreground">{item.waitingNote}</p>
        ) : null}
        <WorktreeStatus item={item} />
        {item.events?.length ? (
          <ul className="flex flex-col gap-1 border-l border-border pl-2">
            {item.events.map((event) => (
              <li key={event.id} className="text-2xs text-muted-foreground">
                {eventLine(event)}
              </li>
            ))}
          </ul>
        ) : null}
        {!closed && onComment ? (
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              const body = comment.trim()
              if (!body) return
              onComment(item, body)
              setComment('')
            }}
          >
            <input
              aria-label={`Comment on ${item.title}`}
              placeholder="Add a comment…"
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-0 flex-1 px-2')}
            />
            <Button size="xs" variant="secondary" type="submit" disabled={busy || !comment.trim()}>
              Comment
            </Button>
          </form>
        ) : null}
        {!closed ? (
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="secondary" disabled={busy} onClick={() => onDone?.(item)}>
              Done
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => onCancel?.(item)}>
              Cancel
            </Button>
          </div>
        ) : null}
        <ItemLinks
          item={item}
          onOpenMailThread={onOpenMailThread}
          onOpenTaskSession={onOpenTaskSession}
        />
      </div>
    </details>
  )
}

/** Presentational Home panel: feed it data, get the four fixed sections. */
export function BotHomePanelView({
  data = EMPTY_BOT_HOME_DATA,
  onAnswer,
  onComment,
  onDone,
  onCancel,
  onExpand,
  onToggleAutomation,
  onRunAutomation,
  onCreateAutomation,
  onOpenMailThread,
  onOpenTaskSession,
  replay,
  onCloseReplay,
  busy,
  botName,
  showAutomations = true
}: BotHomePanelViewProps & { botName?: string }): React.JSX.Element {
  const [newName, setNewName] = useState('New automation')
  const [fallbackReplay, setFallbackReplay] = useState<BotHomeReplay | null>(null)
  const activeReplay = replay ?? fallbackReplay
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
    setFallbackReplay({ kind: 'session', title: 'Task session', messages: [] })
  }
  const closeReplay = (): void => {
    if (onCloseReplay) onCloseReplay()
    else setFallbackReplay(null)
  }
  const automationRuns = data.automationRuns ?? []
  const highlightedRuns = automationRuns.filter(
    (run) => run.status !== 'succeeded' && run.status !== 'skipped'
  )
  const routineRuns = automationRuns.filter(
    (run) => run.status === 'succeeded' || run.status === 'skipped'
  )
  return (
    <div className="relative flex h-full min-h-0 flex-col" data-testid="bot-home-panel">
      <SidePanelHeader title="Home" />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <HomeSection
          id="needs-you"
          title="Needs you"
          icon={<ListChecks size={13} aria-hidden />}
          emptyTitle={data.needsYou.length === 0 ? 'Nothing needs you right now.' : undefined}
          emptyDetail={
            data.needsYou.length === 0
              ? 'Items waiting on your decision will show up here.'
              : undefined
          }
        >
          {data.needsYou.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              needsYou
              busy={busy}
              onAnswer={onAnswer}
              onOpenMailThread={openMail}
              onOpenTaskSession={openTask}
            />
          ))}
        </HomeSection>
        <HomeSection
          id="active"
          title="In progress"
          icon={<ListChecks size={13} aria-hidden />}
          emptyTitle={data.active.length === 0 ? 'Nothing in progress.' : undefined}
          emptyDetail={
            data.active.length === 0 ? 'Planned and waiting items will show up here.' : undefined
          }
        >
          {data.active.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              busy={busy}
              onComment={onComment}
              onDone={onDone}
              onCancel={onCancel}
              onExpand={onExpand}
              onOpenMailThread={openMail}
              onOpenTaskSession={openTask}
            />
          ))}
        </HomeSection>
        <HomeSection
          id="closed"
          title="Closed"
          icon={<CircleCheck size={13} aria-hidden />}
          emptyTitle={data.closed.length === 0 ? 'Nothing closed yet.' : undefined}
          emptyDetail={
            data.closed.length === 0 ? 'Completed items will be listed here.' : undefined
          }
        >
          {data.closed.map((item) => (
            <ItemCard
              key={item.id}
              item={item}
              busy={busy}
              onExpand={onExpand}
              onOpenMailThread={openMail}
              onOpenTaskSession={openTask}
            />
          ))}
        </HomeSection>
        {showAutomations ? (
          <>
            <HomeSection
              id="automations"
              title="Automations"
              icon={<Zap size={13} aria-hidden />}
              emptyTitle={data.automations.length === 0 ? 'No automations yet.' : undefined}
              emptyDetail={
                data.automations.length === 0
                  ? `Scheduled and event-driven runs for${botName ? ` ${botName}` : ' this bot'} will appear here.`
                  : undefined
              }
            >
              {data.automations.map((automation) => (
                <div
                  key={automation.id}
                  data-testid={`bot-home-automation-${automation.id}`}
                  className="flex items-start justify-between gap-2 rounded-md border-[0.5px] border-border bg-background/50 p-2"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-xs font-medium text-foreground">
                      {automation.name}
                    </span>
                    {automation.schedule || automation.detail ? (
                      <span className="text-2xs text-muted-foreground">
                        {automation.schedule ?? automation.detail}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={`${automation.enabled ? 'Pause' : 'Resume'} ${automation.name}`}
                      onClick={() => onToggleAutomation?.(automation)}
                    >
                      {automation.enabled ? 'Pause' : 'Resume'}
                    </Button>
                    <Button
                      size="xs"
                      variant="secondary"
                      aria-label={`Run ${automation.name}`}
                      onClick={() => onRunAutomation?.(automation)}
                    >
                      Run
                    </Button>
                  </div>
                </div>
              ))}
              <form
                className="flex items-center gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault()
                  const name = newName.trim()
                  if (!name) return
                  onCreateAutomation?.(name)
                }}
              >
                <input
                  aria-label="New automation name"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-0 flex-1 px-2')}
                />
                <Button size="xs" variant="secondary" type="submit" disabled={!newName.trim()}>
                  New automation
                </Button>
              </form>
            </HomeSection>
            <HomeSection
              id="automation-runs"
              title="Automation runs health"
              icon={<AlertTriangle size={13} aria-hidden />}
              emptyTitle={automationRuns.length === 0 ? 'No automation runs yet.' : undefined}
              emptyDetail={
                automationRuns.length === 0
                  ? 'Failures and runs that need you are highlighted here; routine successes stay collapsed.'
                  : undefined
              }
            >
              {highlightedRuns.map((run) => (
                <RunRow key={run.id} run={run} />
              ))}
              {routineRuns.length > 0 ? (
                <details
                  data-testid="bot-home-run-routine"
                  className="rounded-md border-[0.5px] border-border bg-background/40 px-2.5 py-2"
                >
                  <summary className="cursor-pointer text-2xs text-muted-foreground">
                    {routineRuns.length === 1
                      ? '1 routine run'
                      : `${routineRuns.length} routine runs`}
                  </summary>
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    {routineRuns.map((run) => (
                      <RunRow key={run.id} run={run} />
                    ))}
                  </div>
                </details>
              ) : null}
            </HomeSection>
          </>
        ) : null}
      </div>
      {activeReplay ? <ReplayDrawer replay={activeReplay} onClose={closeReplay} /> : null}
    </div>
  )
}

function toViewItem(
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
    pendingAsk: askFor(item),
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

interface RecentAutomationRun {
  id: string
  automationName: string
  status: AutomationRun['status']
  detail?: string | null
  finishedAt?: number | null
}

function itemNeedsRunApproval(item: BotItem, runId: string): boolean {
  if (item.status !== 'needs_you' || !Array.isArray(item.links)) return false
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
  const [automations, setAutomations] = useState<Automation[]>([])
  const [recentRuns, setRecentRuns] = useState<RecentAutomationRun[]>([])
  const [mails, setMails] = useState<BotMail[]>([])
  const [replay, setReplay] = useState<BotHomeReplay | null>(null)
  const [eventsById, setEventsById] = useState<Record<string, BotHomeEvent[]>>({})
  const [busy, setBusy] = useState(false)

  const loadMails = useCallback(async () => {
    const result = await listBotMail(botSlug)
    if (result.ok && result.data) startTransition(() => setMails(result.data ?? []))
  }, [botSlug])

  const openMailThread = useCallback(
    async (mail: BotMail) => {
      const result = await getBotMailThread(botSlug, mail.threadId)
      const thread = result.ok ? result.data : undefined
      startTransition(() =>
        setReplay({ kind: 'mail', title: mail.subject, mails: thread?.messages ?? [mail] })
      )
    },
    [botSlug]
  )

  const openTaskSession = useCallback(async (sessionId: string) => {
    setReplay({ kind: 'session', title: 'Task session', messages: [] })
    try {
      const payload = await loadSessionPayload(sessionId)
      setReplay({ kind: 'session', title: 'Task session', messages: payload?.messages ?? [] })
    } catch {
      setReplay({ kind: 'session', title: 'Task session', messages: [] })
    }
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
    void refresh(botSlug, true)
  }, [botSlug, refresh])

  useEffect(() => {
    void items
    void loadMails()
  }, [loadMails, items])

  useEffect(() => {
    void loadAutomations()
    return onAutomationChanged(() => {
      void refresh(botSlug, true)
      void loadAutomations()
    })
  }, [botSlug, loadAutomations, refresh])

  const run = useCallback(
    async (work: () => Promise<{ ok: boolean; message?: string }>) => {
      setBusy(true)
      try {
        const outcome = await work()
        if (!outcome.ok) toast.error(outcome.message ?? 'Could not update the item')
        await refresh(botSlug, true)
      } finally {
        setBusy(false)
      }
    },
    [botSlug, refresh]
  )

  const openDetail = useCallback(
    async (item: BotHomeItem) => {
      const detail = await getBotItem(botSlug, item.id)
      if (detail.ok && detail.data) {
        startTransition(() =>
          setEventsById((current) => ({
            ...current,
            [item.id]: detail.data?.events ?? []
          }))
        )
      }
    },
    [botSlug]
  )

  const data = useMemo<BotHomePanelData>(() => {
    const list = items ?? []
    const mailsByItem = new Map<string, BotMail[]>()
    for (const mail of mails) {
      if (!mail.itemId) continue
      const bucket = mailsByItem.get(mail.itemId) ?? []
      bucket.push(mail)
      mailsByItem.set(mail.itemId, bucket)
    }
    const taskByItem = new Map<string, string>()
    for (const entry of sessionIndex as readonly SessionIndexEntry[]) {
      if (entry.botSlug !== botSlug || entry.botSessionKind !== 'task') continue
      if (!entry.refId?.startsWith('item:')) continue
      taskByItem.set(entry.refId.slice(5), entry.id)
    }
    const view = (item: BotItem): BotHomeItem =>
      toViewItem(
        item,
        eventsById[item.id],
        mailsByItem.get(item.id),
        taskByItem.get(item.id) ?? null
      )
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
    for (const run of recentRuns) {
      runsById.set(run.id, {
        id: run.id,
        automationName: run.automationName,
        status: run.status,
        detail: run.detail,
        finishedAt: run.finishedAt
      })
    }
    const automationRuns = [...runsById.values()].map((run) => {
      const needsYou = list.some((item) => itemNeedsRunApproval(item, run.id))
      return {
        ...run,
        status: needsYou ? ('needs_you' as const) : run.status,
        detail: needsYou ? 'Waiting for your approval' : run.detail
      }
    })
    return {
      needsYou: list.filter((item) => item.status === 'needs_you').map(view),
      active: list
        .filter((item) => ['planned', 'in_progress', 'waiting'].includes(item.status))
        .map(view),
      closed: list.filter((item) => ['done', 'cancelled'].includes(item.status)).map(view),
      automations: automations.map((automation) => ({
        id: automation.id,
        name: automation.name,
        schedule: triggerSummary(automation),
        detail: automation.enabled ? 'Enabled' : 'Paused',
        enabled: automation.enabled,
        approved: automation.approved_revision === automation.revision
      })),
      automationRuns
    }
  }, [items, eventsById, automations, recentRuns, sessionIndex, botSlug, mails])

  return (
    <BotHomePanelView
      data={data}
      busy={busy}
      replay={replay}
      onCloseReplay={() => setReplay(null)}
      onOpenMailThread={(mail) => void openMailThread(mail)}
      onOpenTaskSession={(sessionId) => void openTaskSession(sessionId)}
      onAnswer={(item, input) => void run(() => answerBotItem(botSlug, item.id, input))}
      onComment={(item, body) => void run(() => commentBotItem(botSlug, item.id, body))}
      onDone={(item) => void run(() => doneBotItem(botSlug, item.id))}
      onCancel={(item) => void run(() => cancelBotItem(botSlug, item.id))}
      onExpand={(item) => void openDetail(item)}
      onToggleAutomation={(automation) =>
        void run(async () => {
          const target = automations.find((entry) => entry.id === automation.id)
          if (!target) return { ok: true }
          const result = await setAutomationEnabled(target.id, !target.enabled)
          await loadAutomations()
          return result.success
            ? { ok: true }
            : { ok: false, message: result.error ?? 'Could not update the automation' }
        })
      }
      onRunAutomation={(automation) =>
        void run(async () => {
          const result = await runAutomationNow(automation.id as never)
          return result.success
            ? { ok: true }
            : { ok: false, message: result.error ?? 'Could not run the automation' }
        })
      }
      onCreateAutomation={(name) =>
        void run(async () => {
          const result = await createBotAutomation(botSlug, name)
          await loadAutomations()
          return result.success
            ? { ok: true }
            : { ok: false, message: result.error ?? 'Could not create the automation' }
        })
      }
    />
  )
}
