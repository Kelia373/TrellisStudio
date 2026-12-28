import { useState } from 'react'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotContextMenuContent } from '@/components/bots/BotContextMenu'
import { RestartMainChatDialog } from '@/components/bots/RestartMainChatDialog'
import { ActivityStatusMark } from '@/components/chat/activity-row/ActivityStatusRow'
import {
  Chat,
  ChevronDown,
  ChevronRight,
  Home,
  Loader2,
  MessageSquare,
  RotateCcw,
  Trash2
} from '@/components/icons'
import {
  RailChatGroup,
  RailChatItem,
  RailChatList,
  RailChatRow,
  RailChatTitle,
  RailShowMore
} from '@/components/shell/rail/rail-chats'
import { useChatLiveState } from '@/components/shell/use-project-chats'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { type BotChatEntry, chatLabel } from '@/lib/bot-chats'
import type { BotView } from '@/lib/bots-api'
import { isContextMenuKey, openContextMenuFrom } from '@/lib/context-menu-key'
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
  onOpen,
  menu
}: {
  index: number
  title: string
  sessionId: string
  lastActivityAt: number
  icon: React.ReactNode
  active: boolean
  onOpen: () => void
  menu: React.ReactNode
}): React.JSX.Element {
  const { liveState } = useChatLiveState(sessionId)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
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
              {liveState === 'running' ? (
                <ActivityStatusMark status="running" size={12} decorative={false} label="Running" />
              ) : (
                <ChatRowTrail
                  variant="rail"
                  liveState={liveState}
                  lastActivityAt={lastActivityAt}
                />
              )}
            </span>
          </RailChatRow>
        </RailChatItem>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-40">{menu}</ContextMenuContent>
    </ContextMenu>
  )
}

function MainChatMenuItems({
  busy,
  onOpen,
  onRestart
}: {
  busy: boolean
  onOpen: () => void
  onRestart: () => void
}): React.JSX.Element {
  return (
    <>
      <ContextMenuItem disabled={busy} onSelect={onOpen}>
        <MessageSquare className="mr-2 size-3.5 shrink-0" />
        Open chat
      </ContextMenuItem>
      <ContextMenuItem disabled={busy} onSelect={onRestart}>
        <RotateCcw className="mr-2 size-3.5 shrink-0" />
        Restart
      </ContextMenuItem>
    </>
  )
}

function OtherChatMenuItems({
  onOpen,
  onDelete
}: {
  onOpen: () => void
  onDelete: () => void
}): React.JSX.Element {
  return (
    <>
      <ContextMenuItem onSelect={onOpen}>
        <MessageSquare className="mr-2 size-3.5 shrink-0" />
        Open chat
      </ContextMenuItem>
      <ContextMenuItem variant="destructive" onSelect={onDelete}>
        <Trash2 className="mr-2 size-3.5 shrink-0" />
        Delete chat
      </ContextMenuItem>
    </>
  )
}

export interface BotTreeItemProps {
  bot: BotView
  chats: { home: BotChatEntry | null; chats: BotChatEntry[] }
  expanded: boolean
  active: boolean
  busy: boolean
  /** A bound session is running or a dispatched mail is being processed. */
  working?: boolean
  /** Paused bots stay listed, dimmed, with every child chat folded away. */
  paused: boolean
  /** Number of open needs_you items for the Rail subtitle badge. */
  needsYou?: number
  openChatId: string | null
  onToggle: () => void
  onSelectBot: () => void
  onRestartMainChat: () => void
  onNewChat: () => void
  onToggleEnabled: () => void
  onOpenSettings: () => void
  onOpenFolder: () => void
  onCopyPath: () => void
  onRequestDelete: () => void
  onOpenChat: (sessionId: string) => void
  onDeleteChat: (sessionId: string) => void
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
  working = false,
  paused,
  needsYou = 0,
  openChatId,
  onToggle,
  onSelectBot,
  onRestartMainChat,
  onNewChat,
  onToggleEnabled,
  onOpenSettings,
  onOpenFolder,
  onCopyPath,
  onRequestDelete,
  onOpenChat,
  onDeleteChat,
  onStartHome
}: BotTreeItemProps): React.JSX.Element {
  const listId = `bot-chats-${bot.slug}`
  const total = chats.chats.length + 1
  const chatTotal = chats.chats.length + (chats.home ? 1 : 0)
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false)
  const requestRestartMainChat = (): void => setRestartConfirmOpen(true)
  const confirmRestartMainChat = (): void => {
    setRestartConfirmOpen(false)
    onRestartMainChat()
  }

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
                ) : (
                  <>
                    {busy ? (
                      <Loader2 size={10} className="shrink-0 animate-spin" aria-hidden="true" />
                    ) : working ? (
                      <span
                        data-testid={`bot-working-${bot.slug}`}
                        className="inline-flex shrink-0 items-center"
                      >
                        <ActivityStatusMark
                          status="running"
                          size={12}
                          decorative={false}
                          label={`${bot.name} is working`}
                        />
                      </span>
                    ) : null}
                    {needsYou > 0 ? (
                      <span
                        data-testid={`bot-needs-you-${bot.slug}`}
                        className="font-medium text-orange-500 dark:text-orange-400"
                      >
                        {needsYou === 1 ? '1 needs you' : `${needsYou} need you`}
                      </span>
                    ) : busy ? (
                      'Starting…'
                    ) : (
                      chatCountLabel(chatTotal)
                    )}
                  </>
                )}
              </span>
            </span>
            <span className="relative flex shrink-0 items-center">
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
          onRestartMainChat={requestRestartMainChat}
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
          className="mt-0.5 ml-3 border-l border-border/50 pl-1.5 animate-fade-in motion-reduce:animate-none"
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
                  menu={
                    <MainChatMenuItems
                      busy={busy}
                      onOpen={() => onOpenChat(chats.home ? chats.home.id : '')}
                      onRestart={requestRestartMainChat}
                    />
                  }
                />
              ) : (
                <ContextMenu>
                  <ContextMenuTrigger asChild>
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
                          {busy ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Home size={13} />
                          )}
                        </span>
                        <RailChatTitle className="text-muted-foreground transition-colors duration-150 ease-out group-hover/bot-chat:text-foreground">
                          Main chat
                        </RailChatTitle>
                      </RailChatRow>
                    </RailChatItem>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-40">
                    <MainChatMenuItems
                      busy={busy}
                      onOpen={onStartHome}
                      onRestart={requestRestartMainChat}
                    />
                  </ContextMenuContent>
                </ContextMenu>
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
                  menu={
                    <OtherChatMenuItems
                      onOpen={() => onOpenChat(entry.id)}
                      onDelete={() => onDeleteChat(entry.id)}
                    />
                  }
                />
              ))}
            </RailChatList>
            <RailShowMore className="h-7 pl-2" />
          </RailChatGroup>
        </div>
      ) : null}
      <RestartMainChatDialog
        open={restartConfirmOpen}
        botName={bot.name}
        onCancel={() => setRestartConfirmOpen(false)}
        onConfirm={confirmRestartMainChat}
      />
    </div>
  )
}
