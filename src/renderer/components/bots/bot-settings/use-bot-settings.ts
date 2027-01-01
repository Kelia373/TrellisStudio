import { useCallback, useEffect, useMemo } from 'react'
import { toast } from 'sonner'
import { useAgentSkills } from '@/hooks/use-agent-skills'
import { engineBindingAvailability } from '@/lib/account-availability'
import { clipboardApi } from '@/lib/api'
import {
  BOT_FILE_CONFLICT_CODE,
  BOT_FILE_TARGETS,
  type BotOutcome,
  type BotView,
  deleteBot,
  listBotMemoryTopics,
  listBotSkills,
  normalizePermissionBias,
  openBotFolder,
  previewBot,
  readBotFile,
  readBotSkill,
  type SaveBotInput,
  saveBot,
  saveInputFromBot,
  writeBotFile,
  writeBotSkill
} from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import {
  type BotSettingsDraftScope,
  type ManifestDraft,
  useBotSettingsDraftStore
} from '@/stores/bot-settings-draft-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useActiveProject, useProjects } from '@/stores/project-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { botSettingsCategories, botSettingsSearchIndex } from './categories'

export type { ManifestDraft } from '@/stores/bot-settings-draft-store'

const FILE_NAME_RE = /^[a-z0-9_-]+$/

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
    skillNames: bot.skillNames,
    defaultWorkingDir: bot.defaultWorkingDir?.trim() || null
  }
}

function saveInputFromDraft(bot: BotView, draft: ManifestDraft): SaveBotInput {
  return saveInputFromBot(bot, {
    name: draft.name.trim(),
    avatar: draft.avatar,
    engineBinding: draft.engineBinding,
    includeUserMd: draft.includeUserMd,
    mcpMode: draft.mcpMode,
    mcpServerIds: draft.mcpServerIds,
    skillMode: draft.skillMode,
    skillNames: draft.skillNames,
    permissionBias: draft.permissionBias,
    enabled: draft.enabled,
    defaultWorkingDir: draft.defaultWorkingDir?.trim() || null
  })
}

/** Surface a bot-file write failure; a stale optimistic revision gets the refresh hint. */
function notifyWriteFailure(outcome: BotOutcome<unknown>, fallback: string): void {
  if (outcome.code === BOT_FILE_CONFLICT_CODE) {
    toast.error('磁盘上的文件已被更新，请刷新后再保存。')
    return
  }
  toast.error(fallback, { description: outcome.message })
}

export interface UseBotSettingsOptions {
  /** Store key for this form instance. Panel uses its workspace id; modal uses `modal`. */
  scopeKey: string
  botSlug: string | null
  /** Whether this form is currently visible (modal closed drops its fresh draft). */
  active?: boolean
  page?: string | null
  onPageChange?: (page: string) => void
  onClose?: () => void
  /** Modal behavior: drop the draft when the window closes. */
  resetOnInactive?: boolean
}

