import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import {
  Bot as BotIcon,
  Chat,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Home,
  Plus,
  Search,
  Settings,
  X
} from '@/components/icons'
import {
  RailChatGroup,
  RailChatItem,
  RailChatList,
  RailChatRow,
  RailChatTitle,
  RailShowMore
} from '@/components/shell/rail/rail-chats'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import { RAIL_LABEL_FADE_CLASS } from '@/components/shell/rail/rail-motion'
import { RailTooltip } from '@/components/shell/rail-button'
import { RAIL_ICON_BOX_CLASS } from '@/components/shell/rail-layout'
import { useChatLiveState } from '@/components/shell/use-project-chats'
import { RAIL_SECTION_BUTTON_CLASS } from '@/components/sidebar/rail-section-header'
import { FIELD_FOCUS_CLASS, FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { cachedLastSelectedAgentId } from '@/lib/agents/last-selected-agent'
import { agentForBot } from '@/lib/bot-agent'
import { type BotChatEntry, chatLabel, chatsOfBot } from '@/lib/bot-chats'
import { type BotView, listBots, openBotFolder } from '@/lib/bots-api'
import { logFrontendError } from '@/lib/log-api'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { type BotPage, BotWorkspaceDialog } from '../settings/bots/BotWorkspaceDialog'
import { ChatRowTrail } from './project-chat-row'

/** A 20px icon action at the end of a row (new chat, folder, settings). */
const ROW_ACTION_CLASS =
  'inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground'

/** The text under a bot's name: how many chats it has, or that it has none. */
function chatCountLabel(count: number): string {
  if (count === 0) return 'No chats'
  return count === 1 ? '1 chat' : `${count} chats`
}

/**
 * One of a bot's chats, as a Rail row: its icon, its title and its time.
 *
 * The row is the tree's child of the bot's row, so it keeps the nested fill
 * and the same live marks as any other chat: a running turn spins, a finished
 * one waits with a dot.
 */
function BotChatRow({
  index,
  title,
  sessionId,
  lastActivityAt,
  icon,
  onOpen
}: {
  index: number
  title: string
  sessionId: string
  lastActivityAt: number
  /** The row's glyph; the main chat is a house, a chat is a speech bubble. */
  icon: React.ReactNode
  onOpen: () => void
}): React.JSX.Element {
  const { liveState } = useChatLiveState(sessionId)
  return (
    <RailChatItem index={index}>
      <RailChatRow nested aria-label={title} onClick={onOpen}>
        <span
          data-rail-icon-column
          aria-hidden="true"
          className={cn(RAIL_ICON_BOX_CLASS, 'relative text-muted-foreground')}
        >
          {icon}
        </span>
        <RailChatTitle>{title}</RailChatTitle>
        <span className="flex shrink-0 items-center">
          <ChatRowTrail variant="rail" liveState={liveState} lastActivityAt={lastActivityAt} />
        </span>
      </RailChatRow>
    </RailChatItem>
  )
}

/**
 * One bot in the tree: its row, and under it the chats it has.
 *
 * The row is what the bot is (avatar, name, how many chats, when it last ran);
 * the chat under the row says what the conversation is. The chevron opens and
 * closes the list; clicking the row opens the bot's own page. Its three
 * actions — new chat, open the folder, settings — sit at the row's end and
 * appear on hover or focus, like every other Rail row's.
 */
function BotTreeItem({
  bot,
  chats,
  expanded,
  busy,
  onToggle,
  onOpen,
  onNewChat,
  onOpenFolder,
  onOpenSettings,
  onOpenChat,
  onStartHome
}: {
  bot: BotView
  chats: { home: BotChatEntry | null; chats: BotChatEntry[] }
  expanded: boolean
  busy: boolean
  onToggle: () => void
  onOpen: () => void
  onNewChat: () => void
  onOpenFolder: () => void
  onOpenSettings: () => void
  onOpenChat: (sessionId: string) => void
  onStartHome: () => void
}): React.JSX.Element {
  const listId = `bot-chats-${bot.slug}`
  const total = chats.chats.length + 1
  // The bot's time is its newest chat's time: with no chat there is nothing to
  // date, and the row says so rather than showing a made-up "now".
  const newest = Math.max(
    chats.home?.lastActivityAt ?? 0,
    ...chats.chats.map((c) => c.lastActivityAt)
  )
  const time = newest > 0 ? formatRailRelativeTime(newest) : ''

  return (
    <div data-testid={`bot-item-${bot.slug}`}>
      <div
        className={cn(
          'group relative flex w-full items-center gap-1 rounded-lg pr-1 transition-colors duration-150 ease-out',
          'hover:bg-row-hover focus-within:bg-row-hover'
        )}
      >
        {/* The row's own control fills it, under its content (which lets
            pointer events through), so the chevron and the actions are its
            siblings and not controls inside a control. */}
        <button
          type="button"
          onClick={onOpen}
          className={cn('absolute inset-0 rounded-lg focus-visible:ring-inset', FOCUS_RING_CLASS)}
          aria-label={`Open ${bot.name}`}
        />
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-label={`${expanded ? 'Hide' : 'Show'} chats of ${bot.name}`}
          className={cn(
            'relative inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground',
            'transition-colors duration-150 ease-out hover:text-foreground',
            FOCUS_RING_CLASS
          )}
        >
          <ChevronRight
            size={14}
            aria-hidden="true"
            className={cn(
              'transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
              expanded && 'rotate-90'
            )}
          />
        </button>
        <span className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-2 py-1.5">
          <span
            aria-hidden="true"
            className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-muted text-2xs font-medium uppercase text-muted-foreground"
          >
            {bot.name.slice(0, 1) || <BotIcon size={12} />}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-xs font-medium text-secondary-foreground transition-colors duration-150 ease-out group-hover:text-foreground">
              {bot.name}
            </span>
            <span className="truncate text-xs leading-4 text-muted-foreground">
              {chatCountLabel(chats.chats.length + (chats.home ? 1 : 0))}
            </span>
          </span>
          {time ? (
            <span
              className={cn(
                'shrink-0 text-2xs tabular-nums text-muted-foreground',
                RAIL_LABEL_FADE_CLASS,
                'group-hover:invisible group-focus-within:invisible'
              )}
            >
              {time}
            </span>
          ) : null}
        </span>
        <span className="relative flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 ease-out group-hover:opacity-100 group-focus-within:opacity-100">
          <RailTooltip label={`New chat as ${bot.name}`}>
            <button
              type="button"
              onClick={onNewChat}
              disabled={busy}
              aria-label={`New chat as ${bot.name}`}
              className={cn(ROW_ACTION_CLASS, FOCUS_RING_CLASS)}
            >
              <Plus size={12} aria-hidden="true" />
            </button>
          </RailTooltip>
          <RailTooltip label="Open folder">
            <button
              type="button"
              onClick={onOpenFolder}
              aria-label={`Open ${bot.name} folder`}
              className={cn(ROW_ACTION_CLASS, FOCUS_RING_CLASS)}
            >
              <FolderOpen size={12} aria-hidden="true" />
            </button>
          </RailTooltip>
          <RailTooltip label="Bot settings">
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label={`${bot.name} settings`}
              className={cn(ROW_ACTION_CLASS, FOCUS_RING_CLASS)}
            >
              <Settings size={12} aria-hidden="true" />
            </button>
          </RailTooltip>
        </span>
      </div>
      {expanded ? (
        <div id={listId}>
          <RailChatGroup total={total}>
            <RailChatList aria-label={`${bot.name} chats`}>
              {chats.home ? (
                <BotChatRow
                  index={0}
                  title="Main chat"
                  sessionId={chats.home.id}
                  lastActivityAt={chats.home.lastActivityAt}
                  icon={<Home size={14} />}
                  onOpen={() => onOpenChat(chats.home ? chats.home.id : '')}
                />
              ) : (
                <RailChatItem index={0}>
                  <RailChatRow
                    nested
                    aria-label="Start the main chat"
                    disabled={busy}
                    onClick={onStartHome}
                  >
                    <span
                      data-rail-icon-column
                      aria-hidden="true"
                      className={cn(RAIL_ICON_BOX_CLASS, 'relative text-muted-foreground')}
                    >
                      <Home size={14} />
                    </span>
                    <RailChatTitle className="text-muted-foreground">Main chat</RailChatTitle>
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
                  icon={<Chat size={14} />}
                  onOpen={() => onOpenChat(entry.id)}
                />
              ))}
            </RailChatList>
            <RailShowMore nested className="pl-9" />
          </RailChatGroup>
        </div>
      ) : null}
    </div>
  )
}

