import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { LayoutGroup, Reorder } from 'framer-motion'
import { useCallback, useMemo, useState } from 'react'
import { CreateBotDialog, type CreateBotDialogMode } from '@/components/bots/CreateBotDialog'
import { GroupFormDialog } from '@/components/bots/GroupFormDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Plus, Search, SlidersHorizontal } from '@/components/icons'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import { RailTooltip } from '@/components/shell/rail-button'
import { RAIL_SECTION_BUTTON_CLASS } from '@/components/sidebar/rail-section-header'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { MENU_ITEM_CLASS, MENU_PICKED_CLASS } from '@/components/ui/menu-styles'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { chatLabel } from '@/lib/bot-chats'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import { needsYouCount } from '@/lib/bot-items-api'
import { workingBotSlugs } from '@/lib/bot-working'
import type { BotView } from '@/lib/bots-api'
import { logFrontendError } from '@/lib/log-api'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotMailStore } from '@/stores/bot-mail-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { BotGroupRow } from './bots/BotGroupRow'
import { BotsSearchBar } from './bots/BotsSearchBar'
import { BotTreeItem } from './bots/BotTreeItem'
import { botSortMetadata, groupSortMetadata, latestTimestamp } from './bots/bots-sort'
import { useBotGroupsRail } from './bots/use-bot-groups-rail'
import { type UseBotsSectionResult, useBotsSection } from './bots/use-bots-section'
import { RailSectionBlock, type RailSectionLayoutProps } from './rail-sections/RailSectionBlock'
import { useDragLift } from './use-drag-lift'

export type BotsDisplaySortMode = 'manual' | 'recent' | 'name'

export const BOTS_SORT_STORAGE_KEY = 'trellis:bots-sort-mode'
export const BOTS_MANUAL_ORDER_STORAGE_KEY = 'trellis:bots-manual-order'
export const BOTS_HIDE_PAUSED_STORAGE_KEY = 'trellis:bots-hide-paused'

const INSTANT_LAYOUT = { layout: { duration: 0 } } as const

const BOTS_DISPLAY_SORT_OPTIONS: readonly {
  value: BotsDisplaySortMode
  label: string
}[] = [
  { value: 'manual', label: '手动' },
  { value: 'recent', label: '最近活动' },
  { value: 'name', label: '按名称排序' }
]

const NAME_COLLATOR = new Intl.Collator('zh-Hans-CN', {
  numeric: true,
  sensitivity: 'base'
})

function readStoredSortMode(): BotsDisplaySortMode {
  try {
    const raw = globalThis.localStorage?.getItem(BOTS_SORT_STORAGE_KEY)
    if (raw === 'manual' || raw === 'recent' || raw === 'name') return raw
    return 'recent'
  } catch {
    return 'recent'
  }
}

function writeStoredSortMode(mode: BotsDisplaySortMode): void {
  try {
    globalThis.localStorage?.setItem(BOTS_SORT_STORAGE_KEY, mode)
  } catch {
    void logFrontendError({
      level: 'warn',
      source: 'BotsSection',
      message: 'Could not persist bot sort mode'
    })
  }
}

function readStoredManualOrder(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(BOTS_MANUAL_ORDER_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue
      seen.add(item)
      result.push(item)
    }
    return result
  } catch {
    return []
  }
}

function writeStoredManualOrder(order: readonly string[]): void {
  try {
    globalThis.localStorage?.setItem(BOTS_MANUAL_ORDER_STORAGE_KEY, JSON.stringify(order))
  } catch {
    void logFrontendError({
      level: 'warn',
      source: 'BotsSection',
      message: 'Could not persist manual bot order'
    })
  }
}

