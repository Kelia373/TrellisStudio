import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useAgentSkills } from '@/hooks/use-agent-skills'
import { clipboardApi } from '@/lib/api'
import { pruneBotDerivedConfigs } from '@/lib/bot-derived-configs'
import {
  BOT_FILE_CONFLICT_CODE,
  BOT_FILE_TARGETS,
  type BotMemoryTopic,
  type BotOutcome,
  type BotSkillEntry,
  type BotView,
  deleteBot,
  type EngineBinding,
  type InjectionPreview,
  listBotMemoryTopics,
  listBotSkills,
  type McpMode,
  normalizePermissionBias,
  openBotFolder,
  type PermissionBias,
  previewBot,
  readBotFile,
  readBotSkill,
  type SaveBotInput,
  type SkillMode,
  saveBot,
  writeBotFile,
  writeBotSkill
} from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useActiveProject } from '@/stores/project-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { botSettingsCategories, botSettingsSearchIndex } from './categories'

const FILE_NAME_RE = /^[a-z0-9_-]+$/

export interface ManifestDraft {
  name: string
  avatar: string | null
  engineBinding: EngineBinding
  permissionBias: PermissionBias
  includeUserMd: boolean
  enabled: boolean
  mcpMode: McpMode
  mcpServerIds: string[]
  skillMode: SkillMode
  skillNames: string[]
}

function draftFromBot(bot: BotView): ManifestDraft {
  return {
    name: bot.name,
    avatar: bot.avatar ?? null,
    engineBinding: bot.engineBinding,
    permissionBias: normalizePermissionBias(bot.permissionBias),
    includeUserMd: bot.includeUserMd,
    enabled: bot.enabled,
    mcpMode: bot.mcpMode,
    mcpServerIds: bot.mcpServerIds,
    skillMode: bot.skillMode,
    skillNames: bot.skillNames
  }
}

function saveInputFromDraft(bot: BotView, draft: ManifestDraft): SaveBotInput {
  return {
    slug: bot.slug,
    name: draft.name.trim(),
    avatar: draft.avatar,
    engineBinding: draft.engineBinding,
    memoryMode: 'trellis',
    includeUserMd: draft.includeUserMd,
    mcpMode: draft.mcpMode,
    mcpServerIds: draft.mcpServerIds,
    skillMode: draft.skillMode,
    skillNames: draft.skillNames,
    permissionBias: draft.permissionBias,
    enabled: draft.enabled,
    extraArgs: bot.extraArgs,
    defaultWorkingDir: null
  }
}

/** Surface a bot-file write failure; a stale optimistic revision gets the refresh hint. */
function notifyWriteFailure(outcome: BotOutcome<unknown>, fallback: string): void {
  if (outcome.code === BOT_FILE_CONFLICT_CODE) {
    toast.error('The file was updated on disk. Refresh it before saving again.')
    return
  }
  toast.error(fallback, { description: outcome.message })
}

