/**
 * Full-window Bot Settings view (`SettingsWindow` + `SettingsLayout`),
 * sharing the exact visual language, rail navigation, search index and save
 * choreography of Project Settings.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Info } from '@/components/icons'
import { SettingsLayout } from '@/components/settings/SettingsLayout'
import { SettingsWindow } from '@/components/settings/SettingsWindow'
import { Button } from '@/components/ui/button'
import { clipboardApi } from '@/lib/api'
import { pruneBotDerivedConfigs } from '@/lib/bot-derived-configs'
import {
  BOT_FILE_TARGETS,
  type BotMemoryTopic,
  type BotSkillEntry,
  type BotView,
  deleteBot,
  type EngineBinding,
  type InjectionPreview,
  listBotMemoryTopics,
  listBotSkills,
  type McpMode,
  type MemoryMode,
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
import { useT } from '@/lib/i18n'
import { useAcpStore } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { botSettingsCategories, botSettingsSearchIndex } from './bot-settings/categories'
import { BotConnectorsSection } from './bot-settings/connectors-section'
import { BotGeneralSection } from './bot-settings/general-section'
import { BotMemorySection } from './bot-settings/memory-section'
import { BotModelSection } from './bot-settings/model-section'
import { BotSoulSection } from './bot-settings/soul-section'
import { BotToolsSection } from './bot-settings/tools-section'

const FILE_NAME_RE = /^[a-z0-9_-]+$/

interface ManifestDraft {
  name: string
  avatar: string | null
  engineBinding: EngineBinding
  permissionBias: PermissionBias
  memoryMode: MemoryMode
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
    memoryMode: bot.memoryMode,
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
    memoryMode: draft.memoryMode,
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

export function BotSettingsModal(): React.JSX.Element {
  const isOpen = useSettingsModalStore((state) => state.view === 'bot')
  const botSlug = useSettingsModalStore((state) => state.botSlug)
  const botPage = useSettingsModalStore((state) => state.botPage)
  const setBotPage = useSettingsModalStore((state) => state.setBotPage)
  const close = useSettingsModalStore((state) => state.close)
  const language = useAppLanguage()
  const t = useT()

  const bots = useBotWorkspaceStore((state) => state.bots)
  const refreshBots = useBotWorkspaceStore((state) => state.refreshBots)
  const removeBotWorkspace = useBotWorkspaceStore((state) => state.removeBotWorkspace)
  const mcpServers = useAcpStore((state) => state.mcpServers)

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

  // File & preview states
  const [soul, setSoul] = useState('')
  const [memory, setMemory] = useState('')
  const [userMd, setUserMd] = useState('')
  const [topics, setTopics] = useState<BotMemoryTopic[]>([])
  const [topicName, setTopicName] = useState('')
  const [topicBody, setTopicBody] = useState('')
  const [skills, setSkills] = useState<BotSkillEntry[]>([])
  const [skillName, setSkillName] = useState('')
  const [skillBody, setSkillBody] = useState('')
  const [preview, setPreview] = useState<InjectionPreview | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)

  const initializedSlugRef = useRef<string | null>(null)

  const loadBotFiles = useCallback(async (slug: string): Promise<void> => {
    const [soulFile, memoryFile, userFile, topicList, skillList] = await Promise.all([
      readBotFile(slug, BOT_FILE_TARGETS.soul),
      readBotFile(slug, BOT_FILE_TARGETS.memory),
      readBotFile(slug, BOT_FILE_TARGETS.user),
      listBotMemoryTopics(slug),
      listBotSkills(slug)
    ])
    setSoul(soulFile.data?.content ?? '')
    setMemory(memoryFile.data?.content ?? '')
    setUserMd(userFile.data?.content ?? '')
    setTopics(topicList.data ?? [])
    setSkills(skillList.data ?? [])
  }, [])

  // Ensure bots list is loaded when BotSettings opens directly.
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
    setTopicName('')
    setTopicBody('')
    setSkillName('')
    setSkillBody('')
    setPreview(null)
    setPreviewOpen(false)
    void loadBotFiles(bot.slug)
  }, [isOpen, bot, loadBotFiles])

  const patchDraft = (patch: Partial<ManifestDraft>): void => {
    setDraft((current) => (current ? { ...current, ...patch } : current))
    setHasManifestChanges(true)
  }

  const persistManifest = async (nextDraft: ManifestDraft, quiet = false): Promise<boolean> => {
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
  }

  const handleAvatarChange = async (encoded: string): Promise<void> => {
    if (!bot || !draft) return
    const previous = draft
    const next = { ...draft, avatar: encoded }
    setDraft(next)
    const ok = await persistManifest(next, true)
    if (!ok) setDraft(previous)
  }

  const handleEnabledChange = async (enabled: boolean): Promise<void> => {
    if (!bot || !draft) return
    const previous = draft
    const next = { ...draft, enabled }
    setDraft(next)
    const ok = await persistManifest(next, true)
    if (!ok) setDraft(previous)
  }

  const handleCopyPath = async (): Promise<void> => {
    if (!bot) return
    await clipboardApi.writeText(bot.folderPath)
    toast.success('Path copied')
  }

  const handleOpenFolder = async (): Promise<void> => {
    if (!bot) return
    const outcome = await openBotFolder(bot.slug)
    if (!outcome.ok) {
      toast.error('Could not open the bot folder', { description: outcome.message })
    }
  }

  const handleSaveSoulFiles = async (): Promise<void> => {
    if (!bot) return
    setBusy(true)
    const [soulOutcome, userOutcome] = await Promise.all([
      writeBotFile(bot.slug, BOT_FILE_TARGETS.soul, soul),
      writeBotFile(bot.slug, BOT_FILE_TARGETS.user, userMd)
    ])
    setBusy(false)
    if (!soulOutcome.ok || !userOutcome.ok) {
      toast.error('Could not save the page', {
        description: soulOutcome.message ?? userOutcome.message
      })
      return
    }
    setPreview(null)
    toast.success('Saved')
    await refreshBots()
  }

  const handleTogglePreview = async (): Promise<void> => {
    const next = !previewOpen
    setPreviewOpen(next)
    if (!next || !bot || preview) return
    const outcome = await previewBot(bot.slug)
    if (!outcome.ok) {
      toast.error('The preview could not be compiled', { description: outcome.message })
      return
    }
    setPreview(outcome.data ?? null)
  }

  const handleSaveMemory = async (): Promise<void> => {
    if (!bot) return
    setBusy(true)
    const outcome = await writeBotFile(bot.slug, BOT_FILE_TARGETS.memory, memory)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the page', { description: outcome.message })
      return
    }
    toast.success('Saved')
    await refreshBots()
  }

  const handleOpenTopic = async (name: string): Promise<void> => {
    setTopicName(name)
    setTopicBody('')
    if (!bot || !name) return
    const outcome = await readBotFile(bot.slug, `memory/${name}.md`)
    setTopicBody(outcome.data?.content ?? '')
  }

  const handleSaveTopic = async (): Promise<void> => {
    if (!bot) return
    const trimmed = topicName.trim()
    if (!FILE_NAME_RE.test(trimmed)) {
      toast.error('Use lowercase letters, digits, dashes and underscores')
      return
    }
    setBusy(true)
    const outcome = await writeBotFile(bot.slug, `memory/${trimmed}.md`, topicBody)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the page', { description: outcome.message })
      return
    }
    const refreshed = await listBotMemoryTopics(bot.slug)
    setTopics(refreshed.data ?? [])
    setTopicName(trimmed)
    toast.success('Saved')
    await refreshBots()
  }

  const handleOpenSkill = async (name: string): Promise<void> => {
    setSkillName(name)
    setSkillBody('')
    if (!bot || !name) return
    const outcome = await readBotSkill(bot.slug, name)
    setSkillBody(outcome.ok ? (outcome.data?.content ?? '') : '')
  }

  const handleSaveSkill = async (): Promise<void> => {
    if (!bot) return
    const trimmed = skillName.trim()
    if (!FILE_NAME_RE.test(trimmed)) {
      toast.error('Use lowercase letters, digits, dashes and underscores')
      return
    }
    setBusy(true)
    const outcome = await writeBotSkill(bot.slug, trimmed, skillBody)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the skill', { description: outcome.message })
      return
    }
    const refreshed = await listBotSkills(bot.slug)
    setSkills(refreshed.data ?? [])
    setSkillName(trimmed)
    toast.success('Saved')
    await refreshBots()
  }

  const handleConfirmDelete = async (): Promise<void> => {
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
  }

  const subtitle = bot ? (
    <span className="inline-flex items-center gap-1.5">
      <BotAvatar avatar={draft?.avatar ?? bot.avatar} seed={bot.slug} size="sm" />
      <span className="truncate">{draft?.name.trim() || bot.name}</span>
    </span>
  ) : undefined

  const footer =
    bot && draft && hasManifestChanges ? (
      <div className="flex items-center justify-end gap-2">
        <p role="status" className="mr-auto flex items-center gap-2 text-xs text-muted-foreground">
          <Info size={14} aria-hidden="true" className="text-warning" />
          {t('Unsaved changes')}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8"
          disabled={busy}
          onClick={() => {
            setDraft(draftFromBot(bot))
            setHasManifestChanges(false)
          }}
        >
          {t('Discard')}
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-8"
          disabled={busy}
          onClick={() => void persistManifest(draft)}
        >
          {t('Save changes')}
        </Button>
      </div>
    ) : undefined

  return (
    <>
      <SettingsWindow isOpen={isOpen} onClose={close} title={t('Bot settings')}>
        <SettingsLayout
          categories={categories}
          searchIndex={searchIndex}
          title={t('Bot settings')}
          subtitle={subtitle}
          onClose={close}
          page={botPage ?? 'general'}
          onPageChange={setBotPage}
          footer={footer}
        >
          {bot && draft ? (
            <>
              <BotGeneralSection
                slug={bot.slug}
                name={draft.name}
                avatar={draft.avatar}
                enabled={draft.enabled}
                folderPath={bot.folderPath}
                busy={busy}
                onNameChange={(name) => patchDraft({ name })}
                onAvatarChange={(encoded) => void handleAvatarChange(encoded)}
                onEnabledChange={(enabled) => void handleEnabledChange(enabled)}
                onCopyPath={() => void handleCopyPath()}
                onOpenFolder={() => void handleOpenFolder()}
                onRequestDelete={() => setDeleteConfirmOpen(true)}
              />
              <BotModelSection
                engineBinding={draft.engineBinding}
                permissionBias={draft.permissionBias}
                folderPath={bot.folderPath}
                busy={busy}
                onEngineChange={(engineBinding) => patchDraft({ engineBinding })}
                onPermissionChange={(permissionBias) => patchDraft({ permissionBias })}
              />
              <BotSoulSection
                soul={soul}
                userMd={userMd}
                includeUserMd={draft.includeUserMd}
                preview={preview}
                previewOpen={previewOpen}
                busy={busy}
                onSoulChange={setSoul}
                onUserMdChange={setUserMd}
                onIncludeUserMdChange={(includeUserMd) => patchDraft({ includeUserMd })}
                onSaveSoulFiles={() => void handleSaveSoulFiles()}
                onTogglePreview={() => void handleTogglePreview()}
              />
              <BotMemorySection
                memoryMode={draft.memoryMode}
                memory={memory}
                topics={topics}
                topicName={topicName}
                topicBody={topicBody}
                busy={busy}
                onMemoryModeChange={(memoryMode) => patchDraft({ memoryMode })}
                onMemoryChange={setMemory}
                onSaveMemory={() => void handleSaveMemory()}
                onOpenTopic={(name) => void handleOpenTopic(name)}
                onNewTopic={() => {
                  setTopicName('')
                  setTopicBody('')
                }}
                onTopicNameChange={setTopicName}
                onTopicBodyChange={setTopicBody}
                onSaveTopic={() => void handleSaveTopic()}
              />
              <BotToolsSection
                mcpMode={draft.mcpMode}
                mcpServerIds={draft.mcpServerIds}
                availableMcpServers={mcpServers}
                skillMode={draft.skillMode}
                skillNames={draft.skillNames}
                skills={skills}
                skillName={skillName}
                skillBody={skillBody}
                busy={busy}
                onMcpModeChange={(mcpMode) => patchDraft({ mcpMode })}
                onMcpServerIdsChange={(mcpServerIds) => patchDraft({ mcpServerIds })}
                onSkillModeChange={(skillMode) => patchDraft({ skillMode })}
                onSkillNamesChange={(skillNames) => patchDraft({ skillNames })}
                onOpenSkill={(name) => void handleOpenSkill(name)}
                onNewSkill={() => {
                  setSkillName('')
                  setSkillBody('')
                }}
                onSkillNameChange={setSkillName}
                onSkillBodyChange={setSkillBody}
                onSaveSkill={() => void handleSaveSkill()}
                onOpenFolder={() => void handleOpenFolder()}
              />
              <BotConnectorsSection />
            </>
          ) : null}
        </SettingsLayout>
      </SettingsWindow>

      <ConfirmDialog
        isOpen={deleteConfirmOpen}
        title={t('Delete bot')}
        message={t('Delete this bot? Its SOUL.md, memory and skills are removed with it.')}
        confirmLabel={t('Delete')}
        cancelLabel={t('Cancel')}
        variant="danger"
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteConfirmOpen(false)}
      />
    </>
  )
}
