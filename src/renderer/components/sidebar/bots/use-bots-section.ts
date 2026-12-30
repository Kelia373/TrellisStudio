import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { deleteConversation } from '@/components/chat/delete-conversation'
import { useOpenChatSessionId } from '@/components/shell/use-project-chats'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { clipboardApi } from '@/lib/api'
import { type BotChatEntry, chatsOfBot } from '@/lib/bot-chats'
import { effectiveBotChatEntries, useBotHomeTxnStore } from '@/lib/bot-home-txn'
import { showBotSettingsPanelForSlug } from '@/lib/bot-settings-panel'
import { type BotView, deleteBot, openBotFolder } from '@/lib/bots-api'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useActiveBotSlug, useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { agentChatTabId, useWorkspaceStore } from '@/stores/workspace-store'

const DELETE_CHAT_LOG_SOURCE = 'bots-section-delete-chat'

export interface UseBotsSectionResult {
  open: boolean
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
  searching: boolean
  query: string
  setQuery: React.Dispatch<React.SetStateAction<string>>
  createOpen: boolean
  setCreateOpen: React.Dispatch<React.SetStateAction<boolean>>
  deleteTarget: BotView | null
  setDeleteTarget: React.Dispatch<React.SetStateAction<BotView | null>>
  bots: BotView[]
  sessionIndex: SessionIndexEntry[]
  activeBotSlug: string | null
  busySlug: string | null
  openChatId: string | null
  folded: ReadonlySet<string>
  visible: BotView[]
  chatsBySlug: Map<string, { home: BotChatEntry | null; chats: BotChatEntry[] }>
  searchingNow: boolean
  toggleSearch: () => void
  toggleFolded: (slug: string) => void
  selectBot: (bot: BotView) => void
  restartMainChat: (bot: BotView) => void
  newChat: (bot: BotView) => void
  toggleEnabled: (bot: BotView, paused: boolean) => void
  openSettings: (bot: BotView) => void
  openFolder: (bot: BotView) => Promise<void>
  copyPath: (bot: BotView) => Promise<void>
  requestDelete: (bot: BotView) => void
  openChat: (bot: BotView, sessionId: string) => void
  deleteChat: (sessionId: string) => void
  startHome: (bot: BotView) => void
  createdBot: (created: BotView) => void
  confirmDelete: () => Promise<void>
}

/**
 * State and action coordinator for the Rail's Bots section. Keeps the section
 * component presentational: one place owns refresh, search/fold state and
 * every bot action.
 */