/**
 * The Rail's `Bots` section: a tree of the bots, each with its own chats.
 *
 * One bot is one row — avatar, name, how many chats it has, when it last ran —
 * with a chevron that lists its chats under it: the main chat first (started on
 * the first click when it does not exist yet), then the rest newest first. The
 * row's actions start a new chat, open the bot's folder or open its page.
 *
 * A paused bot (`enabled: false`) is not offered here; the Experimental
 * settings page still lists it, where it can be turned back on. Mounted only
 * while `experimentalBot` is on, so the off state leaves no row, no header and
 * no divider behind.
 */
export function BotsSection(): React.JSX.Element | null {
  const enabled = useAppSettingsStore((state) => state.settings.experimentalBot)
  const collapsed = useRailCollapsed()
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const agentConfigs = useAcpStore((state) => state.agentConfigs)
  const [bots, setBots] = useState<BotView[]>([])
  // Open by default, like Orca: a bot shows its main chat and recent chats
  // until the user folds it. Storing the folded ones (not the open ones) means
  // a new bot arrives open.
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const [open, setOpen] = useState(true)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [busySlug, setBusySlug] = useState<string | null>(null)
  const [editor, setEditor] = useState<{ bot: BotView | null; page: BotPage } | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    const outcome = await listBots()
    if (!outcome.ok) {
      toast.error('Could not read the bots', { description: outcome.message })
      return
    }
    const next = outcome.data ?? []
    setBots(next)
    // An open bot page keeps its place and its edits; its card shows the bot as
    // it is now.
    setEditor((current) => {
      if (!current?.bot) return current
      const fresh = next.find((bot) => bot.slug === current.bot?.slug)
      return fresh ? { ...current, bot: fresh } : null
    })
  }, [])

  useEffect(() => {
    if (!enabled) {
      setBots([])
      return
    }
    void refresh()
  }, [enabled, refresh])

  // The settings modal is where a bot is created, renamed or deleted: when it
  // closes, the list on the Rail may be stale.
  useEffect(() => {
    if (!enabled) return
    return useSettingsModalStore.subscribe((state, previous) => {
      if (previous.view !== null && state.view === null) void refresh()
    })
  }, [enabled, refresh])

  const chatsBySlug = useMemo(() => {
    const map = new Map<string, { home: BotChatEntry | null; chats: BotChatEntry[] }>()
    for (const bot of bots) map.set(bot.slug, chatsOfBot(sessionIndex, bot.slug))
    return map
  }, [bots, sessionIndex])

  // The narrow Rail has no room for a row's text and buttons, so the section
  // is absent there rather than overflowing.
  if (!enabled || collapsed) return null

  const offered = bots.filter((bot) => bot.enabled !== false)
  const needle = query.trim().toLowerCase()
  const visible = needle
    ? offered.filter(
        (bot) => bot.name.toLowerCase().includes(needle) || bot.slug.toLowerCase().includes(needle)
      )
    : offered
  const searchingNow = needle.length > 0

  const toggle = (slug: string): void => {
    setFolded((current) => {
      const next = new Set(current)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const startChat = async (bot: BotView, home: boolean): Promise<void> => {
    // A custom-API bot has no agent of its own; the host overlays its provider
    // on OpenCode, so that is the config to spawn rather than whichever agent
    // the last unrelated chat happened to use.
    const agentConfigId = agentForBot(bot.engineBinding, agentConfigs, cachedLastSelectedAgentId())
    if (!agentConfigId) {
      toast.error('Choose an agent for this bot first')
      return
    }
    setBusySlug(bot.slug)
    try {
      const sessionId = await useAcpStore
        .getState()
        .startChat(agentConfigId, bot.defaultWorkingDir || bot.folderPath, undefined, '', {
          botSlug: bot.slug,
          botHome: home
        })
      useWorkspaceStore.getState().addAgentChatTab(sessionId)
      setEditor(null)
    } catch (error) {
      void logFrontendError({
        level: 'error',
        source: 'BotsSection.startChat',
        message: `Could not start a chat as ${bot.slug} (${String(error)})`
      })
      toast.error('Could not start the chat', {
        description: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setBusySlug(null)
    }
  }

  const openFolder = async (bot: BotView): Promise<void> => {
    const outcome = await openBotFolder(bot.slug)
    if (!outcome.ok) {
      toast.error('Could not open the bot folder', { description: outcome.message })
    }
  }

  const openChat = (sessionId: string): void => {
    setEditor(null)
    useWorkspaceStore.getState().addAgentChatTab(sessionId)
  }

  return (
    <div className="flex flex-col gap-0.5" data-testid="bots-section">
      <div className="flex h-10 w-full items-center justify-between gap-1 pt-3 pr-3 pl-3">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={open ? 'bot-tree' : undefined}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1 rounded text-left whitespace-nowrap',
            FOCUS_RING_CLASS
          )}
        >
          {open ? (
            <ChevronDown size={14} aria-hidden="true" />
          ) : (
            <ChevronRight size={14} aria-hidden="true" />
          )}
          <h3 className="label-panel min-w-0 truncate">Bots</h3>
        </button>
        <span className="flex items-center">
          <RailTooltip label="Search bots">
            <button
              type="button"
              className={RAIL_SECTION_BUTTON_CLASS}
              aria-label="Search bots"
              aria-pressed={searching}
              onClick={() => {
                setSearching((value) => !value)
                if (searching) setQuery('')
              }}
            >
              <Search size={12} />
            </button>
          </RailTooltip>
          <RailTooltip label="New bot">
            <button
              type="button"
              className={RAIL_SECTION_BUTTON_CLASS}
              aria-label="New bot"
              onClick={() => setEditor({ bot: null, page: 'home' })}
            >
              <Plus size={12} />
            </button>
          </RailTooltip>
        </span>
      </div>
      {searching && open ? (
        <div className="relative px-3 pb-1">
          <input
            aria-label="Filter the bots"
            type="text"
            value={query}
            placeholder="Search bots"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              setQuery('')
              setSearching(false)
            }}
            className={cn(
              'h-6 w-full rounded border border-border bg-card px-1.5 pr-6 text-xs text-foreground placeholder:text-muted-foreground pointer-coarse:text-base',
              FIELD_FOCUS_CLASS
            )}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear the search"
              className="absolute top-1/2 right-3.5 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
              onClick={() => setQuery('')}
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <div id="bot-tree" className="flex flex-col gap-0.5 px-1.5 pb-1">
          {visible.length === 0 ? (
            <p className="px-2.5 pb-1 text-xs text-muted-foreground">
              {searchingNow
                ? 'No bots match'
                : offered.length === 0 && bots.length > 0
                  ? 'Every bot is paused'
                  : 'No bots yet.'}
            </p>
          ) : (
            visible.map((bot) => {
              const chats = chatsBySlug.get(bot.slug) ?? { home: null, chats: [] }
              return (
                <BotTreeItem
                  key={bot.slug}
                  bot={bot}
                  chats={chats}
                  expanded={!folded.has(bot.slug) || searchingNow}
                  busy={busySlug === bot.slug}
                  onToggle={() => toggle(bot.slug)}
                  onOpen={() => setEditor({ bot, page: 'home' })}
                  onNewChat={() => void startChat(bot, false)}
                  onOpenFolder={() => void openFolder(bot)}
                  onOpenSettings={() => setEditor({ bot, page: 'settings' })}
                  onOpenChat={openChat}
                  onStartHome={() => void startChat(bot, true)}
                />
              )
            })
          )}
        </div>
      ) : null}
      <BotWorkspaceDialog
        open={editor !== null}
        bot={editor?.bot ?? null}
        initialPage={editor?.page ?? 'home'}
        onClose={() => setEditor(null)}
        onSaved={() => void refresh()}
        onStartChat={(home) => {
          if (editor?.bot) void startChat(editor.bot, home)
        }}
        onOpenChat={openChat}
        onOpenFolder={(bot) => void openFolder(bot)}
      />
    </div>
  )
}
