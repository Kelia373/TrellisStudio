import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { groupWorkspaceId } from '@/lib/workspace-target'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { sidePanelVisibleForWorkspace, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { beginHomeNavigation, isHomeNavigationCurrent, useHomeNavigation } from './home-navigation'

function findExactGroupItem(
  home: ReturnType<typeof useBotGroupsStore.getState>['homesByGroup'][string] | undefined,
  groupId: string,
  itemId: string
) {
  if (!home || home.group.id !== groupId) return undefined
  return home.items.find((item) => item.id === itemId && item.groupId === groupId)
}

/**
 * System group messages carry the escalated item id. Resolve it only inside
 * the exact group's Home (loading that Home when needed), then open the Home
 * side panel with a one-shot focus request; late results are cancelled.
 */
export function GroupSystemItemLink({
  messageId,
  groupId,
  itemId
}: {
  messageId: string
  groupId: string
  itemId: string
}): React.JSX.Element {
  const linkedItemId = itemId.trim()
  const localRequestRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    return () => {
      mountedRef.current = false
      localRequestRef.current += 1
    }
  }, [])

  const openItem = async (): Promise<void> => {
    if (!linkedItemId) {
      toast.error('This system message link is missing its item ID')
      return
    }
    if (!mountedRef.current) return
    const workspaceId = groupWorkspaceId(groupId)
    const epoch = beginHomeNavigation()
    const localRequest = ++localRequestRef.current
    const workspaceAtStart = useWorkspaceStore.getState().activeProjectId
    const layoutBefore = useShellLayoutStore.getState()
    const tabBefore = layoutBefore.lastColumnTabByProject[workspaceId]
    const visibleBefore = sidePanelVisibleForWorkspace(layoutBefore, workspaceId)
    const isCurrent = (): boolean =>
      mountedRef.current &&
      localRequestRef.current === localRequest &&
      isHomeNavigationCurrent(epoch) &&
      (workspaceAtStart.trim() === '' ||
        useWorkspaceStore.getState().activeProjectId === workspaceAtStart)

    const groups = useBotGroupsStore.getState()
    let home = groups.homesByGroup[groupId]
    let item = findExactGroupItem(home, groupId, linkedItemId)
    if (!item) {
      try {
        home =
          (await groups.refreshHome(groupId)) ?? useBotGroupsStore.getState().homesByGroup[groupId]
      } catch (error) {
        if (!isCurrent()) return
        toast.error('Could not load the Group Home', {
          description:
            error instanceof Error ? error.message : 'The group Home could not be loaded.'
        })
        return
      }
      if (!isCurrent()) return
      item = findExactGroupItem(home, groupId, linkedItemId)
    }
    if (!item) {
      toast.error('Home item not found', {
        description: 'This Home item is not loaded in this group.'
      })
      return
    }
    if (!isCurrent()) return

    const layoutNow = useShellLayoutStore.getState()
    if (
      sidePanelVisibleForWorkspace(layoutNow, workspaceId) !== visibleBefore ||
      layoutNow.lastColumnTabByProject[workspaceId] !== tabBefore
    ) {
      return
    }
    layoutNow.setLastColumnTab(workspaceId, 'home')
    layoutNow.setSidePanelVisible(true, workspaceId)
    useHomeNavigation.getState().requestHomeItem(workspaceId, item.id)
  }

  return (
    <button
      type="button"
      data-testid={`group-message-item-link-${messageId}`}
      data-item-id={linkedItemId}
      onClick={() => void openItem()}
      className="inline-flex w-fit items-center gap-1 rounded-full border-[0.5px] border-border bg-background px-2 py-0.5 text-2xs text-secondary-foreground transition-colors hover:bg-foreground/[0.04]"
    >
      Open Home item
    </button>
  )
}
