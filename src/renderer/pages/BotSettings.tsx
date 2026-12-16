/**
 * Full-window Bot Settings view (`SettingsWindow` + `SettingsLayout`),
 * sharing the exact visual language, rail navigation, search index and save
 * choreography of Project Settings.
 */

import { BotAvatar } from '@/components/bots/BotAvatar'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Info } from '@/components/icons'
import { SettingsLayout } from '@/components/settings/SettingsLayout'
import { SettingsWindow } from '@/components/settings/SettingsWindow'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n'
import { BotConnectorsSection } from './bot-settings/connectors-section'
import { BotGeneralSection } from './bot-settings/general-section'
import { BotMemorySection } from './bot-settings/memory-section'
import { BotModelSection } from './bot-settings/model-section'
import { BotSoulSection } from './bot-settings/soul-section'
import { BotToolsSection } from './bot-settings/tools-section'
import { useBotSettings } from './bot-settings/use-bot-settings'

export function BotSettingsModal(): React.JSX.Element {
  const t = useT()
  const settings = useBotSettings()
  const {
    isOpen,
    bot,
    botPage,
    setBotPage,
    close,
    categories,
    searchIndex,
    draft,
    busy,
    deleteConfirmOpen,
    setDeleteConfirmOpen,
    mcpServers,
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
    patchDraft
  } = settings

  const subtitle = bot ? (
    <span className="inline-flex items-center gap-1.5">
      <BotAvatar avatar={draft?.avatar ?? bot.avatar} seed={bot.slug} size="sm" />
      <span className="truncate">{draft?.name.trim() || bot.name}</span>
    </span>
  ) : undefined

  const footer =
    bot && draft && settings.hasUnsavedChanges ? (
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
          onClick={settings.handleDiscard}
        >
          {t('Discard')}
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-8"
          disabled={busy}
          onClick={() => void settings.handleSaveAll()}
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
                onAvatarChange={(encoded) => void settings.handleAvatarChange(encoded)}
                onEnabledChange={(enabled) => void settings.handleEnabledChange(enabled)}
                onCopyPath={() => void settings.handleCopyPath()}
                onOpenFolder={() => void settings.handleOpenFolder()}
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
                onSaveSoulFiles={() => void settings.handleSaveSoulFiles()}
                onTogglePreview={() => void settings.handleTogglePreview()}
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
                onSaveMemory={() => void settings.handleSaveMemory()}
                onOpenTopic={(name) => void settings.handleOpenTopic(name)}
                onNewTopic={settings.handleNewTopic}
                onTopicNameChange={setTopicName}
                onTopicBodyChange={setTopicBody}
                onSaveTopic={() => void settings.handleSaveTopic()}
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
                onOpenSkill={(name) => void settings.handleOpenSkill(name)}
                onNewSkill={settings.handleNewSkill}
                onSkillNameChange={setSkillName}
                onSkillBodyChange={setSkillBody}
                onSaveSkill={() => void settings.handleSaveSkill()}
                onOpenFolder={() => void settings.handleOpenFolder()}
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
        onConfirm={() => void settings.handleConfirmDelete()}
        onCancel={() => setDeleteConfirmOpen(false)}
      />
    </>
  )
}
