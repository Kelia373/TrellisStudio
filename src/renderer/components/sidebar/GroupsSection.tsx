import { useEffect, useState } from 'react'
import { GroupFormDialog } from '@/components/bots/GroupFormDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ChevronDown, ChevronRight, Plus, Settings, Trash2 } from '@/components/icons'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import { RailTooltip } from '@/components/shell/rail-button'
import { RAIL_SECTION_BUTTON_CLASS } from '@/components/sidebar/rail-section-header'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import type { BotGroup } from '@/lib/bot-groups-api'
import { cn } from '@/lib/utils'
import {
  groupNeedsYouCount,
  groupUnreadCount,
  useActiveGroupId,
  useBotGroupsStore
} from '@/stores/bot-groups-store'

const MENU_ICON = 'mr-2 size-3.5 shrink-0'

/**
 * The Rail's `Groups` section, mounted directly below `Bots`. A group row
 * enters the collaborative group workspace; right-click opens settings and
 * delete; badges show unread bot activity and open needs_you items.
 */
export function GroupsSection(): React.JSX.Element | null {
  const collapsed = useRailCollapsed()
  const groups = useBotGroupsStore((state) => state.groups)
  const homesByGroup = useBotGroupsStore((state) => state.homesByGroup)
  const readAtByGroup = useBotGroupsStore((state) => state.readAtByGroup)
  const refreshGroups = useBotGroupsStore((state) => state.refreshGroups)
  const enterGroupWorkspace = useBotGroupsStore((state) => state.enterGroupWorkspace)
  const deleteGroup = useBotGroupsStore((state) => state.deleteGroup)
  const activeGroupId = useActiveGroupId()
  const [open, setOpen] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<BotGroup | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<BotGroup | null>(null)

  useEffect(() => {
    void refreshGroups()
  }, [refreshGroups])

  if (collapsed) return null

  return (
    <div className="flex flex-col gap-0.5 pb-1" data-testid="groups-section">
      <div className="flex h-10 w-full items-center justify-between gap-1 pr-3 pl-3">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-label="Bot Groups"
          aria-expanded={open}
          aria-controls={open ? 'bot-group-tree' : undefined}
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
          <h3 className="label-panel min-w-0 truncate">Bot Groups</h3>
        </button>
        <span className="flex items-center">
          <RailTooltip label="New bot group">
            <button
              type="button"
              className={RAIL_SECTION_BUTTON_CLASS}
              aria-label="New bot group"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={12} />
            </button>
          </RailTooltip>
        </span>
      </div>

      {open ? (
        <div id="bot-group-tree" className="flex flex-col gap-0.5 pb-1">
          {groups.length === 0 ? (
            <p className="px-3 pb-1 text-xs text-muted-foreground">No groups yet.</p>
          ) : (
            groups.map((group) => {
              const home = homesByGroup[group.id]
              const unread = groupUnreadCount(home, readAtByGroup[group.id] ?? 0)
              const needsYou = groupNeedsYouCount(home)
              const active = activeGroupId === group.id
              return (
                <ContextMenu key={group.id}>
                  <ContextMenuTrigger asChild>
                    <div
                      data-testid={`group-item-${group.id}`}
                      data-active={active || undefined}
                      className={cn(
                        'group relative mx-1 flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors duration-150 ease-out',
                        active
                          ? 'bg-foreground/[0.06] ring-1 ring-inset ring-foreground/[0.08]'
                          : 'hover:bg-row-hover focus-within:bg-row-hover'
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => enterGroupWorkspace(group)}
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-2 rounded text-left',
                          FOCUS_RING_CLASS
                        )}
                      >
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground/[0.08] text-2xs font-medium text-secondary-foreground">
                          {group.name.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                          {group.name}
                        </span>
                        <span className="flex shrink-0 items-center gap-1">
                          {needsYou > 0 ? (
                            <span
                              data-testid={`group-needs-you-${group.id}`}
                              title={`${needsYou} needs you`}
                              className="inline-flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-4xs font-medium text-destructive-foreground"
                            >
                              {needsYou}
                            </span>
                          ) : null}
                          {unread > 0 ? (
                            <span
                              data-testid={`group-unread-${group.id}`}
                              title={`${unread} unread`}
                              className="inline-flex min-w-4 items-center justify-center rounded-full bg-foreground/[0.08] px-1 text-4xs font-medium text-secondary-foreground"
                            >
                              {unread}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-40">
                    <ContextMenuItem onSelect={() => setEditTarget(group)}>
                      <Settings className={MENU_ICON} />
                      Group settings
                    </ContextMenuItem>
                    <ContextMenuItem variant="destructive" onSelect={() => setDeleteTarget(group)}>
                      <Trash2 className={MENU_ICON} />
                      Delete group
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              )
            })
          )}
        </div>
      ) : null}

      <GroupFormDialog
        open={createOpen}
        mode="create"
        onClose={() => setCreateOpen(false)}
        onSaved={(group) => {
          void refreshGroups().then(() => enterGroupWorkspace(group))
        }}
      />
      <GroupFormDialog
        open={editTarget !== null}
        mode="edit"
        group={editTarget ?? undefined}
        onClose={() => setEditTarget(null)}
        onSaved={() => {
          void refreshGroups()
        }}
      />
      <ConfirmDialog
        isOpen={deleteTarget !== null}
        title="Delete group"
        message={
          deleteTarget
            ? `Delete ${deleteTarget.name}? Its group messages are removed; member bots and their items stay.`
            : ''
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={() => {
          if (!deleteTarget) return
          const target = deleteTarget
          setDeleteTarget(null)
          void deleteGroup(target)
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
