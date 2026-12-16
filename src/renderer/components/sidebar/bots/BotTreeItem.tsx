import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotContextMenuContent } from '@/components/bots/BotContextMenu'
import { Chat, ChevronDown, ChevronRight, Home, Loader2 } from '@/components/icons'
import {
  RailChatGroup,
  RailChatItem,
  RailChatList,
  RailChatRow,
  RailChatTitle,
  RailShowMore
} from '@/components/shell/rail/rail-chats'
import { RAIL_LABEL_FADE_CLASS } from '@/components/shell/rail/rail-motion'
import { useChatLiveState } from '@/components/shell/use-project-chats'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { type BotChatEntry, chatLabel } from '@/lib/bot-chats'
import type { BotView } from '@/lib/bots-api'
import { isContextMenuKey, openContextMenuFrom } from '@/lib/context-menu-key'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import { ChatRowTrail } from '../project-chat-row'

/** The text under a bot's name: how many chats it has, or that it has none. */
function chatCountLabel(count: number): string {
  if (count === 0) return 'No chats'
  return count === 1 ? '1 chat' : `${count} chats`
}

/** One of a bot's chats, as a compact Rail child row inside the bot's guide line. */
function BotChatRow({
  index,
  title,
  sessionId,
  lastActivityAt,
  icon,
  active,
  onOpen
}: {
  index: number
  title: string
  sessionId: string
  lastActivityAt: number
  icon: React.ReactNode
  active: boolean
  onOpen: () => void
}): React.JSX.Element {
  const { liveState } = useChatLiveState(sessionId)
  return (
    <RailChatItem index={index}>
      <RailChatRow
        open={active}
        aria-label={title}
        onClick={onOpen}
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
          {icon}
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
          <ChatRowTrail variant="rail" liveState={liveState} lastActivityAt={lastActivityAt} />
        </span>
      </RailChatRow>
    </RailChatItem>
  )
}

export interface BotTreeItemProps {
  bot: BotView
  chats: { home: BotChatEntry | null; chats: BotChatEntry[] }
  expanded: boolean
  active: boolean
  busy: boolean
  /** Paused bots stay listed, dimmed, with every child chat folded away. */
  paused: boolean
  /** Number of open needs_you items for the Rail subtitle badge. */
  needsYou?: number
  openChatId: string | null
  onToggle: () => void
  onSelectBot: () => void
  onNewChat: () => void
  onToggleEnabled: () => void
  onOpenSettings: () => void
  onOpenFolder: () => void
  onCopyPath: () => void
  onRequestDelete: () => void
  onOpenChat: (sessionId: string) => void
  onStartHome: () => void
}

/**
 * One bot in the tree: a clean, minimal parent row with all secondary actions
 * tucked cleanly into its right-click context menu. Clicking the bot enters
 * its isolated workspace; the chevron toggles its nested chat tree.
 */