export function useBotSettings() {
  const isOpen = useSettingsModalStore((state) => state.view === 'bot')
  const botSlug = useSettingsModalStore((state) => state.botSlug)
  const botPage = useSettingsModalStore((state) => state.botPage)
  const setBotPage = useSettingsModalStore((state) => state.setBotPage)
  const close = useSettingsModalStore((state) => state.close)
  const language = useAppLanguage()

  const bots = useBotWorkspaceStore((state) => state.bots)
  const refreshBots = useBotWorkspaceStore((state) => state.refreshBots)
  const removeBotWorkspace = useBotWorkspaceStore((state) => state.removeBotWorkspace)
  const mcpServers = useAcpStore((state) => state.mcpServers)
  const activeProject = useActiveProject()
  const projectRoot = activeProject?.path
  const { skills: sharedSkills, loading: sharedSkillsLoading } = useAgentSkills(projectRoot)

  const bot = useMemo(
    () => (botSlug ? bots.find((item) => item.slug === botSlug) : undefined),
    [bots, botSlug]
  )
  const categories = useMemo(() => botSettingsCategories(language), [language])
  const searchIndex = useMemo(() => botSettingsSearchIndex(language), [language])

  const [draft, setDraft] = useState<ManifestDraft | null>(null)
  const [hasManifestChanges, setHasManifestChanges] = useState(false)
  const [busy, setBusy] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)

  const [soul, setSoulState] = useState('')
  const [memory, setMemoryState] = useState('')
  const [userMd, setUserMdState] = useState('')
  const [topics, setTopics] = useState<BotMemoryTopic[]>([])
  const [topicName, setTopicNameState] = useState('')
  const [topicBody, setTopicBodyState] = useState('')
  const [skills, setSkills] = useState<BotSkillEntry[]>([])
  const [skillName, setSkillNameState] = useState('')
  const [skillBody, setSkillBodyState] = useState('')
  const [preview, setPreview] = useState<InjectionPreview | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  // Optimistic-lock revisions for the editable files, refreshed on load/save.
  const [soulRevision, setSoulRevision] = useState<string | undefined>(undefined)
  const [userRevision, setUserRevision] = useState<string | undefined>(undefined)
  const [memoryRevision, setMemoryRevision] = useState<string | undefined>(undefined)
  const [topicRevision, setTopicRevision] = useState<string | undefined>(undefined)

  // Per-file dirty flags feed the shared footer so a Markdown edit is never
  // forgotten while the manifest looks clean (and vice versa).
  const [soulDirty, setSoulDirty] = useState(false)
  const [userDirty, setUserDirty] = useState(false)
  const [memoryDirty, setMemoryDirty] = useState(false)
  const [topicDirty, setTopicDirty] = useState(false)
  const [skillDirty, setSkillDirty] = useState(false)

  const initializedSlugRef = useRef<string | null>(null)

  const loadBotFiles = useCallback(async (slug: string): Promise<void> => {
    const [soulFile, memoryFile, userFile, topicList, skillList] = await Promise.all([
      readBotFile(slug, BOT_FILE_TARGETS.soul),
      readBotFile(slug, BOT_FILE_TARGETS.memory),
      readBotFile(slug, BOT_FILE_TARGETS.user),
      listBotMemoryTopics(slug),
      listBotSkills(slug)
    ])
    setSoulState(soulFile.data?.content ?? '')
    setMemoryState(memoryFile.data?.content ?? '')
    setUserMdState(userFile.data?.content ?? '')
    setSoulRevision(soulFile.data?.revision)
    setMemoryRevision(memoryFile.data?.revision)
    setUserRevision(userFile.data?.revision)
    setTopics(topicList.data ?? [])
    setSkills(skillList.data ?? [])
    setSoulDirty(false)
    setUserDirty(false)
    setMemoryDirty(false)
    setTopicDirty(false)
    setSkillDirty(false)
  }, [])

  useEffect(() => {
    if (isOpen && botSlug && !bot) {
      void refreshBots()
    }
  }, [isOpen, botSlug, bot, refreshBots])

  useEffect(() => {
    if (!isOpen) {
      initializedSlugRef.current = null
      return
    }
    if (!bot || initializedSlugRef.current === bot.slug) return
    initializedSlugRef.current = bot.slug
    setDraft(draftFromBot(bot))
    setHasManifestChanges(false)
    setTopicNameState('')
    setTopicBodyState('')
    setTopicRevision(undefined)
    setSkillNameState('')
    setSkillBodyState('')
    setPreview(null)
    setPreviewOpen(false)
    void loadBotFiles(bot.slug)
  }, [isOpen, bot, loadBotFiles])

  const setSoul = useCallback((next: string) => {
    setSoulState(next)
    setSoulDirty(true)
  }, [])
  const setUserMd = useCallback((next: string) => {
    setUserMdState(next)
    setUserDirty(true)
  }, [])
  const setMemory = useCallback((next: string) => {
    setMemoryState(next)
    setMemoryDirty(true)
  }, [])
  const setTopicName = useCallback((next: string) => {
    setTopicNameState(next)
    setTopicDirty(true)
  }, [])
  const setTopicBody = useCallback((next: string) => {
    setTopicBodyState(next)
    setTopicDirty(true)
  }, [])
  const setSkillName = useCallback((next: string) => {
    setSkillNameState(next)
    setSkillDirty(true)
  }, [])
  const setSkillBody = useCallback((next: string) => {
    setSkillBodyState(next)
    setSkillDirty(true)
  }, [])

  const patchDraft = useCallback((patch: Partial<ManifestDraft>): void => {
    setDraft((current) => (current ? { ...current, ...patch } : current))
    setHasManifestChanges(true)
  }, [])

  const persistManifest = useCallback(
    async (nextDraft: ManifestDraft, quiet = false): Promise<boolean> => {
      if (!bot) return false
      if (!nextDraft.name.trim()) {
        toast.error('A bot needs a name')
        return false
      }
      setBusy(true)
      const outcome = await saveBot(saveInputFromDraft(bot, nextDraft))
      setBusy(false)
      if (!outcome.ok) {
        toast.error('Could not save the bot', { description: outcome.message })
        return false
      }
      pruneBotDerivedConfigs(outcome.data?.slug ?? bot.slug)
      setHasManifestChanges(false)
      if (!quiet) toast.success(`Saved ${nextDraft.name.trim()}`)
      await refreshBots()
      return true
    },
    [bot, refreshBots]
  )

  const handleAvatarChange = useCallback(
    async (encoded: string): Promise<void> => {
      if (!bot || !draft) return
      const previous = draft
      const next = { ...draft, avatar: encoded }
      setDraft(next)
      const ok = await persistManifest(next, true)
      if (!ok) setDraft(previous)
    },
    [bot, draft, persistManifest]
  )

  const handleEnabledChange = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (!bot || !draft) return
      const previous = draft
      const next = { ...draft, enabled }
      setDraft(next)
      const ok = await persistManifest(next, true)
      if (!ok) setDraft(previous)
    },
    [bot, draft, persistManifest]
  )

  const handleCopyPath = useCallback(async (): Promise<void> => {
    if (!bot) return
    await clipboardApi.writeText(bot.folderPath)
    toast.success('Path copied')
  }, [bot])

  const handleOpenFolder = useCallback(async (): Promise<void> => {
    if (!bot) return
    const outcome = await openBotFolder(bot.slug)
    if (!outcome.ok) {
      toast.error('Could not open the bot folder', { description: outcome.message })
    }
  }, [bot])

  const handleSaveSoulFiles = useCallback(async (): Promise<boolean> => {
    if (!bot) return false
    setBusy(true)
    const [soulOutcome, userOutcome] = await Promise.all([
      soulRevision
        ? writeBotFile(bot.slug, BOT_FILE_TARGETS.soul, soul, soulRevision)
        : writeBotFile(bot.slug, BOT_FILE_TARGETS.soul, soul),
      userRevision
        ? writeBotFile(bot.slug, BOT_FILE_TARGETS.user, userMd, userRevision)
        : writeBotFile(bot.slug, BOT_FILE_TARGETS.user, userMd)
    ])
    setBusy(false)
    if (soulOutcome.ok) {
      setSoulRevision(soulOutcome.data?.revision)
      setSoulDirty(false)
    }
    if (userOutcome.ok) {
      setUserRevision(userOutcome.data?.revision)
      setUserDirty(false)
    }
    if (!soulOutcome.ok || !userOutcome.ok) {
      notifyWriteFailure(soulOutcome.ok ? userOutcome : soulOutcome, 'Could not save the page')
      return false
    }
    setPreview(null)
    toast.success('Saved')
    await refreshBots()
    return true
  }, [bot, refreshBots, soul, soulRevision, userMd, userRevision])

  const handleTogglePreview = useCallback(async (): Promise<void> => {
    const next = !previewOpen
    setPreviewOpen(next)
    if (!next || !bot || preview) return
    const outcome = projectRoot
      ? await previewBot(bot.slug, projectRoot)
      : await previewBot(bot.slug)
    if (!outcome.ok) {
      toast.error('The preview could not be compiled', { description: outcome.message })
      return
    }
    setPreview(outcome.data ?? null)
  }, [bot, preview, previewOpen, projectRoot])

  const handleSaveMemory = useCallback(async (): Promise<boolean> => {
    if (!bot) return false
    setBusy(true)
    const outcome = memoryRevision
      ? await writeBotFile(bot.slug, BOT_FILE_TARGETS.memory, memory, memoryRevision)
      : await writeBotFile(bot.slug, BOT_FILE_TARGETS.memory, memory)
    setBusy(false)
    if (!outcome.ok) {
      notifyWriteFailure(outcome, 'Could not save the page')
      return false
    }
    setMemoryRevision(outcome.data?.revision)
    setMemoryDirty(false)
    toast.success('Saved')
    await refreshBots()
    return true
  }, [bot, memory, memoryRevision, refreshBots])

  const handleOpenTopic = useCallback(
    async (name: string): Promise<void> => {
      setTopicNameState(name)
      setTopicBodyState('')
      setTopicDirty(false)
      setTopicRevision(undefined)
      if (!bot || !name) return
      const outcome = await readBotFile(bot.slug, `memory/${name}.md`)
      setTopicBodyState(outcome.data?.content ?? '')
      setTopicRevision(outcome.data?.revision)
    },
    [bot]
  )

  const handleNewTopic = useCallback((): void => {
    setTopicNameState('')
    setTopicBodyState('')
    setTopicRevision(undefined)
    setTopicDirty(false)
  }, [])

  const handleSaveTopic = useCallback(async (): Promise<boolean> => {
    if (!bot) return false
    const trimmed = topicName.trim()
    if (!FILE_NAME_RE.test(trimmed)) {
      toast.error('Use lowercase letters, digits, dashes and underscores')
      return false
    }
    setBusy(true)
    const outcome = topicRevision
      ? await writeBotFile(bot.slug, `memory/${trimmed}.md`, topicBody, topicRevision)
      : await writeBotFile(bot.slug, `memory/${trimmed}.md`, topicBody)
    setBusy(false)
    if (!outcome.ok) {
      notifyWriteFailure(outcome, 'Could not save the page')
      return false
    }
    setTopicRevision(outcome.data?.revision)
    setTopicDirty(false)
    const refreshed = await listBotMemoryTopics(bot.slug)
    setTopics(refreshed.data ?? [])
    setTopicNameState(trimmed)
    toast.success('Saved')
    await refreshBots()
    return true
  }, [bot, refreshBots, topicBody, topicName, topicRevision])

  const handleOpenSkill = useCallback(
    async (name: string): Promise<void> => {
      setSkillNameState(name)
      setSkillBodyState('')
      setSkillDirty(false)
      if (!bot || !name) return
      const outcome = await readBotSkill(bot.slug, name)
      setSkillBodyState(outcome.ok ? (outcome.data?.content ?? '') : '')
    },
    [bot]
  )

  const handleNewSkill = useCallback((): void => {
    setSkillNameState('')
    setSkillBodyState('')
    setSkillDirty(false)
  }, [])

  const handleSaveSkill = useCallback(async (): Promise<boolean> => {
    if (!bot) return false
    const trimmed = skillName.trim()
    if (!FILE_NAME_RE.test(trimmed)) {
      toast.error('Use lowercase letters, digits, dashes and underscores')
      return false
    }
    setBusy(true)
    const outcome = await writeBotSkill(bot.slug, trimmed, skillBody)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the skill', { description: outcome.message })
      return false
    }
    setSkillDirty(false)
    const refreshed = await listBotSkills(bot.slug)
    setSkills(refreshed.data ?? [])
    setSkillNameState(trimmed)
    toast.success('Saved')
    await refreshBots()
    return true
  }, [bot, refreshBots, skillBody, skillName])

  const handleDiscard = useCallback((): void => {
    if (!bot || !draft) return
    setDraft(draftFromBot(bot))
    setHasManifestChanges(false)
    void loadBotFiles(bot.slug)
  }, [bot, draft, loadBotFiles])

  const hasUnsavedChanges =
    hasManifestChanges || soulDirty || userDirty || memoryDirty || topicDirty || skillDirty

  const handleSaveAll = useCallback(async (): Promise<void> => {
    if (!bot || !draft || busy) return
    if (hasManifestChanges && !(await persistManifest(draft))) return
    if (soulDirty || userDirty) {
      if (!(await handleSaveSoulFiles())) return
    }
    if (memoryDirty) {
      if (!(await handleSaveMemory())) return
    }
    if (topicDirty) {
      if (!(await handleSaveTopic())) return
    }
    if (skillDirty) {
      if (!(await handleSaveSkill())) return
    }
  }, [
    bot,
    busy,
    draft,
    hasManifestChanges,
    handleSaveMemory,
    handleSaveSkill,
    handleSaveSoulFiles,
    handleSaveTopic,
    memoryDirty,
    persistManifest,
    skillDirty,
    soulDirty,
    topicDirty,
    userDirty
  ])

  const handleConfirmDelete = useCallback(async (): Promise<void> => {
    if (!bot) return
    setDeleteConfirmOpen(false)
    setBusy(true)
    const outcome = await deleteBot(bot.slug)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not delete the bot', { description: outcome.message })
      return
    }
    toast.success(`Deleted ${bot.name}`)
    pruneBotDerivedConfigs(bot.slug)
    removeBotWorkspace(bot.slug)
    close()
  }, [bot, close, removeBotWorkspace])

  return {
    isOpen,
    bot,
    botPage,
    setBotPage,
    close,
    categories,
    searchIndex,
    draft,
    hasManifestChanges,
    busy,
    deleteConfirmOpen,
    setDeleteConfirmOpen,
    mcpServers,
    sharedSkills,
    sharedSkillsLoading,
    soul,
    setSoul,
    memory,
    setMemory,
    userMd,
    setUserMd,
    topics,
    topicName,
    setTopicName,
    topicBody,
    setTopicBody,
    skills,
    skillName,
    setSkillName,
    skillBody,
    setSkillBody,
    preview,
    previewOpen,
    patchDraft,
    handleAvatarChange,
    handleEnabledChange,
    handleCopyPath,
    handleOpenFolder,
    handleSaveSoulFiles,
    handleTogglePreview,
    handleSaveMemory,
    handleOpenTopic,
    handleNewTopic,
    handleSaveTopic,
    handleOpenSkill,
    handleNewSkill,
    handleSaveSkill,
    handleDiscard,
    handleSaveAll,
    handleConfirmDelete,
    hasUnsavedChanges
  }
}
