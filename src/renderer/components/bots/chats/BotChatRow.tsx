/**
 * Shared Bot chat row for both the Bot sidebar tree (compact `rail` variant)
 * and the Bot workspace Chats panel (`panel` variant).
 *
 * Live status comes from the single shared projection
 * `useChatLiveState → useAgentChatStatusSignals` and renders through
 * `ChatRowTrail → ActivityStatusMark`, so all surfaces show the same
 * running / needs-you / unread / error / closed / idle state.
 */

import type { BotSessionKind } from '@shared/types/web-protocol.types'
import { Chat, Home, MessageSquare, RotateCcw, Trash2, Zap } from '@/components/icons'
import { RailChatItem, RailChatRow, RailChatTitle } from '@/components/shell/rail/rail-chats'
import { useChatLiveState } from '@/components/shell/use-project-chats'
import { ChatRowTrail, type ProjectChatLiveState } from '@/components/sidebar/project-chat-row'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'

export type BotChatLiveState = ProjectChatLiveState

export interface BotChatMenuLabels {
  open: string
  restart: string
  delete: string
}

export const BOT_CHAT_MENU_LABELS: Record<'tree' | 'panel', BotChatMenuLabels> = {
  tree: { open: 'Open chat', restart: 'Restart', delete: 'Delete chat' },
  panel: { open: '打开会话', restart: '重新开始', delete: '删除会话' }
}

/** Shared right-click menu actions for main and secondary Bot chats. */
export function BotChatMenuItems({
  kind,
  busy = false,
  labels,
  onOpen,
  onRestart,
  onDelete
}: {
  kind: 'main' | 'chat'
  busy?: boolean
  labels: BotChatMenuLabels
  onOpen: () => void
  onRestart?: () => void
  onDelete?: () => void
}): React.JSX.Element {
  return (
    <>
      <ContextMenuItem disabled={busy} onSelect={onOpen}>
        <MessageSquare className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        {labels.open}
      </ContextMenuItem>
      {kind === 'main' ? (
        <ContextMenuItem disabled={busy} onSelect={onRestart}>
          <RotateCcw className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
          {labels.restart}
        </ContextMenuItem>
      ) : (
        <ContextMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
          {labels.delete}
        </ContextMenuItem>
      )}
    </>
  )
}

function kindBadgeLabel(kind: BotSessionKind | undefined): string | null {
  switch (kind) {
    case 'task':
      return '任务'
    case 'group':
      return '群聊'
    case 'automation':
      return '自动化'
    default:
      return null
  }
}

function kindIcon(kind: BotSessionKind | undefined, isHome: boolean): React.JSX.Element {
  if (isHome) return <Home size={13} aria-hidden="true" />
  if (kind === 'automation') return <Zap size={13} aria-hidden="true" />
  if (kind === 'group' || kind === 'task') return <MessageSquare size={13} aria-hidden="true" />
  return <Chat size={13} aria-hidden="true" />
}

export interface BotChatRowProps {
  /** Live session whose state is projected via `useChatLiveState`. */
  sessionId?: string
  /** Explicit state for presentational tests; ignored when `sessionId` is set. */
  liveState?: BotChatLiveState
  variant?: 'panel' | 'rail'
  /** Group index for the Rail list (`rail` variant). */
  index?: number
  title: string
  subtitle?: string
  kind?: BotSessionKind
  isHome?: boolean
  lastActivityAt: number
  active: boolean
  busy?: boolean
  onOpen: () => void
  trailingAction?: React.ReactNode
  /** Right-click menu items for this chat row. */
  menu?: React.ReactNode
}

export function BotChatRow({
  sessionId,
  liveState: liveStateOverride,
  variant = 'panel',
  index = 0,
  title,
  subtitle,
  kind,
  isHome = false,
  lastActivityAt,
  active,
  onOpen,
  trailingAction,
  menu
}: BotChatRowProps): React.JSX.Element {
  const computed = useChatLiveState(sessionId ?? '')
  const liveState = liveStateOverride ?? computed.liveState

  if (variant === 'rail') {
    const row = (
      <RailChatItem index={index}>
        <RailChatRow
          open={active}
          aria-label={title}
          onClick={onOpen}
          data-live-state={liveState}
          className="group/bot-chat h-7 gap-2 px-2"
        >
          <span
            data-rail-icon-column
            aria-hidden="true"
            className={cn(
              'relative inline-flex size-3.5 shrink-0 items-center justify-center transition-colors duration-150 ease-out',
              active
                ? 'text-foreground'
                : 'text-muted-foreground group-hover/bot-chat:text-foreground'
            )}
          >
            {kindIcon(kind, isHome)}
          </span>
          <RailChatTitle
            className={cn(
              'transition-colors duration-150 ease-out',
              active
                ? 'font-medium text-foreground'
                : 'text-muted-foreground group-hover/bot-chat:text-foreground'
            )}
          >
            {title}
          </RailChatTitle>
          <span className="flex shrink-0 items-center">
            <ChatRowTrail
              variant="rail"
              liveState={liveState}
              lastActivityAt={lastActivityAt}
              closed={liveState === 'closed'}
            />
          </span>
        </RailChatRow>
      </RailChatItem>
    )
    if (!menu) return row
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
        <ContextMenuContent className="w-40">{menu}</ContextMenuContent>
      </ContextMenu>
    )
  }

  const kindLabel = isHome ? null : kindBadgeLabel(kind)
  const row = (
    <div
      data-active={active || undefined}
      data-live-state={liveState}
      className={cn(
        'group relative flex items-center gap-1 transition-colors duration-150 ease-out',
        active
          ? 'bg-foreground/[0.06] text-foreground before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-foreground'
          : 'text-secondary-foreground hover:bg-foreground/[0.03] hover:text-foreground'
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={title}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left',
          FOCUS_RING_CLASS
        )}
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {kindIcon(kind, isHome)}
        </span>

        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                'truncate text-xs leading-4',
                active ? 'font-medium text-foreground' : 'font-normal'
              )}
            >
              {title}
            </span>
            {kindLabel ? (
              <span className="shrink-0 rounded-sm bg-muted px-1 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                {kindLabel}
              </span>
            ) : null}
          </span>
          {subtitle ? (
            <span className="truncate text-2xs leading-3.5 text-muted-foreground">{subtitle}</span>
          ) : null}
        </span>

        <span className="shrink-0">
          <ChatRowTrail
            liveState={liveState}
            lastActivityAt={lastActivityAt}
            closed={liveState === 'closed'}
          />
        </span>
      </button>

      {trailingAction ? (
        <div className="flex shrink-0 items-center pr-2">{trailingAction}</div>
      ) : null}
    </div>
  )

  if (!menu) return row

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="w-40">{menu}</ContextMenuContent>
    </ContextMenu>
  )
}
