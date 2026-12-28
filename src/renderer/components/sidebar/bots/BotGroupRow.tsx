import { Settings, Trash2 } from '@/components/icons'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import type { BotView } from '@/lib/bots-api'
import { cn } from '@/lib/utils'
import { groupNeedsYouCount, groupUnreadCount } from '@/stores/bot-groups-store'
import { BotGroupAvatarStack } from './BotGroupAvatarStack'

const MENU_ICON = 'mr-2 size-3.5 shrink-0'

export interface BotGroupRowProps {
  group: BotGroup
  home: BotGroupHome | undefined
  readAt: number
  activeGroupId: string | null
  botsBySlug: ReadonlyMap<string, BotView>
  onEnter: (group: BotGroup) => void
  onEdit: (group: BotGroup) => void
  onDelete: (group: BotGroup) => void
}

/**
 * One collaborative group row inside Bots. It keeps the group workspace
 * entry, unread/needs-you badges and the settings/delete context menu, while
 * replacing the initial tile with a stack of its member bot avatars.
 */
export function BotGroupRow({
  group,
  home,
  readAt,
  activeGroupId,
  botsBySlug,
  onEnter,
  onEdit,
  onDelete
}: BotGroupRowProps): React.JSX.Element | null {
  const collapsed = useRailCollapsed()
  if (collapsed) return null
  const unread = groupUnreadCount(home, readAt)
  const needsYou = groupNeedsYouCount(home)
  const active = activeGroupId === group.id
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          data-testid={`group-item-${group.id}`}
          data-active={active || undefined}
          className={cn(
            'group relative flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors duration-150 ease-out',
            active
              ? 'bg-foreground/[0.06] ring-1 ring-inset ring-foreground/[0.08]'
              : 'hover:bg-row-hover focus-within:bg-row-hover'
          )}
        >
          <button
            type="button"
            onClick={() => onEnter(group)}
            className={cn(
              'flex min-w-0 flex-1 items-center gap-2 rounded text-left',
              FOCUS_RING_CLASS
            )}
          >
            <BotGroupAvatarStack
              groupId={group.id}
              groupName={group.name}
              memberSlugs={group.members.map((member) => member.botSlug)}
              botsBySlug={botsBySlug}
            />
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
        <ContextMenuItem onSelect={() => onEdit(group)}>
          <Settings className={MENU_ICON} />
          Group settings
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" onSelect={() => onDelete(group)}>
          <Trash2 className={MENU_ICON} />
          Delete group
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
