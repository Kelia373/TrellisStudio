/**
 * Shared client store for collaborative bot groups. Owns the group list,
 * per-group Home (messages + aggregate items), mounted-repo selection for the
 * Explorer and per-group read markers used by the Rail unread badge. The
 * `bots` watch invalidates one group or the list; a fetch error keeps the
 * previous snapshot.
 */

import { toast } from 'sonner'
import { create } from 'zustand'
import {
  type BotGroup,
  type BotGroupHome,
  type BotGroupMessage,
  deleteBotGroup,
  getBotGroup,
  listBotGroups
} from '@/lib/bot-groups-api'
import { isOwnerNeedsYouItem } from '@/lib/bot-items-api'
import { leaveBotWorkspace, rememberBotReturnProject } from '@/lib/bot-workspace-exit'
import { leaveQuickChatView } from '@/lib/no-project-chat'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { navigateToWorkspaceRoot } from '@/lib/router-navigate'
import { groupWorkspaceId, parseWorkspaceTarget } from '@/lib/workspace-target'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const READ_AT_STORAGE_KEY = 'trellis:bot-group-read-at'

function loadReadAt(): Record<string, number> {
  try {
    const raw = globalThis.localStorage?.getItem(READ_AT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function saveReadAt(readAt: Record<string, number>): void {
  try {
    globalThis.localStorage?.setItem(READ_AT_STORAGE_KEY, JSON.stringify(readAt))
  } catch {
    // Storage unavailable: read markers stay in memory for this session.
  }
}

/** Unread group messages for the owner: bot/system posts after the last read mark. */
export function groupUnreadCount(home: BotGroupHome | undefined, readAt: number): number {
  if (!home) return 0
  return home.messages.filter(
    (message) => message.senderKind !== 'owner' && message.createdAt > readAt
  ).length
}

/** Open needs_you items aggregated across the group's member bots. */
export function groupNeedsYouCount(home: BotGroupHome | undefined): number {
  if (!home) return 0
  return home.items.filter((item) => isOwnerNeedsYouItem(item)).length
}

/** Group timelines are append-only; a stale watch response cannot remove acknowledged messages. */
function mergeHomeMessages(home: BotGroupHome, previous?: BotGroupHome): BotGroupHome {
  const ids = new Set(home.messages.map((message) => message.id))
  const missing = previous?.messages.filter((message) => !ids.has(message.id)) ?? []
  const messages = [...home.messages, ...missing].sort((a, b) => a.createdAt - b.createdAt)
  return { ...home, messages }
}

interface BotGroupsState {
  groups: BotGroup[]
  loaded: boolean
  refreshing: boolean
  homesByGroup: Record<string, BotGroupHome>
  loadingHome: Record<string, boolean>
  selectedProjectByGroup: Record<string, string>
  readAtByGroup: Record<string, number>

  refreshGroups: () => Promise<BotGroup[]>
  refreshHome: (groupId: string) => Promise<BotGroupHome | undefined>
  refreshAllHomes: () => Promise<void>
  setHome: (home: BotGroupHome) => void
  recordMessage: (message: BotGroupMessage) => void
  markRead: (groupId: string, at?: number) => void
  selectGroupProject: (groupId: string, projectId: string) => void
  enterGroupWorkspace: (group: BotGroup) => void
  deleteGroup: (group: BotGroup) => Promise<boolean>
  removeGroup: (groupId: string) => void
  reset: () => void
}

export const useBotGroupsStore = create<BotGroupsState>((set, get) => ({
  groups: [],
  loaded: false,
  refreshing: false,
  homesByGroup: {},
  loadingHome: {},
  selectedProjectByGroup: {},
  readAtByGroup: loadReadAt(),

  refreshGroups: async () => {
    set({ refreshing: true })
    const outcome = await listBotGroups()
    if (!outcome.ok || !Array.isArray(outcome.data)) {
      set({ refreshing: false })
      if (!outcome.ok) {
        toast.error('Could not read the groups', { description: outcome.message })
      }
      return get().groups
    }
    const groups = outcome.data
    set({ groups, loaded: true, refreshing: false })
    const active = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)
    if (active.kind === 'group' && !groups.some((group) => group.id === active.groupId)) {
      leaveBotWorkspace()
      useWorkspaceStore.getState().dropProjectTree(groupWorkspaceId(active.groupId))
    }
    await Promise.all(groups.map((group) => get().refreshHome(group.id)))
    return groups
  },

  refreshHome: async (groupId) => {
    if (!groupId) return undefined
    set((state) => ({ loadingHome: { ...state.loadingHome, [groupId]: true } }))
    const outcome = await getBotGroup(groupId)
    if (outcome.ok && outcome.data) {
      const home = outcome.data
      set((state) => ({
        homesByGroup: {
          ...state.homesByGroup,
          [home.group.id]: mergeHomeMessages(home, state.homesByGroup[home.group.id])
        },
        loadingHome: { ...state.loadingHome, [home.group.id]: false }
      }))
      return home
    }
    set((state) => ({ loadingHome: { ...state.loadingHome, [groupId]: false } }))
    return get().homesByGroup[groupId]
  },

  refreshAllHomes: async () => {
    const groups = get().groups
    await Promise.all(groups.map((group) => get().refreshHome(group.id)))
  },

  setHome: (home) =>
    set((state) => ({
      homesByGroup: { ...state.homesByGroup, [home.group.id]: home }
    })),

  recordMessage: (message) =>
    set((state) => {
      const home = state.homesByGroup[message.groupId]
      if (!home || home.messages.some((current) => current.id === message.id)) return state
      return {
        homesByGroup: {
          ...state.homesByGroup,
          [message.groupId]: mergeHomeMessages({ ...home, messages: [...home.messages, message] })
        }
      }
    }),

  markRead: (groupId, at) => {
    const stamp = at ?? Date.now()
    set((state) => {
      if ((state.readAtByGroup[groupId] ?? 0) >= stamp) return state
      const readAtByGroup = { ...state.readAtByGroup, [groupId]: stamp }
      saveReadAt(readAtByGroup)
      return { readAtByGroup }
    })
  },

  selectGroupProject: (groupId, projectId) =>
    set((state) => ({
      selectedProjectByGroup: { ...state.selectedProjectByGroup, [groupId]: projectId }
    })),

  enterGroupWorkspace: (group) => {
    leaveQuickChatView('group-workspace')
    const workspaceId = groupWorkspaceId(group.id)
    const workspace = useWorkspaceStore.getState()
    if (workspace.activeProjectId !== workspaceId) {
      // Entering a group workspace supersedes any slow project switch so its
      // late hydration cannot overwrite the group tree.
      projectSwitch.cancelPending(useProjectStore.getState().activeProjectId)
      rememberBotReturnProject(workspace.activeProjectId)
      workspace.activateProject(workspaceId)
      navigateToWorkspaceRoot()
    }
    void get().refreshHome(group.id)
    get().markRead(group.id)
  },

  deleteGroup: async (group) => {
    const outcome = await deleteBotGroup(group.id)
    if (!outcome.ok) {
      toast.error('Could not delete the group', { description: outcome.message })
      return false
    }
    toast.success(`Deleted ${group.name}`)
    get().removeGroup(group.id)
    return true
  },

  removeGroup: (groupId) => {
    const workspaceId = groupWorkspaceId(groupId)
    set((state) => {
      const groups = state.groups.filter((group) => group.id !== groupId)
      const homesByGroup = { ...state.homesByGroup }
      delete homesByGroup[groupId]
      const selectedProjectByGroup = { ...state.selectedProjectByGroup }
      delete selectedProjectByGroup[groupId]
      return { groups, homesByGroup, selectedProjectByGroup }
    })
    const workspace = useWorkspaceStore.getState()
    if (workspace.activeProjectId === workspaceId) {
      leaveBotWorkspace()
    }
    useWorkspaceStore.getState().dropProjectTree(workspaceId)
  },

  reset: () =>
    set({
      groups: [],
      loaded: false,
      refreshing: false,
      homesByGroup: {},
      loadingHome: {},
      selectedProjectByGroup: {},
      readAtByGroup: {}
    })
}))

/** The group whose workspace is on screen, or null for project/bot targets. */
export function useActiveGroupId(): string | null {
  return useWorkspaceStore((state) => {
    const target = parseWorkspaceTarget(state.activeProjectId)
    return target.kind === 'group' ? target.groupId : null
  })
}
