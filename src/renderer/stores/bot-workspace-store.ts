/**
 * Shared client store for the Bots list and active virtual Bot workspace.
 *
 * Keeps `BotsSection`, `WorkspaceLayout`, `BotWorkspaceWelcome`, `CreateBotDialog`,
 * and `BotSettingsModal` synchronized without duplicating fetches or polluting
 * `project-store.projects`.
 */

import { toast } from 'sonner'
import { create } from 'zustand'
import { cachedLastSelectedAgentId } from '@/lib/agents/last-selected-agent'
import { filesystemApi } from '@/lib/api'
import { agentForBot } from '@/lib/bot-agent'
import { chatsOfBot } from '@/lib/bot-chats'
import { botWorkspaceId } from '@/lib/bot-workspace'
import { type BotView, listBots } from '@/lib/bots-api'
import { logFrontendError } from '@/lib/log-api'
import { leaveQuickChatView } from '@/lib/no-project-chat'
import { useAcpStore } from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const grantedBotFolders = new Set<string>()

/** Reset the granted bot folder cache between unit tests. */
export function _resetGrantedBotFoldersForTests(): void {
  grantedBotFolders.clear()
}

/**
 * Grant the Tauri desktop `plugin-fs` scope for bot folder roots so the right-hand
 * `FileExplorer` can read `<app_data>/bots/<slug>` without hitting a scope block.
 * Non-blocking: failures log silently and stay retryable on the next entry.
 */
async function grantBotFolderScopes(paths: string[]): Promise<void> {
  const fresh = [...new Set(paths)].filter((path) => path && !grantedBotFolders.has(path))
  if (fresh.length === 0) return
  try {
    const grant = await filesystemApi.grantFsScope(fresh)
    if (grant.success) {
      for (const path of fresh) grantedBotFolders.add(path)
    } else {
      void logFrontendError({
        level: 'warn',
        source: 'BotWorkspaceStore.grantFsScope',
        message: `Bot folder fs scope grant failed: ${grant.error ?? 'unknown error'}`
      })
    }
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'BotWorkspaceStore.grantFsScope',
      message: `Bot folder fs scope grant threw: ${error instanceof Error ? error.message : String(error)}`
    })
  }
}

interface BotWorkspaceState {
  bots: BotView[]
  loaded: boolean
  /** Active virtual bot workspace (`null` when viewing a regular Project or SSH). */
  activeBotSlug: string | null
  /** Slug currently starting a chat (disables duplicate rapid clicks). */
  busySlug: string | null

  setBots: (bots: BotView[]) => void
  refreshBots: () => Promise<BotView[]>
  /** Enter `bot:<slug>`'s isolated workspace tree, preserving any previous project tree. */
  enterBotWorkspace: (bot: BotView, options?: { openMainChat?: boolean }) => void
  /** Leave any active bot workspace (called when selecting a Project or SSH). */
  exitBotWorkspace: () => void
  /** Drop a deleted bot's parked tree and leave it if it was active. */
  removeBotWorkspace: (slug: string) => void
  /** Start a new chat (or main chat) inside `bot`'s isolated workspace tree. */
  startBotChat: (bot: BotView, home: boolean) => Promise<string | null>
  /** Open an existing chat session inside `bot`'s isolated workspace tree. */
  openBotChat: (bot: BotView, sessionId: string) => void
}

export const useBotWorkspaceStore = create<BotWorkspaceState>((set, get) => ({
  bots: [],
  loaded: false,
  activeBotSlug: null,
  busySlug: null,

  setBots: (bots) => set({ bots, loaded: true }),

  refreshBots: async () => {
    const outcome = await listBots()
    if (!outcome.ok) {
      toast.error('Could not read the bots', { description: outcome.message })
      return get().bots
    }
    const next = outcome.data ?? []
    const currentSlug = get().activeBotSlug
    const stillExists = currentSlug ? next.some((bot) => bot.slug === currentSlug) : false
    set({
      bots: next,
      loaded: true,
      activeBotSlug: stillExists ? currentSlug : null
    })
    void grantBotFolderScopes(next.map((bot) => bot.folderPath))
    return next
  },

  enterBotWorkspace: (bot, options) => {
    leaveQuickChatView('bot-workspace')
    void grantBotFolderScopes([bot.folderPath])
    const workspaceId = botWorkspaceId(bot.slug)
    set({ activeBotSlug: bot.slug })
    const workspace = useWorkspaceStore.getState()
    if (workspace.activeProjectId !== workspaceId) {
      workspace.activateProject(workspaceId)
    }
    if (options?.openMainChat) {
      const { home } = chatsOfBot(useAcpStore.getState().sessionIndex, bot.slug)
      if (home) {
        useWorkspaceStore.getState().addAgentChatTab(home.id)
      }
    }
  },

  exitBotWorkspace: () => {
    if (get().activeBotSlug === null) return
    set({ activeBotSlug: null })
  },

  removeBotWorkspace: (slug) => {
    const workspaceId = botWorkspaceId(slug)
    const wasActive = get().activeBotSlug === slug
    set((state) => ({
      bots: state.bots.filter((bot) => bot.slug !== slug),
      activeBotSlug: wasActive ? null : state.activeBotSlug
    }))
    const workspace = useWorkspaceStore.getState()
    if (wasActive) {
      const fallbackProjectId = useProjectStore.getState().activeProjectId
      if (fallbackProjectId) {
        workspace.activateProject(fallbackProjectId)
      }
    }
    workspace.dropProjectTree(workspaceId)
  },

  startBotChat: async (bot, home) => {
    const acp = useAcpStore.getState()
    const agentConfigId = agentForBot(
      bot.engineBinding,
      acp.agentConfigs,
      cachedLastSelectedAgentId()
    )
    if (!agentConfigId) {
      toast.error('Choose an agent for this bot first')
      return null
    }
    get().enterBotWorkspace(bot)
    set({ busySlug: bot.slug })
    try {
      const sessionId = await acp.startChat(agentConfigId, bot.folderPath, undefined, '', {
        botSlug: bot.slug,
        botHome: home
      })
      useWorkspaceStore.getState().addAgentChatTab(sessionId)
      return sessionId
    } catch (error) {
      void logFrontendError({
        level: 'error',
        source: 'BotWorkspaceStore.startBotChat',
        message: `Could not start a chat as ${bot.slug} (${String(error)})`
      })
      toast.error('Could not start the chat', {
        description: error instanceof Error ? error.message : String(error)
      })
      return null
    } finally {
      set({ busySlug: null })
    }
  },

  openBotChat: (bot, sessionId) => {
    get().enterBotWorkspace(bot)
    useWorkspaceStore.getState().addAgentChatTab(sessionId)
  }
}))

export function useActiveBotSlug(): string | null {
  return useBotWorkspaceStore((state) => state.activeBotSlug)
}

export function useActiveBot(): BotView | undefined {
  return useBotWorkspaceStore((state) =>
    state.activeBotSlug ? state.bots.find((bot) => bot.slug === state.activeBotSlug) : undefined
  )
}
