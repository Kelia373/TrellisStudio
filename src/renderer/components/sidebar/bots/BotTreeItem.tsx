import { useState } from 'react'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotContextMenuContent } from '@/components/bots/BotContextMenu'
import {
  BOT_CHAT_MENU_LABELS,
  BotChatMenuItems,
  BotChatRow
} from '@/components/bots/chats/BotChatRow'
import { RestartMainChatDialog } from '@/components/bots/RestartMainChatDialog'
import { ActivityStatusMark } from '@/components/chat/activity-row/ActivityStatusRow'
import { ChevronRight, Home, Loader2 } from '@/components/icons'
import {
  RailChatGroup,
  RailChatItem,
  RailChatList,
  RailChatRow,
  RailChatTitle,
  RailShowMore
} from '@/components/shell/rail/rail-chats'
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { type BotChatEntry, chatLabel } from '@/lib/bot-chats'
import type { BotView } from '@/lib/bots-api'
import { isContextMenuKey, openContextMenuFrom } from '@/lib/context-menu-key'
import { cn } from '@/lib/utils'
import { WorkspaceRow } from '../workspace-row'

/** The text under a bot's name: how many chats it has, or that it has none. */
function chatCountLabel(count: number): string {
  if (count === 0) return 'No chats'
  return count === 1 ? '1 chat' : `${count} chats`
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
          <div>
            <WorkspaceRow
              active={active}
              ariaLabel={`Open ${bot.name}`}
              onActivate={onSelectBot}
              onActivateKeyDown={(event) => {
                if (!isContextMenuKey(event)) return
                event.preventDefault()
                openContextMenuFrom(event.currentTarget)
              }}
              icon={
                <>
                  <BotAvatar avatar={bot.avatar} seed={bot.slug} size="md" />
                  {!expanded && !paused ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full border border-border bg-card text-muted-foreground"
                    >
                      <ChevronRight size={9} />
                    </span>
                  ) : null}
                </>
              }
              iconClassName={cn('inline-flex', paused && 'opacity-60 grayscale')}
              className={cn(
                'gap-2.5 px-2 py-1.5',
                'transition-colors duration-150 ease-out',
                active
                  ? 'bg-foreground/[0.06] ring-1 ring-inset ring-foreground/[0.08]'
                  : 'hover:bg-row-hover focus-within:bg-row-hover'
              )}
              toggle={
                !paused
                  ? {
                      expanded,
                      onToggle,
                      label: `${expanded ? 'Hide' : 'Show'} chats of ${bot.name}`,
                      controlsId: listId
                    }
                  : undefined
              }
            >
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
            </WorkspaceRow>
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
                  variant="rail"
                  index={0}
                  title="Main chat"
                  isHome
                  sessionId={chats.home.id}
                  lastActivityAt={chats.home.lastActivityAt}
                  active={active && openChatId === chats.home.id}
                  onOpen={() => onOpenChat(chats.home ? chats.home.id : '')}
                  menu={
                    <BotChatMenuItems
                      kind="main"
                      busy={busy}
                      labels={BOT_CHAT_MENU_LABELS.tree}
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
                    <BotChatMenuItems
                      kind="main"
                      busy={busy}
                      labels={BOT_CHAT_MENU_LABELS.tree}
                      onOpen={onStartHome}
                      onRestart={requestRestartMainChat}
                    />
                  </ContextMenuContent>
                </ContextMenu>
              )}
              {chats.chats.map((entry, offset) => (
                <BotChatRow
                  key={entry.id}
                  variant="rail"
                  index={offset + 1}
                  title={chatLabel(entry)}
                  kind={entry.botSessionKind}
                  sessionId={entry.id}
                  lastActivityAt={entry.lastActivityAt}
                  active={active && openChatId === entry.id}
                  onOpen={() => onOpenChat(entry.id)}
                  menu={
                    <BotChatMenuItems
                      kind="chat"
                      labels={BOT_CHAT_MENU_LABELS.tree}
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