export function useBotSettings(options?: UseBotSettingsOptions) {
  const panelOptions = options !== undefined
  const modalIsOpen = useSettingsModalStore((state) => state.view === 'bot')
  const modalBotSlug = useSettingsModalStore((state) => state.botSlug)
  const modalBotPage = useSettingsModalStore((state) => state.botPage)
  const setModalBotPage = useSettingsModalStore((state) => state.setBotPage)
  const closeModal = useSettingsModalStore((state) => state.close)
  const language = useAppLanguage()

  const isOpen = panelOptions ? (options.active ?? true) : modalIsOpen
  const botSlug = panelOptions ? (options.botSlug ?? null) : modalBotSlug
  const scopeKey = panelOptions ? options.scopeKey : 'modal'
  const botPage = panelOptions ? (options.page ?? null) : modalBotPage
  const setBotPage = panelOptions ? (options.onPageChange ?? (() => undefined)) : setModalBotPage
  const close = panelOptions ? (options.onClose ?? (() => undefined)) : closeModal
  const resetOnInactive = panelOptions ? (options.resetOnInactive ?? false) : true

  const bots = useBotWorkspaceStore((state) => state.bots)
  const refreshBots = useBotWorkspaceStore((state) => state.refreshBots)
  const removeBotWorkspace = useBotWorkspaceStore((state) => state.removeBotWorkspace)
  const mcpServers = useAcpStore((state) => state.mcpServers)
  const activeProject = useActiveProject()
  const projects = useProjects()
  const projectRoot = activeProject?.path
  const { skills: sharedSkills, loading: sharedSkillsLoading } = useAgentSkills(projectRoot)

  const bot = useMemo(
    () => (botSlug ? bots.find((item) => item.slug === botSlug) : undefined),
    [bots, botSlug]
  )
  const botAvailable = Boolean(bot)
  const categories = useMemo(() => botSettingsCategories(language), [language])
  const searchIndex = useMemo(() => botSettingsSearchIndex(language), [language])

  const storedScope = useBotSettingsDraftStore((state) => state.scopes[scopeKey])
  // Never expose another Bot's scope while an effect is swapping the target.
  const scope = storedScope && botSlug && storedScope.botSlug === botSlug ? storedScope : undefined

  const patchScope = useCallback(
    (slug: string, updater: (current: BotSettingsDraftScope) => BotSettingsDraftScope): void => {
      useBotSettingsDraftStore
        .getState()
        .patchScope(scopeKey, (current) => (current.botSlug === slug ? updater(current) : current))
    },
    [scopeKey]
  )

  const patchActiveScope = useCallback(
    (updater: (current: BotSettingsDraftScope) => BotSettingsDraftScope): void => {
      if (!botSlug) return
      patchScope(botSlug, updater)
    },
    [botSlug, patchScope]
  )

  const loadBotFiles = useCallback(
    async (slug: string, epoch: number): Promise<void> => {
      const [soulFile, memoryFile, userFile, topicList, skillList] = await Promise.all([
        readBotFile(slug, BOT_FILE_TARGETS.soul),
        readBotFile(slug, BOT_FILE_TARGETS.memory),
        readBotFile(slug, BOT_FILE_TARGETS.user),
        listBotMemoryTopics(slug),
        listBotSkills(slug)
      ])
      useBotSettingsDraftStore.getState().patchScope(scopeKey, (current) => {
        if (current.botSlug !== slug || current.epoch !== epoch) return current
        return {
          ...current,
          soul: soulFile.data?.content ?? '',
          memory: memoryFile.data?.content ?? '',
          userMd: userFile.data?.content ?? '',
          soulRevision: soulFile.data?.revision,
          memoryRevision: memoryFile.data?.revision,
          userRevision: userFile.data?.revision,
          topics: topicList.data ?? [],
          skills: skillList.data ?? [],
          soulDirty: false,
          userDirty: false,
          memoryDirty: false,
          topicDirty: false,
          skillDirty: false,
          filesStatus: 'ready'
        }
      })
    },
    [scopeKey]
  )

  useEffect(() => {
    if (isOpen && botSlug && !bot) {
      void refreshBots()
    }
  }, [isOpen, botSlug, bot, refreshBots])

  // Initialize the draft for this Bot and load its files once. An existing scope
  // for the same Bot is preserved verbatim so unsaved edits survive remounts.
  useEffect(() => {
    if (!isOpen) {
      if (resetOnInactive) useBotSettingsDraftStore.getState().dropScope(scopeKey)
      return
    }
    if (!botSlug || !botAvailable) return
    const target = useBotWorkspaceStore.getState().bots.find((item) => item.slug === botSlug)
    if (!target) return
    const draftStore = useBotSettingsDraftStore.getState()
    draftStore.initScope(scopeKey, target.slug, draftFromBot(target))
    const current = useBotSettingsDraftStore.getState().scopes[scopeKey]
    if (!current || current.botSlug !== target.slug) return
    if (current.filesStatus === 'ready' || current.filesStatus === 'loading') return
    const epoch = draftStore.bumpEpoch(scopeKey)
    draftStore.patchScope(scopeKey, (item) =>
      item.botSlug === target.slug ? { ...item, filesStatus: 'loading', epoch } : item
    )
    void loadBotFiles(target.slug, epoch)
    return () => {
      const live = useBotSettingsDraftStore.getState()
      if (resetOnInactive) {
        if (live.scopes[scopeKey]?.botSlug === target.slug) live.dropScope(scopeKey)
        return
      }
      const now = live.scopes[scopeKey]
      if (now?.botSlug === target.slug) live.invalidateScope(scopeKey)
    }
  }, [isOpen, botSlug, botAvailable, scopeKey, resetOnInactive, loadBotFiles])

  const setSoul = useCallback(
    (next: string) => patchActiveScope((current) => ({ ...current, soul: next, soulDirty: true })),
    [patchActiveScope]
  )
  const setUserMd = useCallback(
    (next: string) =>
      patchActiveScope((current) => ({ ...current, userMd: next, userDirty: true })),
    [patchActiveScope]
  )
  const setMemory = useCallback(
    (next: string) =>
      patchActiveScope((current) => ({ ...current, memory: next, memoryDirty: true })),
    [patchActiveScope]
  )
  const setTopicName = useCallback(
    (next: string) =>
      patchActiveScope((current) => ({ ...current, topicName: next, topicDirty: true })),
    [patchActiveScope]
  )
  const setTopicBody = useCallback(
    (next: string) =>
      patchActiveScope((current) => ({ ...current, topicBody: next, topicDirty: true })),
    [patchActiveScope]
  )
  const setSkillName = useCallback(
    (next: string) =>
      patchActiveScope((current) => ({ ...current, skillName: next, skillDirty: true })),
    [patchActiveScope]
  )
  const setSkillBody = useCallback(
    (next: string) =>
      patchActiveScope((current) => ({ ...current, skillBody: next, skillDirty: true })),
    [patchActiveScope]
  )

  const patchDraft = useCallback(
    (patch: Partial<ManifestDraft>): void => {
      patchActiveScope((current) => ({
        ...current,
        draft: current.draft ? { ...current.draft, ...patch } : current.draft,
        hasManifestChanges: current.draft !== null,
        manifestVersion: current.manifestVersion + 1
      }))
    },
    [patchActiveScope]
  )

  const persistManifest = useCallback(
    async (
      targetBot: BotView,
      nextDraft: ManifestDraft,
      version: number,
      quiet = false
    ): Promise<boolean> => {
      if (!nextDraft.name.trim()) {
        toast.error('请填写 Bot 名称')
        return false
      }
      let availability = useQuotaStore.getState().availability
      if (!availability.loaded) {
        await useQuotaStore.getState().reloadAccountAvailability()
        availability = useQuotaStore.getState().availability
      }
      const bindingCheck = engineBindingAvailability(
        nextDraft.engineBinding,
        availability.loaded ? availability.snapshot : null,
        useAcpStore.getState().agentConfigs ?? []
      )
      if (!bindingCheck.available) {
        toast.error('该 Bot 的历史绑定当前不可用，不能作为新的有效配置保存', {
          description: bindingCheck.reason ?? undefined
        })
        return false
      }
      patchScope(targetBot.slug, (current) => ({ ...current, busy: true }))
      const outcome = await saveBot(saveInputFromDraft(targetBot, nextDraft))
      patchScope(targetBot.slug, (current) => ({
        ...current,
        busy: false,
        // A save that started before newer edits must not clear their dirty mark.
        hasManifestChanges: current.manifestVersion === version ? false : current.hasManifestChanges
      }))
      if (!outcome.ok) {
        toast.error('无法保存 Bot 设置', { description: outcome.message })
        return false
      }
      if (!quiet) toast.success(`已保存 ${nextDraft.name.trim()}`)
      await refreshBots()
      return true
    },
    [patchScope, refreshBots]
  )

  const handleAvatarChange = useCallback(
    async (encoded: string): Promise<void> => {
      if (!bot || !scope?.draft) return
      const targetBot = bot
      const previous = scope.draft
      const nextDraft = { ...previous, avatar: encoded }
      const version = scope.manifestVersion + 1
      patchScope(targetBot.slug, (current) =>
        current.draft === previous
          ? { ...current, draft: nextDraft, manifestVersion: version }
          : current
      )
      const ok = await persistManifest(targetBot, nextDraft, version, true)
      if (!ok) {
        patchScope(targetBot.slug, (current) =>
          current.manifestVersion === version ? { ...current, draft: previous } : current
        )
      }
    },
    [bot, persistManifest, patchScope, scope]
  )

  const handleEnabledChange = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (!bot || !scope?.draft) return
      const targetBot = bot
      const previous = scope.draft
      const nextDraft = { ...previous, enabled }
      const version = scope.manifestVersion + 1
      patchScope(targetBot.slug, (current) =>
        current.draft === previous
          ? { ...current, draft: nextDraft, manifestVersion: version }
          : current
      )
      const ok = await persistManifest(targetBot, nextDraft, version, true)
      if (!ok) {
        patchScope(targetBot.slug, (current) =>
          current.manifestVersion === version ? { ...current, draft: previous } : current
        )
      }
    },
    [bot, persistManifest, patchScope, scope]
  )

  const handleCopyPath = useCallback(async (): Promise<void> => {
    if (!bot) return
    await clipboardApi.writeText(bot.folderPath)
    toast.success('已复制路径')
  }, [bot])

  const handleOpenFolder = useCallback(async (): Promise<void> => {
    if (!bot) return
    const targetBot = bot
    const outcome = await openBotFolder(targetBot.slug)
    if (!outcome.ok) {
      toast.error('无法打开 Bot 目录', { description: outcome.message })
    }
  }, [bot])

  const handleSaveSoulFiles = useCallback(async (): Promise<boolean> => {
    if (!bot || !scope) return false
    const targetBot = bot
    const captured = {
      soul: scope.soul,
      userMd: scope.userMd,
      soulRevision: scope.soulRevision,
      userRevision: scope.userRevision
    }
    patchScope(targetBot.slug, (current) => ({ ...current, busy: true }))
    const [soulOutcome, userOutcome] = await Promise.all([
      captured.soulRevision
        ? writeBotFile(targetBot.slug, BOT_FILE_TARGETS.soul, captured.soul, captured.soulRevision)
        : writeBotFile(targetBot.slug, BOT_FILE_TARGETS.soul, captured.soul),
      captured.userRevision
        ? writeBotFile(
            targetBot.slug,
            BOT_FILE_TARGETS.user,
            captured.userMd,
            captured.userRevision
          )
        : writeBotFile(targetBot.slug, BOT_FILE_TARGETS.user, captured.userMd)
    ])
    patchScope(targetBot.slug, (current) => {
      const next = { ...current, busy: false }
      if (soulOutcome.ok) {
        next.soulRevision = soulOutcome.data?.revision
        if (current.soul === captured.soul) next.soulDirty = false
      }
      if (userOutcome.ok) {
        next.userRevision = userOutcome.data?.revision
        if (current.userMd === captured.userMd) next.userDirty = false
      }
      if (soulOutcome.ok && userOutcome.ok) next.preview = null
      return next
    })
    if (!soulOutcome.ok || !userOutcome.ok) {
      notifyWriteFailure(soulOutcome.ok ? userOutcome : soulOutcome, '无法保存文件')
      return false
    }
    toast.success('已保存')
    await refreshBots()
    return true
  }, [bot, patchScope, refreshBots, scope])

  const handleTogglePreview = useCallback(async (): Promise<void> => {
    if (!bot || !scope) return
    const targetBot = bot
    const epoch = scope.epoch
    const next = !scope.previewOpen
    patchScope(targetBot.slug, (current) => ({ ...current, previewOpen: next }))
    if (!next || scope.preview) return
    const root = projectRoot
    const outcome = root ? await previewBot(targetBot.slug, root) : await previewBot(targetBot.slug)
    const live = useBotSettingsDraftStore.getState().scopes[scopeKey]
    if (!live || live.botSlug !== targetBot.slug || live.epoch !== epoch || !live.previewOpen) {
      return
    }
    if (!outcome.ok) {
      toast.error('无法编译注入预览', { description: outcome.message })
      return
    }
    patchScope(targetBot.slug, (current) => ({
      ...current,
      preview: outcome.data ?? null
    }))
  }, [bot, patchScope, projectRoot, scope, scopeKey])

  const handleSaveMemory = useCallback(async (): Promise<boolean> => {
    if (!bot || !scope) return false
    const targetBot = bot
    const captured = { memory: scope.memory, revision: scope.memoryRevision }
    patchScope(targetBot.slug, (current) => ({ ...current, busy: true }))
    const outcome = captured.revision
      ? await writeBotFile(
          targetBot.slug,
          BOT_FILE_TARGETS.memory,
          captured.memory,
          captured.revision
        )
      : await writeBotFile(targetBot.slug, BOT_FILE_TARGETS.memory, captured.memory)
    patchScope(targetBot.slug, (current) => {
      if (!outcome.ok) return { ...current, busy: false }
      return {
        ...current,
        busy: false,
        memoryRevision: outcome.data?.revision,
        memoryDirty: current.memory === captured.memory ? false : current.memoryDirty
      }
    })
    if (!outcome.ok) {
      notifyWriteFailure(outcome, '无法保存记忆文件')
      return false
    }
    toast.success('已保存')
    await refreshBots()
    return true
  }, [bot, patchScope, refreshBots, scope])

  const handleOpenTopic = useCallback(
    async (name: string): Promise<void> => {
      if (!bot || !scope) return
      const targetBot = bot
      const epoch = scope.epoch
      patchScope(targetBot.slug, (current) => ({
        ...current,
        topicName: name,
        topicBody: '',
        topicDirty: false,
        topicRevision: undefined
      }))
      if (!name) return
      const outcome = await readBotFile(targetBot.slug, `memory/${name}.md`)
      const live = useBotSettingsDraftStore.getState().scopes[scopeKey]
      if (
        !live ||
        live.botSlug !== targetBot.slug ||
        live.epoch !== epoch ||
        live.topicName !== name
      ) {
        return
      }
      patchScope(targetBot.slug, (current) => ({
        ...current,
        topicBody: outcome.data?.content ?? '',
        topicRevision: outcome.data?.revision
      }))
    },
    [bot, patchScope, scope, scopeKey]
  )

  const handleNewTopic = useCallback((): void => {
    patchActiveScope((current) => ({
      ...current,
      topicName: '',
      topicBody: '',
      topicRevision: undefined,
      topicDirty: false
    }))
  }, [patchActiveScope])

  const handleSaveTopic = useCallback(async (): Promise<boolean> => {
    if (!bot || !scope) return false
    const targetBot = bot
    const trimmed = scope.topicName.trim()
    if (!FILE_NAME_RE.test(trimmed)) {
      toast.error('文件名仅支持小写字母、数字、短横线和下划线')
      return false
    }
    const captured = {
      name: trimmed,
      body: scope.topicBody,
      revision: scope.topicRevision,
      epoch: scope.epoch
    }
    patchScope(targetBot.slug, (current) => ({ ...current, busy: true }))
    const outcome = captured.revision
      ? await writeBotFile(
          targetBot.slug,
          `memory/${captured.name}.md`,
          captured.body,
          captured.revision
        )
      : await writeBotFile(targetBot.slug, `memory/${captured.name}.md`, captured.body)
    patchScope(targetBot.slug, (current) => {
      if (!outcome.ok) return { ...current, busy: false }
      const sameName = current.topicName.trim() === captured.name
      return {
        ...current,
        busy: false,
        topicName: sameName ? current.topicName.trim() : current.topicName,
        topicRevision: sameName ? outcome.data?.revision : current.topicRevision,
        topicDirty: sameName && current.topicBody === captured.body ? false : current.topicDirty
      }
    })
    if (!outcome.ok) {
      notifyWriteFailure(outcome, '无法保存主题笔记')
      return false
    }
    const refreshed = await listBotMemoryTopics(targetBot.slug)
    const live = useBotSettingsDraftStore.getState().scopes[scopeKey]
    if (live && live.botSlug === targetBot.slug && live.epoch === captured.epoch) {
      patchScope(targetBot.slug, (current) => ({ ...current, topics: refreshed.data ?? [] }))
    }
    toast.success('已保存')
    await refreshBots()
    return true
  }, [bot, patchScope, refreshBots, scope, scopeKey])

  const handleOpenSkill = useCallback(
    async (name: string): Promise<void> => {
      if (!bot || !scope) return
      const targetBot = bot
      const epoch = scope.epoch
      patchScope(targetBot.slug, (current) => ({
        ...current,
        skillName: name,
        skillBody: '',
        skillDirty: false
      }))
      if (!name) return
      const outcome = await readBotSkill(targetBot.slug, name)
      const live = useBotSettingsDraftStore.getState().scopes[scopeKey]
      if (
        !live ||
        live.botSlug !== targetBot.slug ||
        live.epoch !== epoch ||
        live.skillName !== name
      ) {
        return
      }
      patchScope(targetBot.slug, (current) => ({
        ...current,
        skillBody: outcome.ok ? (outcome.data?.content ?? '') : ''
      }))
    },
    [bot, patchScope, scope, scopeKey]
  )

  const handleNewSkill = useCallback((): void => {
    patchActiveScope((current) => ({
      ...current,
      skillName: '',
      skillBody: '',
      skillDirty: false
    }))
  }, [patchActiveScope])

  const handleSaveSkill = useCallback(async (): Promise<boolean> => {
    if (!bot || !scope) return false
    const targetBot = bot
    const trimmed = scope.skillName.trim()
    if (!FILE_NAME_RE.test(trimmed)) {
      toast.error('文件名仅支持小写字母、数字、短横线和下划线')
      return false
    }
    const captured = { name: trimmed, body: scope.skillBody, epoch: scope.epoch }
    patchScope(targetBot.slug, (current) => ({ ...current, busy: true }))
    const outcome = await writeBotSkill(targetBot.slug, captured.name, captured.body)
    patchScope(targetBot.slug, (current) => {
      if (!outcome.ok) return { ...current, busy: false }
      const sameName = current.skillName.trim() === captured.name
      return {
        ...current,
        busy: false,
        skillName: sameName ? current.skillName.trim() : current.skillName,
        skillDirty: sameName && current.skillBody === captured.body ? false : current.skillDirty
      }
    })
    if (!outcome.ok) {
      toast.error('无法保存技能文件', { description: outcome.message })
      return false
    }
    const refreshed = await listBotSkills(targetBot.slug)
    const live = useBotSettingsDraftStore.getState().scopes[scopeKey]
    if (live && live.botSlug === targetBot.slug && live.epoch === captured.epoch) {
      patchScope(targetBot.slug, (current) => ({ ...current, skills: refreshed.data ?? [] }))
    }
    toast.success('已保存')
    await refreshBots()
    return true
  }, [bot, patchScope, refreshBots, scope, scopeKey])

  const handleDiscard = useCallback((): void => {
    if (!bot) return
    const targetBot = bot
    const draftStore = useBotSettingsDraftStore.getState()
    const epoch = draftStore.bumpEpoch(scopeKey)
    patchScope(targetBot.slug, (current) => ({
      ...current,
      draft: draftFromBot(targetBot),
      hasManifestChanges: false,
      manifestVersion: current.manifestVersion + 1,
      soulDirty: false,
      userDirty: false,
      memoryDirty: false,
      topicDirty: false,
      skillDirty: false,
      topicName: '',
      topicBody: '',
      topicRevision: undefined,
      skillName: '',
      skillBody: '',
      preview: null,
      previewOpen: false,
      epoch,
      filesStatus: 'loading'
    }))
    void loadBotFiles(targetBot.slug, epoch)
  }, [bot, loadBotFiles, patchScope, scopeKey])

  const hasUnsavedChanges = Boolean(
    scope &&
      (scope.hasManifestChanges ||
        scope.soulDirty ||
        scope.userDirty ||
        scope.memoryDirty ||
        scope.topicDirty ||
        scope.skillDirty)
  )

  const handleSaveAll = useCallback(async (): Promise<void> => {
    if (!bot || !scope || scope.busy) return
    if (scope.hasManifestChanges) {
      const targetDraft = scope.draft
      if (!targetDraft) return
      const ok = await persistManifest(bot, targetDraft, scope.manifestVersion)
      if (!ok) return
    }
    const latest = useBotSettingsDraftStore.getState().scopes[scopeKey]
    if (!latest || latest.botSlug !== bot.slug) return
    if (latest.soulDirty || latest.userDirty) {
      if (!(await handleSaveSoulFiles())) return
    }
    if (latest.memoryDirty) {
      if (!(await handleSaveMemory())) return
    }
    if (latest.topicDirty) {
      if (!(await handleSaveTopic())) return
    }
    if (latest.skillDirty) {
      if (!(await handleSaveSkill())) return
    }
  }, [
    bot,
    handleSaveMemory,
    handleSaveSkill,
    handleSaveSoulFiles,
    handleSaveTopic,
    persistManifest,
    scope,
    scopeKey
  ])

  const handleConfirmDelete = useCallback(async (): Promise<void> => {
    if (!bot) return
    const targetBot = bot
    patchScope(targetBot.slug, (current) => ({ ...current, deleteConfirmOpen: false, busy: true }))
    const outcome = await deleteBot(targetBot.slug)
    if (!outcome.ok) {
      patchScope(targetBot.slug, (current) => ({ ...current, busy: false }))
      toast.error('无法删除该 Bot', { description: outcome.message })
      return
    }
    toast.success(`已删除 ${targetBot.name}`)
    removeBotWorkspace(targetBot.slug)
    useBotSettingsDraftStore.getState().dropScope(scopeKey)
    close()
  }, [bot, close, patchScope, removeBotWorkspace, scopeKey])

  return {
    isOpen,
    bot,
    botPage,
    setBotPage,
    close,
    categories,
    searchIndex,
    draft: scope?.draft ?? null,
    hasManifestChanges: scope?.hasManifestChanges ?? false,
    busy: scope?.busy ?? false,
    deleteConfirmOpen: scope?.deleteConfirmOpen ?? false,
    setDeleteConfirmOpen: (open: boolean) => {
      patchActiveScope((current) => ({ ...current, deleteConfirmOpen: open }))
    },
    mcpServers,
    projects,
    sharedSkills,
    sharedSkillsLoading,
    soul: scope?.soul ?? '',
    setSoul,
    memory: scope?.memory ?? '',
    setMemory,
    userMd: scope?.userMd ?? '',
    setUserMd,
    topics: scope?.topics ?? [],
    topicName: scope?.topicName ?? '',
    setTopicName,
    topicBody: scope?.topicBody ?? '',
    setTopicBody,
    skills: scope?.skills ?? [],
    skillName: scope?.skillName ?? '',
    setSkillName,
    skillBody: scope?.skillBody ?? '',
    setSkillBody,
    preview: scope?.preview ?? null,
    previewOpen: scope?.previewOpen ?? false,
    loading: isOpen && Boolean(bot) && scope?.filesStatus !== 'ready',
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
