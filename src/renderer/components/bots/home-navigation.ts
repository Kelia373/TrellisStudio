/**
 * In-memory navigation focus/origin requests shared by Home panels and the
 * targets they jump to. No persistence: these requests only carry a one-shot
 * UI selection across panels/workspaces during this app session.
 */

import { toast } from 'sonner'
import { create } from 'zustand'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'

export interface GroupMessageFocusRequest {
  requestId: number
  messageId: string
}

export interface HomeItemFocusRequest {
  requestId: number
  itemId: string
}

export interface HomeOrigin {
  workspaceId: string
  itemId: string
  title: string
  botSlug?: string | null
  groupId?: string | null
}

interface HomeNavigationState {
  groupMessageRequests: Record<string, GroupMessageFocusRequest>
  homeItemRequests: Record<string, HomeItemFocusRequest>
  origin: HomeOrigin | null
  requestGroupMessage: (groupId: string, messageId: string) => void
  clearGroupMessage: (groupId: string, requestId?: number) => void
  requestHomeItem: (workspaceId: string, itemId: string) => void
  clearHomeItem: (workspaceId: string, requestId?: number) => void
  setOrigin: (origin: HomeOrigin) => void
  clearOrigin: () => void
  reset: () => void
}

let nextFocusRequestId = 1
let navigationEpoch = 0

function focusRequestId(): number {
  const id = nextFocusRequestId
  nextFocusRequestId += 1
  return id
}

export const useHomeNavigation = create<HomeNavigationState>((set) => ({
  groupMessageRequests: {},
  homeItemRequests: {},
  origin: null,
  requestGroupMessage: (groupId, messageId) =>
    set((state) => ({
      groupMessageRequests: {
        ...state.groupMessageRequests,
        [groupId]: { requestId: focusRequestId(), messageId }
      }
    })),
  clearGroupMessage: (groupId, requestId) =>
    set((state) => {
      const current = state.groupMessageRequests[groupId]
      if (!current || (requestId !== undefined && current.requestId !== requestId)) return state
      const groupMessageRequests = { ...state.groupMessageRequests }
      delete groupMessageRequests[groupId]
      return { groupMessageRequests }
    }),
  requestHomeItem: (workspaceId, itemId) =>
    set((state) => ({
      homeItemRequests: {
        ...state.homeItemRequests,
        [workspaceId]: { requestId: focusRequestId(), itemId }
      }
    })),
  clearHomeItem: (workspaceId, requestId) =>
    set((state) => {
      const current = state.homeItemRequests[workspaceId]
      if (!current || (requestId !== undefined && current.requestId !== requestId)) return state
      const homeItemRequests = { ...state.homeItemRequests }
      delete homeItemRequests[workspaceId]
      return { homeItemRequests }
    }),
  setOrigin: (origin) => set({ origin }),
  clearOrigin: () => set({ origin: null }),
  reset: () => set({ groupMessageRequests: {}, homeItemRequests: {}, origin: null })
}))

/** Latest-wins token for async navigation intents (late results must not steal a newer choice). */
export function beginHomeNavigation(): number {
  navigationEpoch += 1
  return navigationEpoch
}

export function cancelHomeNavigation(): void {
  navigationEpoch += 1
}

export function isHomeNavigationCurrent(epoch: number): boolean {
  return epoch === navigationEpoch
}

function reportMissingOriginItem(description: string): void {
  toast.error('Original Home item is no longer available', { description })
}

/** Restore the Home workspace/tab/item that launched the current cross-workspace jump. */
export function returnToHomeOrigin(): boolean {
  const origin = useHomeNavigation.getState().origin
  if (!origin) return false
  const navigation = useHomeNavigation.getState()
  const target = parseWorkspaceTarget(origin.workspaceId)

  if (target.kind === 'bot') {
    const bot = useBotWorkspaceStore
      .getState()
      .bots.find((candidate) => candidate.slug === target.slug)
    if (!bot) {
      navigation.clearOrigin()
      toast.error('Original Bot is no longer available', {
        description: 'The Bot was deleted or is not loaded.'
      })
      return false
    }
    cancelHomeNavigation()
    navigation.clearOrigin()
    useBotWorkspaceStore.getState().enterBotWorkspace(bot)
    const layout = useShellLayoutStore.getState()
    layout.setLastColumnTab(origin.workspaceId, 'home')
    layout.setSidePanelVisible(true, origin.workspaceId)
    const items = useBotItemsStore.getState().itemsBySlug[target.slug]
    if (items !== undefined && !items.some((item) => item.id === origin.itemId)) {
      reportMissingOriginItem('The original task is no longer in this Bot Home.')
      return true
    }
    navigation.requestHomeItem(origin.workspaceId, origin.itemId)
    return true
  }

  if (target.kind === 'group') {
    const groups = useBotGroupsStore.getState()
    const group =
      groups.groups.find((candidate) => candidate.id === target.groupId) ??
      groups.homesByGroup[target.groupId]?.group
    if (!group || group.id !== target.groupId) {
      navigation.clearOrigin()
      toast.error('Original group is no longer available', {
        description: 'The group was deleted or is not loaded.'
      })
      return false
    }
    cancelHomeNavigation()
    navigation.clearOrigin()
    groups.enterGroupWorkspace(group)
    const layout = useShellLayoutStore.getState()
    layout.setLastColumnTab(origin.workspaceId, 'home')
    layout.setSidePanelVisible(true, origin.workspaceId)
    const home = useBotGroupsStore.getState().homesByGroup[target.groupId]
    if (
      home &&
      home.group.id === target.groupId &&
      !home.items.some((item) => item.id === origin.itemId && item.groupId === target.groupId)
    ) {
      reportMissingOriginItem('The original task is no longer in this group Home.')
      return true
    }
    navigation.requestHomeItem(origin.workspaceId, origin.itemId)
    return true
  }

  navigation.clearOrigin()
  toast.error('Original Home context is no longer available', {
    description: 'The original workspace could not be resolved.'
  })
  return false
}

/** Test-only cleanup so navigation state never leaks between test cases. */
export function resetHomeNavigationForTests(): void {
  navigationEpoch = 0
  nextFocusRequestId = 1
  useHomeNavigation.getState().reset()
}