export function BotTreeItem({
  bot,
  chats,
  expanded,
  active,
  busy,
  paused,
  needsYou = 0,
  openChatId,
  onToggle,
  onSelectBot,
  onNewChat,
  onToggleEnabled,
  onOpenSettings,
  onOpenFolder,
  onCopyPath,
  onRequestDelete,
  onOpenChat,
  onStartHome
}: BotTreeItemProps): React.JSX.Element {
  const listId = `bot-chats-${bot.slug}`
  const total = chats.chats.length + 1
  const chatTotal = chats.chats.length + (chats.home ? 1 : 0)
  const newest = Math.max(
    chats.home?.lastActivityAt ?? 0,
    ...chats.chats.map((c) => c.lastActivityAt)
  )
  const time = newest > 0 ? formatRailRelativeTime(newest) : ''

  return (
    <div data-testid={`bot-item-${bot.slug}`} className="flex flex-col">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            data-active={active || undefined}
            className={cn(
              'group relative flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5',
              'transition-colors duration-150 ease-out',
              active
                ? 'bg-foreground/[0.06] ring-1 ring-inset ring-foreground/[0.08]'
                : 'hover:bg-row-hover focus-within:bg-row-hover'
            )}
          >
            {/* Primary row button: enters the bot workspace & opens its main chat. */}
            <button
              type="button"
              onClick={onSelectBot}
              onKeyDown={(event) => {
                if (!isContextMenuKey(event)) return
                event.preventDefault()
                openContextMenuFrom(event.currentTarget)
              }}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-inset',
                FOCUS_RING_CLASS
              )}
              aria-label={`Open ${bot.name}`}
            />
            <span
              className={cn(
                'pointer-events-none relative shrink-0',
                paused && 'opacity-60 grayscale'
              )}
            >
              <BotAvatar avatar={bot.avatar} seed={bot.slug} size="md" />
              {!expanded && !paused ? (
                <span
                  aria-hidden="true"
                  className="absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground"
                >
                  <ChevronRight size={9} />
                </span>
              ) : null}
            </span>
            <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                className={cn(
                  'fade-end text-sm leading-5 font-semibold',
                  paused ? 'text-muted-foreground' : 'text-foreground'
                )}
              >
                {bot.name}
              </span>
              <span className="flex items-center gap-1 truncate text-xs leading-4 text-muted-foreground">
                {paused ? (
                  'Paused'
                ) : needsYou > 0 ? (
                  <span
                    data-testid={`bot-needs-you-${bot.slug}`}
                    className="font-medium text-orange-500 dark:text-orange-400"
                  >
                    {needsYou === 1 ? '1 needs you' : `${needsYou} need you`}
                  </span>
                ) : (
                  <>
                    {busy ? (
                      <Loader2 size={10} className="shrink-0 animate-spin" aria-hidden="true" />
                    ) : null}
                    {busy ? 'Starting…' : chatCountLabel(chatTotal)}
                  </>
                )}
              </span>
            </span>
            <span className="relative flex shrink-0 items-center gap-1">
              {time ? (
                <span
                  className={cn(
                    'pointer-events-none text-2xs tabular-nums text-muted-foreground',
                    RAIL_LABEL_FADE_CLASS
                  )}
                >
                  {time}
                </span>
              ) : null}
              {!paused ? (
                <button
                  type="button"
                  onClick={onToggle}
                  aria-expanded={expanded}
                  aria-controls={expanded ? listId : undefined}
                  aria-label={`${expanded ? 'Hide' : 'Show'} chats of ${bot.name}`}
                  className={cn(
                    'inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground',
                    'transition-[color,opacity,background-color] duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
                    expanded
                      ? 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100'
                      : 'opacity-80',
                    FOCUS_RING_CLASS
                  )}
                >
                  {expanded ? (
                    <ChevronDown size={12} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={12} aria-hidden="true" />
                  )}
                </button>
              ) : null}
            </span>
          </div>
        </ContextMenuTrigger>
        <BotContextMenuContent
          bot={bot}
          busy={busy}
          onNewChat={onNewChat}
          onToggleEnabled={onToggleEnabled}
          onOpenSettings={onOpenSettings}
          onOpenFolder={onOpenFolder}
          onCopyPath={onCopyPath}
          onRequestDelete={onRequestDelete}
        />
      </ContextMenu>
      {expanded && !paused ? (
        <div
          id={listId}
          className="mt-0.5 ml-6 border-l border-border/50 pl-2.5 animate-fade-in motion-reduce:animate-none"
        >
          <RailChatGroup total={total} className="pb-0.5">
            <RailChatList aria-label={`${bot.name} chats`}>
              {chats.home ? (
                <BotChatRow
                  index={0}
                  title="Main chat"
                  sessionId={chats.home.id}
                  lastActivityAt={chats.home.lastActivityAt}
                  icon={<Home size={13} />}
                  active={active && openChatId === chats.home.id}
                  onOpen={() => onOpenChat(chats.home ? chats.home.id : '')}
                />
              ) : (
                <RailChatItem index={0}>
                  <RailChatRow
                    aria-label="Start the main chat"
                    disabled={busy}
                    aria-busy={busy || undefined}
                    onClick={onStartHome}
                    className="group/bot-chat h-7 gap-2 px-2"
                  >
                    <span
                      data-rail-icon-column
                      aria-hidden="true"
                      className="relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground transition-colors duration-150 ease-out group-hover/bot-chat:text-foreground"
                    >
                      {busy ? <Loader2 size={13} className="animate-spin" /> : <Home size={13} />}
                    </span>
                    <RailChatTitle className="text-muted-foreground transition-colors duration-150 ease-out group-hover/bot-chat:text-foreground">
                      Main chat
                    </RailChatTitle>
                  </RailChatRow>
                </RailChatItem>
              )}
              {chats.chats.map((entry, offset) => (
                <BotChatRow
                  key={entry.id}
                  index={offset + 1}
                  title={chatLabel(entry)}
                  sessionId={entry.id}
                  lastActivityAt={entry.lastActivityAt}
                  icon={<Chat size={13} />}
                  active={active && openChatId === entry.id}
                  onOpen={() => onOpenChat(entry.id)}
                />
              ))}
            </RailChatList>
            <RailShowMore className="h-7 pl-2" />
          </RailChatGroup>
        </div>
      ) : null}
    </div>
  )
}
