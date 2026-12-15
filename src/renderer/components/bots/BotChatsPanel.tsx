/**
 * Bot workspace right-panel Chats view: every real session mounted to this
 * bot, its home chat pinned first and the rest newest-first. Clicking a row
 * opens / switches to that chat's tab in the bot workspace.
 */

import { Chat, Home } from '@/components/icons'
import { SidePanelHeader } from '@/components/shell/SidePanelHeader'
import { useOpenChatSessionId } from '@/components/shell/use-project-chats'
import { chatLabel, chatsOfBot } from '@/lib/bot-chats'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

function BotChatPanelRow({
  icon,
  title,
  subtitle,
  lastActivityAt,
  active,
  onOpen
}: {
  icon: React.ReactNode
  title: string
  subtitle?: string
  lastActivityAt: number
  active: boolean
  onOpen: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={title}
      aria-current={active ? 'page' : undefined}
      data-active={active || undefined}
      className={cn(
        'group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-150 ease-out',
        active
          ? 'bg-foreground/[0.06] text-foreground'
          : 'text-secondary-foreground hover:bg-foreground/[0.04] hover:text-foreground'
      )}
    >
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn('truncate text-xs', active ? 'font-medium' : 'font-normal')}>
          {title}
        </span>
        {subtitle ? (
          <span className="truncate text-2xs text-muted-foreground">{subtitle}</span>
        ) : null}
      </span>
      {lastActivityAt > 0 ? (
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
          {formatRailRelativeTime(lastActivityAt)}
        </span>
      ) : null}
    </button>
  )
}

export function BotChatsPanel({ botSlug }: { botSlug: string }): React.JSX.Element {
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const openBotChat = useBotWorkspaceStore((state) => state.openBotChat)
  const openChatId = useOpenChatSessionId()
  const bot = bots.find((item) => item.slug === botSlug)
  const { home, chats } = chatsOfBot(sessionIndex, botSlug)
  const empty = !home && chats.length === 0

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="bot-chats-panel">
      <SidePanelHeader title="Chats" />
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
        {empty ? (
          <div className="m-auto flex max-w-xs flex-col items-center gap-1.5 px-4 text-center">
            <Chat size={18} className="text-muted-foreground" aria-hidden />
            <p className="text-xs font-medium text-foreground">No chats yet.</p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Send a message in this Bot&apos;s workspace to start its first chat.
            </p>
          </div>
        ) : (
          <>
            {home ? (
              <BotChatPanelRow
                icon={<Home size={13} aria-hidden />}
                title="Main chat"
                subtitle={chatLabel(home)}
                lastActivityAt={home.lastActivityAt}
                active={openChatId === home.id}
                onOpen={() => {
                  if (bot) openBotChat(bot, home.id)
                }}
              />
            ) : null}
            {chats.map((entry) => (
              <BotChatPanelRow
                key={entry.id}
                icon={<Chat size={13} aria-hidden />}
                title={chatLabel(entry)}
                lastActivityAt={entry.lastActivityAt}
                active={openChatId === entry.id}
                onOpen={() => {
                  if (bot) openBotChat(bot, entry.id)
                }}
              />
            ))}
          </>
        )}
      </div>
    </div>
  )
}