export function useBotsSection(): UseBotsSectionResult {
  const openChatId = useOpenChatSessionId()
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const activeBotSlug = useActiveBotSlug()
  const busySlug = useBotWorkspaceStore((state) => state.busySlug)
  const refreshBots = useBotWorkspaceStore((state) => state.refreshBots)
  const enterBotWorkspace = useBotWorkspaceStore((state) => state.enterBotWorkspace)
  const openBotDraft = useBotWorkspaceStore((state) => state.openBotDraft)
  const openBotChat = useBotWorkspaceStore((state) => state.openBotChat)
  const openMainChat = useBotWorkspaceStore((state) => state.openMainChat)
  const startNewMainChat = useBotWorkspaceStore((state) => state.restartMainChat)
  const setBotEnabled = useBotWorkspaceStore((state) => state.setBotEnabled)
  const removeBotWorkspace = useBotWorkspaceStore((state) => state.removeBotWorkspace)
  const refreshAllItems = useBotItemsStore((state) => state.refreshAll)

  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const [open, setOpen] = useState(true)
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<BotView | null>(null)

  useEffect(() => {
    void refreshBots()
  }, [refreshBots])

  // Refetch item lists only when the bot set changes (the WS watch drives
  // live item deltas); a new array with the same slugs must not refetch all.
  const botSlugsKey = useMemo(
    () =>
      bots
        .map((bot) => bot.slug)
        .sort()
        .join(','),
    [bots]
  )
  useEffect(() => {
    if (!botSlugsKey) return
    void refreshAllItems(botSlugsKey.split(','))
  }, [botSlugsKey, refreshAllItems])

  // Refresh the Rail whenever any Settings window closes (App Preferences or modal).
  useEffect(() => {
    return useSettingsModalStore.subscribe((state, previous) => {
      if (previous.view !== null && state.view === null) void refreshBots()
    })
  }, [refreshBots])

  const pendingHomeReset = useBotHomeTxnStore((state) => state.pendingReset)
  const chatsBySlug = useMemo(() => {
    const map = new Map<string, { home: BotChatEntry | null; chats: BotChatEntry[] }>()
    // Pending resets hide stale host home pins without touching the index.
    void pendingHomeReset
    const entries = effectiveBotChatEntries(sessionIndex)
    for (const bot of bots) map.set(bot.slug, chatsOfBot(entries, bot.slug))
    return map
  }, [bots, sessionIndex, pendingHomeReset])

  const needle = query.trim().toLowerCase()
  const visible = useMemo(
    () =>
      needle
        ? bots.filter(
            (bot) =>
              bot.name.toLowerCase().includes(needle) || bot.slug.toLowerCase().includes(needle)
          )
        : bots,
    [bots, needle]
  )

  const toggleSearch = useCallback(() => {
    setSearching((value) => !value)
    setQuery((current) => (searching ? '' : current))
  }, [searching])

  const toggleFolded = useCallback((slug: string) => {
    setFolded((current) => {
      const next = new Set(current)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }, [])

  const selectBot = useCallback(
    (bot: BotView) => {
      // Clicking the already-active bot row must not steal focus from its
      // current tab; only enter the workspace (and open its main chat) when
      // coming from another workspace.
      if (activeBotSlug !== bot.slug) {
        enterBotWorkspace(bot, { openMainChat: true })
      }
      setFolded((current) => {
        if (!current.has(bot.slug)) return current
        const next = new Set(current)
        next.delete(bot.slug)
        return next
      })
    },
    [activeBotSlug, enterBotWorkspace]
  )

  const restartMainChat = useCallback(
    (bot: BotView) => {
      void startNewMainChat(bot)
    },
    [startNewMainChat]
  )
  const newChat = useCallback((bot: BotView) => openBotDraft(bot), [openBotDraft])
  const toggleEnabled = useCallback(
    (bot: BotView, paused: boolean) => {
      void setBotEnabled(bot, paused)
    },
    [setBotEnabled]
  )
  const openSettings = useCallback(
    (bot: BotView) => {
      enterBotWorkspace(bot)
      showBotSettingsPanelForSlug(bot.slug, 'general')
    },
    [enterBotWorkspace]
  )
  const openFolder = useCallback(async (bot: BotView) => {
    const outcome = await openBotFolder(bot.slug)
    if (!outcome.ok) {
      toast.error('Could not open the bot folder', { description: outcome.message })
    }
  }, [])
  const copyPath = useCallback(async (bot: BotView) => {
    await clipboardApi.writeText(bot.folderPath)
    toast.success('Path copied')
  }, [])
  const requestDelete = useCallback((bot: BotView) => setDeleteTarget(bot), [])
  const openChat = useCallback(
    (bot: BotView, sessionId: string) => openBotChat(bot, sessionId),
    [openBotChat]
  )
  const deleteChat = useCallback((sessionId: string) => {
    // Close any open tab for the chat (and every session folded into it) in
    // the active or parked workspace trees, then persist the deletion and drop
    // the entries from the session index.
    const workspace = useWorkspaceStore.getState()
    workspace.removeTab(agentChatTabId(sessionId))
    const deletedIds = deleteConversation(sessionId, DELETE_CHAT_LOG_SOURCE)
    for (const id of deletedIds) workspace.removeTab(agentChatTabId(id))
  }, [])
  const startHome = useCallback(
    (bot: BotView) => {
      void openMainChat(bot)
    },
    [openMainChat]
  )
  const createdBot = useCallback(
    (created: BotView) => {
      const intent = projectSwitch.beginIntent()
      void refreshBots().then(() => {
        if (!projectSwitch.isIntentCurrent(intent)) return
        enterBotWorkspace(created)
      })
    },
    [enterBotWorkspace, refreshBots]
  )
  const confirmDelete = useCallback(async () => {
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
  }, [deleteTarget, removeBotWorkspace])

  return {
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
    searchingNow: needle.length > 0,
    toggleSearch,
    toggleFolded,
    selectBot,
    restartMainChat,
    newChat,
    toggleEnabled,
    openSettings,
    openFolder,
    copyPath,
    requestDelete,
    openChat,
    deleteChat,
    startHome,
    createdBot,
    confirmDelete
  }
}
