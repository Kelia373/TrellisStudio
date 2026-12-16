import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useOpenChatSessionId } from '@/components/shell/use-project-chats'
import { clipboardApi } from '@/lib/api'
import { type BotChatEntry, chatsOfBot } from '@/lib/bot-chats'
import { type BotView, deleteBot, openBotFolder } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useActiveBotSlug, useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'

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
  newChat: (bot: BotView) => void
  toggleEnabled: (bot: BotView, paused: boolean) => void
  openSettings: (bot: BotView) => void
  openFolder: (bot: BotView) => Promise<void>
  copyPath: (bot: BotView) => Promise<void>
  requestDelete: (bot: BotView) => void
  openChat: (bot: BotView, sessionId: string) => void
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
  const setBotEnabled = useBotWorkspaceStore((state) => state.setBotEnabled)
  const removeBotWorkspace = useBotWorkspaceStore((state) => state.removeBotWorkspace)
  const refreshAllItems = useBotItemsStore((state) => state.refreshAll)
  const openBotSettings = useSettingsModalStore((state) => state.openBot)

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

  // Refresh the Rail whenever any Settings window closes (App Preferences or Bot Settings).
  useEffect(() => {
    return useSettingsModalStore.subscribe((state, previous) => {
      if (previous.view !== null && state.view === null) void refreshBots()
    })
  }, [refreshBots])

  const chatsBySlug = useMemo(() => {
    const map = new Map<string, { home: BotChatEntry | null; chats: BotChatEntry[] }>()
    for (const bot of bots) map.set(bot.slug, chatsOfBot(sessionIndex, bot.slug))
    return map
  }, [bots, sessionIndex])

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
      enterBotWorkspace(bot, { openMainChat: true })
      setFolded((current) => {
        if (!current.has(bot.slug)) return current
        const next = new Set(current)
        next.delete(bot.slug)
        return next
      })
    },
    [enterBotWorkspace]
  )

  const newChat = useCallback((bot: BotView) => openBotDraft(bot), [openBotDraft])
  const toggleEnabled = useCallback(
    (bot: BotView, paused: boolean) => {
      void setBotEnabled(bot, paused)
    },
    [setBotEnabled]
  )
  const openSettings = useCallback((bot: BotView) => openBotSettings(bot.slug), [openBotSettings])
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
  const startHome = useCallback(
    (bot: BotView) => {
      void openMainChat(bot)
    },
    [openMainChat]
  )
  const createdBot = useCallback(
    (created: BotView) => {
      void refreshBots().then(() => enterBotWorkspace(created))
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
    newChat,
    toggleEnabled,
    openSettings,
    openFolder,
    copyPath,
    requestDelete,
    openChat,
    startHome,
    createdBot,
    confirmDelete
  }
}
