import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotContextMenuContent } from '@/components/bots/BotContextMenu'
import { CreateBotDialog } from '@/components/bots/CreateBotDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Chat, ChevronDown, ChevronRight, Home, Loader2, Plus, Search, X } from '@/components/icons'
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
import { useChatLiveState, useOpenChatSessionId } from '@/components/shell/use-project-chats'
import { RAIL_SECTION_BUTTON_CLASS } from '@/components/sidebar/rail-section-header'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { FIELD_FOCUS_CLASS, FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { clipboardApi } from '@/lib/api'
import { type BotChatEntry, chatLabel, chatsOfBot } from '@/lib/bot-chats'
import { type BotView, deleteBot, openBotFolder } from '@/lib/bots-api'
import { isContextMenuKey, openContextMenuFrom } from '@/lib/context-menu-key'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useActiveBotSlug, useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { ChatRowTrail } from './project-chat-row'

/** The text under a bot's name: how many chats it has, or that it has none. */
function chatCountLabel(count: number): string {
  if (count === 0) return 'No chats'
  return count === 1 ? '1 chat' : `${count} chats`
}

/**
 * One of a bot's chats, as a compact Rail child row inside the bot's vertical
 * guide line: its icon, its title and its live status / relative time.
 */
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
  /** The row's glyph; the main chat is a house, a chat is a speech bubble. */
  icon: React.ReactNode
  /** Whether this chat is currently open in the active workspace pane. */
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

/**
 * One bot in the tree: a clean, minimal parent row (32px DiceBear avatar,
 * semibold name, muted activity summary, right-aligned timestamp) with all
 * secondary actions tucked cleanly into its right-click context menu.
 *
 * Clicking the bot enters its isolated workspace (tabs + FileExplorer root);
 * clicking the subtle chevron toggles folding its nested chat tree.
 */
function BotTreeItem({
  bot,
  chats,
  expanded,
  active,
  busy,
  paused,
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
}: {
  bot: BotView
  chats: { home: BotChatEntry | null; chats: BotChatEntry[] }
  expanded: boolean
  active: boolean
  busy: boolean
  /** Paused bots stay listed, dimmed, with every child chat folded away. */
  paused: boolean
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
}): React.JSX.Element {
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

/**
 * The Rail's `Bots` section, mounted above `Projects` inside the scrollable
 * Rail body so long lists scroll smoothly without ever overlapping the footer.
 */
export function BotsSection(): React.JSX.Element | null {
  const enabled = useAppSettingsStore((state) => state.settings.experimentalBot)
  const collapsed = useRailCollapsed()
  const openChatId = useOpenChatSessionId()
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const activeBotSlug = useActiveBotSlug()
  const busySlug = useBotWorkspaceStore((state) => state.busySlug)
  const refreshBots = useBotWorkspaceStore((state) => state.refreshBots)
  const setBots = useBotWorkspaceStore((state) => state.setBots)
  const enterBotWorkspace = useBotWorkspaceStore((state) => state.enterBotWorkspace)
  const openBotDraft = useBotWorkspaceStore((state) => state.openBotDraft)
  const openBotChat = useBotWorkspaceStore((state) => state.openBotChat)
  const openMainChat = useBotWorkspaceStore((state) => state.openMainChat)
  const setBotEnabled = useBotWorkspaceStore((state) => state.setBotEnabled)
  const removeBotWorkspace = useBotWorkspaceStore((state) => state.removeBotWorkspace)
  const openBotSettings = useSettingsModalStore((state) => state.openBot)

  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const [open, setOpen] = useState(true)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<BotView | null>(null)

  useEffect(() => {
    if (!enabled) {
      setBots([])
      return
    }
    void refreshBots()
  }, [enabled, refreshBots, setBots])

  // Refresh the Rail whenever any Settings window closes (e.g. App Preferences or Bot Settings).
  useEffect(() => {
    if (!enabled) return
    return useSettingsModalStore.subscribe((state, previous) => {
      if (previous.view !== null && state.view === null) void refreshBots()
    })
  }, [enabled, refreshBots])

  const chatsBySlug = useMemo(() => {
    const map = new Map<string, { home: BotChatEntry | null; chats: BotChatEntry[] }>()
    for (const bot of bots) map.set(bot.slug, chatsOfBot(sessionIndex, bot.slug))
    return map
  }, [bots, sessionIndex])

  if (!enabled || collapsed) return null

  const needle = query.trim().toLowerCase()
  const visible = needle
    ? bots.filter(
        (bot) => bot.name.toLowerCase().includes(needle) || bot.slug.toLowerCase().includes(needle)
      )
    : bots
  const searchingNow = needle.length > 0

  const toggle = (slug: string): void => {
    setFolded((current) => {
      const next = new Set(current)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const handleOpenFolder = async (bot: BotView): Promise<void> => {
    const outcome = await openBotFolder(bot.slug)
    if (!outcome.ok) {
      toast.error('Could not open the bot folder', { description: outcome.message })
    }
  }

  const handleCopyPath = async (bot: BotView): Promise<void> => {
    await clipboardApi.writeText(bot.folderPath)
    toast.success('Path copied')
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleteTarget(null)
    const outcome = await deleteBot(target.slug)
    if (!outcome.ok) {
      toast.error('Could not delete the bot', { description: outcome.message })
      return
    }
    toast.success(`Deleted ${target.name}`)
    removeBotWorkspace(target.slug)
  }

  return (
    <div className="flex flex-col gap-0.5 pb-1" data-testid="bots-section">
      <div className="flex h-10 w-full items-center justify-between gap-1 pt-3 pr-3 pl-3">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={open ? 'bot-tree' : undefined}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1 rounded text-left whitespace-nowrap text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground',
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
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={12} />
            </button>
          </RailTooltip>
        </span>
      </div>
      {searching && open ? (
        <div className="relative px-2 pb-1">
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
              'h-6 w-full rounded border border-field-border bg-card px-1.5 pr-6 text-xs text-foreground placeholder:text-muted-foreground pointer-coarse:text-base',
              FIELD_FOCUS_CLASS
            )}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear the search"
              className="absolute top-1/2 right-3 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
              onClick={() => setQuery('')}
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <div id="bot-tree" className="flex flex-col gap-2 pb-1">
          {visible.length === 0 ? (
            <p className="px-3 pb-1 text-xs text-muted-foreground">
              {searchingNow ? 'No bots match' : 'No bots yet.'}
            </p>
          ) : (
            visible.map((bot) => {
              const chats = chatsBySlug.get(bot.slug) ?? { home: null, chats: [] }
              const paused = bot.enabled === false
              return (
                <BotTreeItem
                  key={bot.slug}
                  bot={bot}
                  chats={chats}
                  expanded={!paused && (!folded.has(bot.slug) || searchingNow)}
                  active={activeBotSlug === bot.slug}
                  busy={busySlug === bot.slug}
                  paused={paused}
                  openChatId={openChatId}
                  onToggle={() => toggle(bot.slug)}
                  onSelectBot={() => {
                    enterBotWorkspace(bot, { openMainChat: true })
                    setFolded((current) => {
                      if (!current.has(bot.slug)) return current
                      const next = new Set(current)
                      next.delete(bot.slug)
                      return next
                    })
                  }}
                  onNewChat={() => openBotDraft(bot)}
                  onToggleEnabled={() => void setBotEnabled(bot, paused)}
                  onOpenSettings={() => openBotSettings(bot.slug)}
                  onOpenFolder={() => void handleOpenFolder(bot)}
                  onCopyPath={() => void handleCopyPath(bot)}
                  onRequestDelete={() => setDeleteTarget(bot)}
                  onOpenChat={(sessionId) => openBotChat(bot, sessionId)}
                  onStartHome={() => void openMainChat(bot)}
                />
              )
            })
          )}
        </div>
      ) : null}

      <CreateBotDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(created) => {
          void refreshBots().then(() => enterBotWorkspace(created))
        }}
      />

      <ConfirmDialog
        isOpen={deleteTarget !== null}
        title="Delete bot"
        message={
          deleteTarget
            ? `Delete ${deleteTarget.name}? Its SOUL.md, memory and skills are removed with it.`
            : ''
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
