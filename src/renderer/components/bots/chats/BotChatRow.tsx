/**
 * High-density chat row for the Bot Chats right panel (Orca 34px row rhythm,
 * live running/error dot, session kind badge, tabular relative timestamp and
 * optional hover action).
 */

import type { BotSessionKind } from '@shared/types/web-protocol.types'
import { ActivityStatusMark } from '@/components/chat/activity-row/ActivityStatusRow'
import { Chat, Home, MessageSquare, Zap } from '@/components/icons'
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'

export type BotChatLiveState = 'running' | 'error' | 'idle'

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
  title: string
  subtitle?: string
  kind?: BotSessionKind
  isHome?: boolean
  lastActivityAt: number
  active: boolean
  liveState?: BotChatLiveState
  onOpen: () => void
  trailingAction?: React.ReactNode
  /** Right-click menu items for this chat row. */
  menu?: React.ReactNode
}

export function BotChatRow({
  title,
  subtitle,
  kind,
  isHome = false,
  lastActivityAt,
  active,
  liveState = 'idle',
  onOpen,
  trailingAction,
  menu
}: BotChatRowProps): React.JSX.Element {
  const kindLabel = isHome ? null : kindBadgeLabel(kind)

  const row = (
    <div
      data-active={active || undefined}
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
          {liveState === 'running' ? (
            <ActivityStatusMark status="running" size={12} />
          ) : liveState === 'error' ? (
            <ActivityStatusMark status="failed" size={8} />
          ) : (
            kindIcon(kind, isHome)
          )}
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

        {lastActivityAt > 0 ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
            {formatRailRelativeTime(lastActivityAt)}
          </span>
        ) : null}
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