function readStoredHidePaused(): boolean {
  try {
    return globalThis.localStorage?.getItem(BOTS_HIDE_PAUSED_STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

function writeStoredHidePaused(value: boolean): void {
  try {
    globalThis.localStorage?.setItem(BOTS_HIDE_PAUSED_STORAGE_KEY, value ? 'true' : 'false')
  } catch {
    // Restricted storage keeps preference in memory for this session.
  }
}

function buildFullManualOrder(
  allIds: readonly string[],
  manualOrder: readonly string[],
  sortMode: BotsDisplaySortMode
): string[] {
  if (sortMode === 'manual' && manualOrder.length > 0) {
    const known = new Set(manualOrder)
    return [...manualOrder, ...allIds.filter((id) => !known.has(id))]
  }
  const allSet = new Set(allIds)
  return [...allIds, ...manualOrder.filter((id) => !allSet.has(id))]
}

/**
 * Reorders only the currently visible entries within their original slot
 * indices in `fullOrder`, keeping every hidden or search-filtered entry locked
 * in its exact original slot.
 */
function reorderVisibleInFullOrder(
  fullOrder: readonly string[],
  nextVisibleIds: readonly string[]
): string[] {
  const visible = new Set(nextVisibleIds)
  let index = 0
  return fullOrder.map((id) => (visible.has(id) ? nextVisibleIds[index++] : id))
}

type BotEntry = {
  kind: 'bot'
  id: string
  name: string
  recentConversationAt: number | null
  myRecentMessageAt: number | null
  recentActivityAt: number | null
  bot: BotView
  chats: UseBotsSectionResult['chatsBySlug'] extends Map<string, infer T> ? T : never
}

type GroupEntry = {
  kind: 'group'
  id: string
  name: string
  recentConversationAt: number | null
  myRecentMessageAt: number | null
  recentActivityAt: number | null
  group: BotGroup
  home: BotGroupHome | undefined
}

type DisplayEntry = BotEntry | GroupEntry

function sortDisplayEntries(
  entries: readonly DisplayEntry[],
  mode: BotsDisplaySortMode,
  manualOrder: readonly string[]
): DisplayEntry[] {
  if (mode === 'manual') {
    const rank = new Map<string, number>()
    manualOrder.forEach((id, index) => {
      rank.set(id, index)
    })
    return entries
      .map((entry, index) => ({ entry, index, rank: rank.get(entry.id) }))
      .sort((left, right) => {
        if (left.rank !== undefined && right.rank !== undefined) return left.rank - right.rank
        if (left.rank !== undefined) return -1
        if (right.rank !== undefined) return 1
        return left.index - right.index
      })
      .map(({ entry }) => entry)
  }

  if (mode === 'name') {
    return entries
      .map((entry, index) => ({ entry, index }))
      .sort((left, right) => {
        const byName =
          NAME_COLLATOR.compare(left.entry.name, right.entry.name) ||
          NAME_COLLATOR.compare(left.entry.id, right.entry.id)
        return byName || left.index - right.index
      })
      .map(({ entry }) => entry)
  }

  // `recent`: newest real activity timestamp first; missing timestamps keep original order at bottom.
  return entries
    .map((entry, index) => ({
      entry,
      index,
      time: latestTimestamp([entry.recentActivityAt, entry.recentConversationAt])
    }))
    .sort((left, right) => {
      if (left.time === null && right.time === null) return left.index - right.index
      if (left.time === null) return 1
      if (right.time === null) return -1
      if (left.time !== right.time) return right.time - left.time
      return left.index - right.index
    })
    .map(({ entry }) => entry)
}

/**
 * The Rail's `Bots` section: bots and collaborative groups share one sorted
 * list under a single header. Supports manual drag-and-drop ordering, recent
 * activity / name sorting, and hiding paused bots — all persisted locally.
 */
export interface BotsSectionProps {
  /** Set when the section lives in the shared rail-sections stack. */
  layout?: RailSectionLayoutProps
}

export function BotsSection({ layout }: BotsSectionProps = {}): React.JSX.Element | null {
  const collapsed = useRailCollapsed()
  const section = useBotsSection()
  const groupRail = useBotGroupsRail()
  const [sortMode, setSortMode] = useState<BotsDisplaySortMode>(readStoredSortMode)
  const [manualOrder, setManualOrder] = useState<string[]>(readStoredManualOrder)
  const [hidePaused, setHidePaused] = useState<boolean>(readStoredHidePaused)
  const { liftedId, lift, release, settle } = useDragLift()
  const layoutTransition = liftedId === null ? INSTANT_LAYOUT : undefined
  const [chatDeleteTarget, setChatDeleteTarget] = useState<{
    id: string
    title: string
  } | null>(null)
  const [createInitialMode, setCreateInitialMode] = useState<CreateBotDialogMode>('blank')

  const itemsBySlug = useBotItemsStore((state) => state.itemsBySlug)
  const messagesBySession = useAcpStore((state) => state.messages)
  const sessions = useAcpStore((state) => state.sessions)
  const activitySessions = useChatActivityStore((state) => state.sessions)
  const mailsById = useBotMailStore((state) => state.mailsById)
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
    bots,
    sessionIndex,
    activeBotSlug,
    busySlug,
    openChatId,
    folded,
    visible,
    chatsBySlug,
    searchingNow
  } = section

  const botsBySlug = useMemo(() => new Map(bots.map((bot) => [bot.slug, bot] as const)), [bots])
  const workingSlugs = useMemo(
    () =>
      workingBotSlugs({
        bots,
        sessionIndex,
        sessions,
        activity: activitySessions,
        mails: Object.values(mailsById)
      }),
    [activitySessions, bots, mailsById, sessionIndex, sessions]
  )
  const needle = query.trim().toLowerCase()
  const filteredGroups = useMemo(() => {
    if (!needle) return groupRail.groups
    return groupRail.groups.filter((group) => {
      const memberText = group.members
        .map((member) => `${member.botSlug} ${botsBySlug.get(member.botSlug)?.name ?? ''}`)
        .join(' ')
      return [group.name, group.slug, group.description, memberText].some((value) =>
        value.toLowerCase().includes(needle)
      )
    })
  }, [botsBySlug, groupRail.groups, needle])

  const hiddenPausedCount = useMemo(
    () => (hidePaused ? visible.filter((bot) => bot.enabled === false).length : 0),
    [hidePaused, visible]
  )

  const visibleBotsAfterFilter = useMemo(
    () => (hidePaused ? visible.filter((bot) => bot.enabled !== false) : visible),
    [hidePaused, visible]
  )

  const allEntries = useMemo(() => {
    const botEntries: BotEntry[] = bots.map((bot) => {
      const chats = chatsBySlug.get(bot.slug) ?? { home: null, chats: [] }
      return {
        kind: 'bot',
        id: `bot:${bot.slug}`,
        name: bot.name,
        ...botSortMetadata({
          slug: bot.slug,
          chats,
          sessions: sessionIndex,
          messagesBySession: messagesBySession ?? {}
        }),
        bot,
        chats
      }
    })
    const groupEntries: GroupEntry[] = groupRail.groups.map((group) => ({
      kind: 'group',
      id: `group:${group.id}`,
      name: group.name,
      ...groupSortMetadata({ group, home: groupRail.homesByGroup[group.id] }),
      group,
      home: groupRail.homesByGroup[group.id]
    }))
    return sortDisplayEntries([...botEntries, ...groupEntries], sortMode, manualOrder)
  }, [
    bots,
    chatsBySlug,
    groupRail.groups,
    groupRail.homesByGroup,
    manualOrder,
    messagesBySession,
    sessionIndex,
    sortMode
  ])

  const visibleEntryIds = useMemo(() => {
    const ids = new Set<string>()
    for (const bot of visibleBotsAfterFilter) ids.add(`bot:${bot.slug}`)
    for (const group of filteredGroups) ids.add(`group:${group.id}`)
    return ids
  }, [filteredGroups, visibleBotsAfterFilter])

  const entries = useMemo(
    () => allEntries.filter((entry) => visibleEntryIds.has(entry.id)),
    [allEntries, visibleEntryIds]
  )

  const handleSortModeChange = useCallback(
    (next: BotsDisplaySortMode) => {
      if (next === 'manual' && manualOrder.length === 0 && allEntries.length > 0) {
        const snapshot = allEntries.map((entry) => entry.id)
        setManualOrder(snapshot)
        writeStoredManualOrder(snapshot)
      }
      setSortMode(next)
      writeStoredSortMode(next)
    },
    [allEntries, manualOrder.length]
  )

  const handleHidePausedChange = useCallback((next: boolean) => {
    setHidePaused(next)
    writeStoredHidePaused(next)
  }, [])

  const visibleIds = entries.map((entry) => entry.id)
  const handleReorder = (nextVisibleIds: string[]): void => {
    if (nextVisibleIds.every((id, index) => id === visibleIds[index])) return

    const fullOrder = buildFullManualOrder(
      allEntries.map((entry) => entry.id),
      manualOrder,
      sortMode
    )
    const nextOrder = reorderVisibleInFullOrder(fullOrder, nextVisibleIds)
    setManualOrder(nextOrder)
    writeStoredManualOrder(nextOrder)
    if (sortMode !== 'manual') {
      setSortMode('manual')
      writeStoredSortMode('manual')
    }
  }

  if (collapsed) return null

  const sectionCollapsed = layout?.collapsed ?? !open
  const toggleSectionCollapsed = layout?.onToggleCollapse ?? (() => setOpen((value) => !value))
  const filterMenuTooltip = hidePaused ? 'Bot 选项与筛选（已隐藏已暂停）' : 'Bot 选项与筛选'

  const renderEntry = (entry: DisplayEntry): React.JSX.Element => {
    if (entry.kind === 'group') {
      return (
        <BotGroupRow
          group={entry.group}
          home={entry.home}
          readAt={groupRail.readAtByGroup[entry.group.id] ?? 0}
          activeGroupId={groupRail.activeGroupId}
          botsBySlug={botsBySlug}
          onEnter={groupRail.enterGroupWorkspace}
          onEdit={groupRail.setEditTarget}
          onDelete={groupRail.setDeleteTarget}
        />
      )
    }
    const { bot, chats } = entry
    const paused = bot.enabled === false
    return (
      <BotTreeItem
        bot={bot}
        chats={chats}
        expanded={!paused && (!folded.has(bot.slug) || searchingNow)}
        active={activeBotSlug === bot.slug}
        busy={busySlug === bot.slug}
        working={workingSlugs.has(bot.slug)}
        paused={paused}
        needsYou={needsYouCount(itemsBySlug[bot.slug])}
        openChatId={openChatId}
        onToggle={() => section.toggleFolded(bot.slug)}
        onSelectBot={() => section.selectBot(bot)}
        onRestartMainChat={() => section.restartMainChat(bot)}
        onNewChat={() => section.newChat(bot)}
        onToggleEnabled={() => section.toggleEnabled(bot, paused)}
        onOpenSettings={() => section.openSettings(bot)}
        onOpenFolder={() => void section.openFolder(bot)}
        onCopyPath={() => void section.copyPath(bot)}
        onRequestDelete={() => section.requestDelete(bot)}
        onOpenChat={(sessionId) => section.openChat(bot, sessionId)}
        onDeleteChat={(sessionId) => {
          const target = sessionIndex.find((item) => item.id === sessionId)
          setChatDeleteTarget({
            id: sessionId,
            title: target ? chatLabel(target) : ''
          })
        }}
        onStartHome={() => section.startHome(bot)}
      />
    )
  }

  const headerActions = (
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

      <DropdownMenu>
        <RailTooltip label={filterMenuTooltip}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(RAIL_SECTION_BUTTON_CLASS, 'relative', hidePaused && 'text-foreground')}
              aria-label="Bot 选项与筛选"
              data-testid="bots-sort-menu"
              data-filter-active={hidePaused ? 'true' : undefined}
            >
              <SlidersHorizontal size={14} className="size-3.5" />
              {hidePaused ? (
                <span
                  aria-hidden="true"
                  data-testid="bots-filter-active-dot"
                  className="pointer-events-none absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary"
                />
              ) : null}
            </button>
          </DropdownMenuTrigger>
        </RailTooltip>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuLabel>Bot 选项</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={sortMode}
            onValueChange={(value) => {
              if (value === 'manual' || value === 'recent' || value === 'name') {
                handleSortModeChange(value)
              }
            }}
          >
            {BOTS_DISPLAY_SORT_OPTIONS.map((option) => (
              <DropdownMenuPrimitive.RadioItem
                key={option.value}
                value={option.value}
                data-testid={`bots-sort-${option.value}`}
                className={cn(
                  MENU_ITEM_CLASS,
                  MENU_PICKED_CLASS,
                  'data-[state=checked]:font-medium'
                )}
              >
                {option.label}
              </DropdownMenuPrimitive.RadioItem>
            ))}
          </DropdownMenuRadioGroup>

          <DropdownMenuSeparator />

          <DropdownMenuLabel>筛选条件</DropdownMenuLabel>
          <div
            role="menuitemcheckbox"
            aria-checked={hidePaused}
            tabIndex={0}
            data-testid="bots-filter-hide-paused-row"
            onClick={() => handleHidePausedChange(!hidePaused)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                handleHidePausedChange(!hidePaused)
              }
            }}
            className={cn(
              MENU_ITEM_CLASS,
              'cursor-pointer justify-between hover:bg-foreground/[0.06]'
            )}
          >
            <span className="truncate">隐藏已暂停的 Bot</span>
            <Switch
              size="sm"
              aria-label="隐藏已暂停的 Bot"
              data-testid="bots-filter-hide-paused"
              checked={hidePaused}
              onClick={(event) => event.stopPropagation()}
              onCheckedChange={handleHidePausedChange}
            />
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <RailTooltip label="New bot or group">
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={RAIL_SECTION_BUTTON_CLASS}
              aria-label="New bot or group"
              data-testid="bots-new-menu"
            >
              <span
                data-centered-icon
                className="inline-flex size-full items-center justify-center leading-none"
              >
                <Plus size={12} />
              </span>
            </button>
          </DropdownMenuTrigger>
        </RailTooltip>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem
            data-testid="bots-new-bot"
            onSelect={() => {
              setCreateInitialMode('blank')
              setCreateOpen(true)
            }}
          >
            New bot
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="bots-new-from-template"
            onSelect={() => {
              setCreateInitialMode('template')
              setCreateOpen(true)
            }}
          >
            Create from template
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="bots-new-group"
            onSelect={() => groupRail.setCreateOpen(true)}
          >
            New bot group
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )

  return (
    <>
      <RailSectionBlock
        id="bots"
        label="Bots"
        collapsed={sectionCollapsed}
        onToggleCollapse={toggleSectionCollapsed}
        drag={layout?.drag}
        style={layout?.style}
        actions={headerActions}
      >
        {searching ? (
          <BotsSearchBar
            query={query}
            onQueryChange={setQuery}
            onClose={() => section.toggleSearch()}
          />
        ) : null}
        <div id="bot-tree" className="flex flex-col gap-2 pb-1">
          {entries.length === 0 ? (
            hiddenPausedCount > 0 ? (
              <div
                data-testid="bots-hidden-paused-notice"
                className="flex items-center justify-between gap-2 px-3 pb-1 text-xs text-muted-foreground"
              >
                <span className="tabular-nums">已隐藏 {hiddenPausedCount} 个已暂停的 Bot</span>
                <button
                  type="button"
                  data-testid="bots-show-paused-button"
                  onClick={() => handleHidePausedChange(false)}
                  className={cn(
                    'shrink-0 rounded-sm font-medium text-foreground transition-colors duration-150 ease-out hover:underline',
                    FOCUS_RING_CLASS
                  )}
                >
                  显示
                </button>
              </div>
            ) : (
              <p className="px-3 pb-1 text-xs text-muted-foreground">
                {searchingNow ? 'No bots match' : 'No bots yet.'}
              </p>
            )
          ) : (
            <LayoutGroup>
              <Reorder.Group
                axis="y"
                values={visibleIds}
                onReorder={handleReorder}
                className="flex flex-col gap-2"
              >
                {entries.map((entry) => (
                  <Reorder.Item
                    key={entry.id}
                    value={entry.id}
                    drag="y"
                    layout="position"
                    transition={layoutTransition}
                    data-testid={`bot-entry-wrapper-${entry.id}`}
                    data-dragging={liftedId === entry.id || undefined}
                    className="relative flex list-none flex-col gap-px rounded-lg transition-shadow duration-[110ms] ease-out motion-reduce:transition-none data-[dragging]:bg-sidebar data-[dragging]:shadow-md data-[dragging]:duration-150"
                    whileDrag={{ scale: 1.02, pointerEvents: 'none' }}
                    onDragStart={() => lift(entry.id)}
                    onDragEnd={() => release(entry.id)}
                    onDragTransitionEnd={() => settle(entry.id)}
                  >
                    {renderEntry(entry)}
                  </Reorder.Item>
                ))}
              </Reorder.Group>
            </LayoutGroup>
          )}
        </div>
      </RailSectionBlock>

      <CreateBotDialog
        open={createOpen}
        initialMode={createInitialMode}
        onClose={() => setCreateOpen(false)}
        onCreated={section.createdBot}
      />

      <GroupFormDialog
        open={groupRail.createOpen}
        mode="create"
        onClose={() => groupRail.setCreateOpen(false)}
        onSaved={groupRail.createdGroup}
      />
      <GroupFormDialog
        open={groupRail.editTarget !== null}
        mode="edit"
        group={groupRail.editTarget ?? undefined}
        onClose={() => groupRail.setEditTarget(null)}
        onSaved={groupRail.savedGroup}
      />
      <ConfirmDialog
        isOpen={groupRail.deleteTarget !== null}
        title="Delete group"
        message={
          groupRail.deleteTarget
            ? `Delete ${groupRail.deleteTarget.name}? Its group messages are removed; member bots and their items stay.`
            : ''
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={groupRail.confirmDelete}
        onCancel={() => groupRail.setDeleteTarget(null)}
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

      <ConfirmDialog
        isOpen={chatDeleteTarget !== null}
        title="Delete chat"
        message={
          chatDeleteTarget
            ? chatDeleteTarget.title
              ? `Delete "${chatDeleteTarget.title}"? Its transcript is removed and cannot be recovered.`
              : 'Delete this chat? Its transcript is removed and cannot be recovered.'
            : ''
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={() => {
          if (!chatDeleteTarget) return
          const id = chatDeleteTarget.id
          setChatDeleteTarget(null)
          section.deleteChat(id)
        }}
        onCancel={() => setChatDeleteTarget(null)}
      />
    </>
  )
}
