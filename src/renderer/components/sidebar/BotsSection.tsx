import { CreateBotDialog } from '@/components/bots/CreateBotDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ChevronDown, ChevronRight, Plus, Search } from '@/components/icons'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import { RailTooltip } from '@/components/shell/rail-button'
import { RAIL_SECTION_BUTTON_CLASS } from '@/components/sidebar/rail-section-header'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { needsYouCount } from '@/lib/bot-items-api'
import { cn } from '@/lib/utils'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { BotsSearchBar } from './bots/BotsSearchBar'
import { BotTreeItem } from './bots/BotTreeItem'
import { useBotsSection } from './bots/use-bots-section'

/**
 * The Rail's `Bots` section, mounted above `Projects` inside the scrollable
 * Rail body so long lists scroll smoothly without ever overlapping the footer.
 */
export function BotsSection(): React.JSX.Element | null {
  const collapsed = useRailCollapsed()
  const section = useBotsSection()
  const itemsBySlug = useBotItemsStore((state) => state.itemsBySlug)
  const {
    open,
    setOpen,
    searching,
    query,
    setQuery,
    createOpen,
    setCreateOpen,
    deleteTarget,
    setDeleteTarget,
    activeBotSlug,
    busySlug,
    openChatId,
    folded,
    visible,
    chatsBySlug,
    searchingNow
  } = section

  if (collapsed) return null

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
              onClick={section.toggleSearch}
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
        <BotsSearchBar
          query={query}
          onQueryChange={setQuery}
          onClose={() => section.toggleSearch()}
        />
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
                  needsYou={needsYouCount(itemsBySlug[bot.slug])}
                  openChatId={openChatId}
                  onToggle={() => section.toggleFolded(bot.slug)}
                  onSelectBot={() => section.selectBot(bot)}
                  onNewChat={() => section.newChat(bot)}
                  onToggleEnabled={() => section.toggleEnabled(bot, paused)}
                  onOpenSettings={() => section.openSettings(bot)}
                  onOpenFolder={() => void section.openFolder(bot)}
                  onCopyPath={() => void section.copyPath(bot)}
                  onRequestDelete={() => section.requestDelete(bot)}
                  onOpenChat={(sessionId) => section.openChat(bot, sessionId)}
                  onStartHome={() => section.startHome(bot)}
                />
              )
            })
          )}
        </div>
      ) : null}

      <CreateBotDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={section.createdBot}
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
        onConfirm={() => void section.confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
