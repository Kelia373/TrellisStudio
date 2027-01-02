/**
 * Individual Bot Home item presentation in the list view:
 * - `needs_you` items render as crisp Orca-style triage cards with a left amber
 *   accent bar, one-click options, inline reply, source links, and a clickable
 *   title row that drills into the full Item Detail subview.
 * - `in_progress` / `planned` / `waiting` / `snoozed` / `closed` items render as
 *   calm, high-density linear rows that click straight into the dedicated Item
 *   Detail subview.
 * - `in_progress` items display the shared theme-independent yellow spinning
 *   status mark (`ActivityStatusMark`) so active work stays immediately
 *   recognizable across all themes.
 * - Open items expose a minimal 3-item right-click context menu (`完成` / `暂缓`
 *   with preset times / `取消`); closed items (`done` / `cancelled`) never open
 *   any context menu.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityStatusMark } from '@/components/chat/activity-row/ActivityStatusRow'
import {
  CalendarClock,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  Clock,
  GitBranch
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS, PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import type {
  BotApprovalOriginLink,
  BotGroupOriginLink,
  BotMailThreadOriginLink
} from '@/lib/bot-item-origin-links'
import type { BotMail } from '@/lib/bot-mail-api'
import { cn } from '@/lib/utils'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import {
  type BotHomeItem,
  type BotNameLookup,
  buildBotNameLookup,
  formatSnoozedUntil,
  getSnoozePresets,
  handoffToBotLabel,
  itemStatusMeta,
  mergeBotNameLookups,
  waitingElapsed,
  worktreeStatusLabel
} from './bot-home-types'
import { HomeItemAttachments, HomeItemLinks } from './HomeItemAttachments'

export interface HomeItemRowProps {
  item: BotHomeItem
  botNames: BotNameLookup
  needsYou?: boolean
  busy?: boolean
  readOnly?: boolean
  readOnlyReason?: string
  focused?: boolean
  onSelect?: (item: BotHomeItem) => void
  onAnswer?: (item: BotHomeItem, input: { answer?: string; optionIndex?: number }) => void
  onDone?: (item: BotHomeItem) => void
  onSnooze?: (item: BotHomeItem, snoozedUntil: number) => void
  onCancel?: (item: BotHomeItem, note?: string) => void
  onOpenMailThread?: (mail: BotMail) => void
  onOpenTaskSession?: (sessionId: string) => void
  onOpenGroupSource?: (item: BotHomeItem, link: BotGroupOriginLink) => void
  onOpenMailSource?: (item: BotHomeItem, link: BotMailThreadOriginLink) => void
  onOpenApprovalSource?: (item: BotHomeItem, link: BotApprovalOriginLink) => void
}

function WorktreeMeta({ item }: { item: BotHomeItem }): React.JSX.Element | null {
  const label = worktreeStatusLabel(item)
  if (!label) return null
  return (
    <div
      data-testid={`bot-home-item-worktree-${item.id}`}
      className="flex items-center gap-1.5 text-2xs text-muted-foreground"
    >
      <GitBranch size={11} aria-hidden="true" className="shrink-0" />
      <span className="truncate font-mono" title={label}>
        {label}
      </span>
    </div>
  )
}

function RowStatusIcon({ item }: { item: BotHomeItem }): React.JSX.Element {
  switch (item.status) {
    case 'in_progress':
      return <ActivityStatusMark status="running" size={12} className="shrink-0" />
    case 'planned':
      return (
        <span
          aria-hidden="true"
          data-status-mark="planned"
          className="inline-flex size-3 shrink-0 items-center justify-center text-muted-foreground"
        >
          <CircleDashed size={11} />
        </span>
      )
    case 'waiting':
      return (
        <span
          aria-hidden="true"
          data-status-mark="waiting"
          className="inline-flex size-3 shrink-0 items-center justify-center text-muted-foreground"
        >
          <Clock size={11} />
        </span>
      )
    case 'snoozed':
      return (
        <span
          aria-hidden="true"
          data-status-mark="snoozed"
          className="inline-flex size-3 shrink-0 items-center justify-center text-muted-foreground"
        >
          <CalendarClock size={11} />
        </span>
      )
    case 'done':
      return <ActivityStatusMark status="done" size={8} className="shrink-0" />
    case 'cancelled':
      return (
        <span
          aria-hidden="true"
          data-status-mark="cancelled"
          className="inline-flex size-3 shrink-0 items-center justify-center text-muted-foreground"
        >
          <CircleMinus size={11} />
        </span>
      )
    case 'needs_you':
      return <ActivityStatusMark status="needs_attention" size={8} className="shrink-0" />
    default:
      return (
        <span
          aria-hidden="true"
          data-status-mark="planned"
          className="inline-flex size-3 shrink-0 items-center justify-center text-muted-foreground"
        >
          <CircleDashed size={11} />
        </span>
      )
  }
}

function OpenItemContextMenu({
  item,
  busy,
  readOnly,
  readOnlyReason,
  onDone,
  onSnooze,
  onCancel,
  children
}: {
  item: BotHomeItem
  busy?: boolean
  readOnly?: boolean
  readOnlyReason?: string
  onDone?: (item: BotHomeItem) => void
  onSnooze?: (item: BotHomeItem, snoozedUntil: number) => void
  onCancel?: (item: BotHomeItem, note?: string) => void
  children: React.ReactElement
}): React.JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false)
  const snoozePresets = useMemo(() => (menuOpen ? getSnoozePresets() : []), [menuOpen])
  const writeDisabled = Boolean(busy || readOnly)

  return (
    <ContextMenu onOpenChange={setMenuOpen}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent data-testid={`bot-home-item-context-menu-${item.id}`} className="w-40">
        <ContextMenuItem
          disabled={writeDisabled || !onDone}
          title={readOnlyReason}
          data-testid={`bot-home-item-ctx-done-${item.id}`}
          onSelect={() => onDone?.(item)}
        >
          <CircleCheck size={14} aria-hidden="true" className="mr-2 shrink-0 text-success" />
          <span>完成</span>
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger
            disabled={writeDisabled || !onSnooze}
            title={readOnlyReason}
            data-testid={`bot-home-item-ctx-snooze-${item.id}`}
          >
            <CalendarClock
              size={14}
              aria-hidden="true"
              className="mr-2 shrink-0 text-muted-foreground"
            />
            <span>暂缓</span>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent
            data-testid={`bot-home-item-ctx-snooze-menu-${item.id}`}
            className="w-48"
          >
            {snoozePresets.map((preset) => (
              <ContextMenuItem
                key={preset.id}
                disabled={writeDisabled}
                title={readOnlyReason}
                data-testid={`bot-home-item-ctx-snooze-${item.id}-${preset.id}`}
                onSelect={() => onSnooze?.(item, preset.until)}
              >
                <span className="flex-1">{preset.label}</span>
                <span className="ml-3 text-2xs tabular-nums text-muted-foreground">
                  {preset.hint}
                </span>
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuItem
          variant="destructive"
          disabled={writeDisabled || !onCancel}
          title={readOnlyReason}
          data-testid={`bot-home-item-ctx-cancel-${item.id}`}
          onSelect={() => onCancel?.(item)}
        >
          <CircleMinus size={14} aria-hidden="true" className="mr-2 shrink-0" />
          <span>取消</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export function HomeItemRow({
  item,
  botNames,
  needsYou,
  busy,
  readOnly = false,
  readOnlyReason,
  focused = false,
  onSelect,
  onAnswer,
  onDone,
  onSnooze,
  onCancel,
  onOpenMailThread,
  onOpenTaskSession,
  onOpenGroupSource,
  onOpenMailSource,
  onOpenApprovalSource
}: HomeItemRowProps): React.JSX.Element {
  const storeBots = useBotWorkspaceStore((state) => state.bots)
  const resolvedBotNames = useMemo(
    () => mergeBotNameLookups(botNames, buildBotNameLookup(storeBots)),
    [botNames, storeBots]
  )
  const [draft, setDraft] = useState('')
  const cardRef = useRef<HTMLDivElement | null>(null)
  const bindCardRef = useCallback((node: HTMLDivElement | null) => {
    cardRef.current = node
  }, [])

  useEffect(() => {
    if (!focused) return
    const node = cardRef.current
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center', behavior: 'auto' })
    }
  }, [focused])

  const ask = item.pendingAsk ?? null
  const writeDisabled = Boolean(busy || readOnly)
  const handoffLabel = handoffToBotLabel(resolvedBotNames, item.handoffToBotSlug)
  if (needsYou) {
    const needsYouCard = (
      <div
        ref={bindCardRef}
        data-testid={`bot-home-item-${item.id}`}
        data-group="needs-you"
        data-focused={focused ? 'true' : undefined}
        className={cn(
          'relative flex flex-col gap-2.5 overflow-hidden rounded-lg border-[0.5px] border-warning/25 bg-warning/[0.045] p-3',
          'before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-warning',
          focused && 'ring-1 ring-focus-ring ring-offset-1 ring-offset-background'
        )}
      >
        <div className="flex flex-col gap-1">
          <button
            type="button"
            onClick={() => onSelect?.(item)}
            className={cn(
              'group flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left transition-colors duration-150 ease-out hover:text-foreground',
              FOCUS_RING_CLASS
            )}
          >
            <ActivityStatusMark status="needs_attention" size={8} className="shrink-0" />
            {item.number != null ? (
              <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                #{item.number}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground group-hover:underline">
              {item.title}
            </span>
            <ChevronRight
              size={12}
              aria-hidden="true"
              className="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
            />
          </button>
          {handoffLabel ? (
            <span
              data-testid={`bot-home-item-handoff-${item.id}`}
              className="text-2xs font-medium text-primary"
            >
              {handoffLabel}
            </span>
          ) : null}
          {ask?.question ? (
            <p className="text-xs leading-relaxed text-foreground/90">{ask.question}</p>
          ) : item.description ? (
            <p className="text-xs leading-relaxed text-secondary-foreground">{item.description}</p>
          ) : null}
          {item.waitingNote ? (
            <p className="text-2xs text-muted-foreground">{item.waitingNote}</p>
          ) : null}
          <WorktreeMeta item={item} />
        </div>

        {ask?.options?.length ? (
          <div className="flex flex-wrap gap-1.5">
            {ask.options.map((option, index) => (
              <Button
                key={`${item.id}-option-${index}`}
                size="xs"
                variant={index === ask.recommended ? 'default' : 'secondary'}
                disabled={writeDisabled}
                title={readOnlyReason}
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
            if (writeDisabled) return
            const answer = draft.trim()
            if (!answer) return
            onAnswer?.(item, { answer })
            setDraft('')
          }}
        >
          <input
            aria-label={`回复 ${item.title}`}
            placeholder={readOnly && readOnlyReason ? readOnlyReason : '输入你的回复…'}
            title={readOnlyReason}
            disabled={writeDisabled}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-0 flex-1 px-2.5 disabled:opacity-60')}
          />
          <Button
            size="xs"
            variant="secondary"
            type="submit"
            disabled={writeDisabled || !draft.trim()}
            title={readOnlyReason}
          >
            发送
          </Button>
        </form>

        <HomeItemLinks
          item={item}
          botNames={resolvedBotNames}
          onOpenMailThread={onOpenMailThread}
          onOpenTaskSession={onOpenTaskSession}
          onOpenGroupSource={onOpenGroupSource}
          onOpenMailSource={onOpenMailSource}
          onOpenApprovalSource={onOpenApprovalSource}
        />
        <HomeItemAttachments item={item} />
      </div>
    )

    return (
      <OpenItemContextMenu
        item={item}
        busy={busy}
        readOnly={readOnly}
        readOnlyReason={readOnlyReason}
        onDone={onDone}
        onSnooze={onSnooze}
        onCancel={onCancel}
      >
        {needsYouCard}
      </OpenItemContextMenu>
    )
  }

  const closed = item.status === 'done' || item.status === 'cancelled'
  const statusMeta = itemStatusMeta(item.status)
  const elapsed = item.status === 'waiting' ? waitingElapsed(item) : ''
  const snoozedDue = item.status === 'snoozed' ? formatSnoozedUntil(item.snoozedUntil) : ''
  const groupKey = closed
    ? 'closed'
    : item.status === 'snoozed'
      ? 'snoozed'
      : item.status === 'waiting'
        ? 'waiting'
        : item.status === 'planned'
          ? 'planned'
          : item.status === 'needs_you'
            ? 'needs-you'
            : 'active'

  const rowNode = (
    <div
      ref={bindCardRef}
      data-testid={`bot-home-item-${item.id}`}
      data-group={groupKey}
      data-focused={focused ? 'true' : undefined}
      className={cn(
        'flex flex-col transition-colors duration-150 ease-out',
        focused && 'bg-foreground/[0.04] ring-1 ring-inset ring-focus-ring'
      )}
    >
      <button
        type="button"
        onClick={() => onSelect?.(item)}
        className={cn(
          'flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.03]',
          FOCUS_RING_CLASS
        )}
      >
        <RowStatusIcon item={item} />
        {item.number != null ? (
          <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
            #{item.number}
          </span>
        ) : null}
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-xs font-medium',
            closed ? 'text-secondary-foreground' : 'text-foreground'
          )}
        >
          {item.title}
        </span>
        {handoffLabel ? (
          <span
            data-testid={`bot-home-item-handoff-${item.id}`}
            className="shrink-0 text-2xs font-medium text-primary"
          >
            {handoffLabel}
          </span>
        ) : null}
        {item.status === 'waiting' ? (
          <>
            {item.waitingNote ? (
              <span
                data-testid={`bot-home-waiting-reason-${item.id}`}
                className="max-w-[42%] shrink truncate text-2xs text-muted-foreground"
              >
                {item.waitingNote}
              </span>
            ) : null}
            {elapsed ? (
              <span
                data-testid={`bot-home-waiting-elapsed-${item.id}`}
                className="shrink-0 text-2xs tabular-nums text-muted-foreground"
              >
                {elapsed}
              </span>
            ) : null}
          </>
        ) : item.status === 'snoozed' ? (
          snoozedDue ? (
            <span
              data-testid={`bot-home-snoozed-until-${item.id}`}
              className="shrink-0 text-2xs tabular-nums text-muted-foreground"
            >
              {snoozedDue}
            </span>
          ) : (
            <span className="shrink-0 text-2xs text-muted-foreground">{statusMeta.label}</span>
          )
        ) : (
          <span className="shrink-0 text-2xs text-muted-foreground">{statusMeta.label}</span>
        )}
        <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      </button>
    </div>
  )

  if (closed) return rowNode

  return (
    <OpenItemContextMenu
      item={item}
      busy={busy}
      readOnly={readOnly}
      readOnlyReason={readOnlyReason}
      onDone={onDone}
      onSnooze={onSnooze}
      onCancel={onCancel}
    >
      {rowNode}
    </OpenItemContextMenu>
  )
}
