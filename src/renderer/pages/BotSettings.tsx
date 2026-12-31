/**
 * Full-window Bot Settings view (`SettingsWindow` + `SettingsLayout`),
 * sharing the exact visual language, rail navigation, search index and save
 * choreography of Project Settings.
 */

import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotSettingsSections } from '@/components/bots/bot-settings/form-sections'
import { useBotSettings } from '@/components/bots/bot-settings/use-bot-settings'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Info } from '@/components/icons'
import { SettingsLayout } from '@/components/settings/SettingsLayout'
import { SettingsWindow } from '@/components/settings/SettingsWindow'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n'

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
    setDeleteConfirmOpen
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
          <BotSettingsSections settings={settings} />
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
