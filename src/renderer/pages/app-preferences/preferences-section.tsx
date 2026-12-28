import { useMemo, useState } from 'react'
import { ChevronDown } from '@/components/icons'
import { ColorSwatchGroup } from '@/components/settings/ColorSwatchGroup'
import { InlineThemePicker, ThemePaletteChip } from '@/components/settings/InlineThemePicker'
import { rowId } from '@/components/settings/row-id'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow, settingsDescriptionId } from '@/components/settings/SettingsRow'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { SettingsStepper } from '@/components/settings/SettingsStepper'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { useUpdateAppSetting, useUpdateAppSettings } from '@/hooks/use-app-settings'
import { isTranslucentRailSupported } from '@/hooks/use-translucent-rail'
import { canOpenInTroupeBrowser } from '@/lib/browser/open-in-troupe-browser'
import { scheduleAllDirtyAutoSaves } from '@/lib/editor-auto-save'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { isMac } from '@/lib/platform'
import { isTauriContext } from '@/lib/tauri-runtime'
import { getColorThemeDefinition, getEffectiveThemeId, getPickerApplySettings } from '@/lib/themes'
import { cn } from '@/lib/utils'
import {
  useAppearanceMode,
  useAppLanguage,
  useAppSettingsStore,
  useColorTheme,
  useDefaultProjectColor,
  useEditorAutoSave,
  useEditorAutoSaveDelayMs,
  useLinkOpenMode,
  useNotifyOnAgentChatNeedsYou,
  useNotifyOnAgentChatTurnFinished,
  useNotifyOnTerminalIdle,
  useTranslucentRail,
  useUiZoomLevel
} from '@/stores/app-settings-store'
import type { ProjectColor } from '@/types/project'
import {
  type AppLanguage,
  DEFAULT_APP_SETTINGS,
  EDITOR_AUTO_SAVE_DELAY_OPTIONS,
  LANGUAGE_OPTIONS,
  LINK_OPEN_MODE_OPTIONS,
  type LinkOpenMode,
  REGION_FONT_SIZE_MAX,
  REGION_FONT_SIZE_MIN,
  type RegionFontSettingKey,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEP
} from '@/types/settings'

/** Auto save is one choice: off, or on after one of the delays. */
const AUTO_SAVE_OFF = 'off'

const isAppLanguage = (value: string): value is AppLanguage =>
  LANGUAGE_OPTIONS.some((option) => option.value === value)

const isLinkOpenMode = (value: string): value is LinkOpenMode =>
  LINK_OPEN_MODE_OPTIONS.some((option) => option.value === value)

/**
 * The Preferences page: how Trellis looks, when it notifies you, where links
 * open, how files save, and what new projects start with.
 */
export function PreferencesSection(): React.JSX.Element {
  return (
    <SettingsSection id="preferences">
      <AppearanceGroup />
      <RegionFontSizeGroup />
      <NotificationsGroup />
      {canOpenInTroupeBrowser() && <LinksGroup />}
      <EditorGroup />
      <NewProjectsGroup />
    </SettingsSection>
  )
}

const REGION_FONT_ROWS: ReadonlyArray<{
  settingKey: RegionFontSettingKey
  slug: string
  label: string
  description: string
}> = [
  {
    settingKey: 'chatFontSize',
    slug: 'chat-font-size',
    label: 'Chat text size',
    description: 'Chat transcript and Markdown text.'
  },
  {
    settingKey: 'explorerFontSize',
    slug: 'explorer-font-size',
    label: 'File explorer text size',
    description: 'File tree rows and folders.'
  },
  {
    settingKey: 'editorFontSize',
    slug: 'editor-font-size',
    label: 'Editor text size',
    description: 'Code editor font size.'
  },
  {
    settingKey: 'sidebarFontSize',
    slug: 'sidebar-font-size',
    label: 'Sidebar text size',
    description: 'Projects and chats in the sidebar.'
  }
]

function RegionFontSizeGroup(): React.JSX.Element {
  const t = useT()
  return (
    <SettingsGroup
      title={t('Text sizes')}
      description={t('Per-area text size. Ctrl+wheel over an area changes it; Ctrl+0 resets it.')}
    >
      <SettingsCard>
        {REGION_FONT_ROWS.map((row) => (
          <RegionFontRow key={row.settingKey} {...row} />
        ))}
      </SettingsCard>
    </SettingsGroup>
  )
}

function RegionFontRow({
  settingKey,
  slug,
  label,
  description
}: {
  settingKey: RegionFontSettingKey
  slug: string
  label: string
  description: string
}): React.JSX.Element {
  const t = useT()
  const updateSetting = useUpdateAppSetting()
  const value = useAppSettingsStore((state) => state.settings[settingKey])
  return (
    <SettingsRow id={rowId(slug)} label={t(label)} describes={slug} description={t(description)}>
      <SettingsStepper
        role="group"
        aria-label={t(label)}
        aria-describedby={settingsDescriptionId(slug)}
        value={value}
        min={REGION_FONT_SIZE_MIN}
        max={REGION_FONT_SIZE_MAX}
        onValueChange={(next) => updateSetting(settingKey, next)}
        format={(next) => `${next} px`}
        decrementLabel={t('Decrease text size')}
        incrementLabel={t('Increase text size')}
      />
    </SettingsRow>
  )
}

function AppearanceGroup(): React.JSX.Element {
  const t = useT()
  const updateSetting = useUpdateAppSetting()
  const updateSettings = useUpdateAppSettings()
  const language = useAppLanguage()
  const uiZoomLevel = useUiZoomLevel()
  const translucentRail = useTranslucentRail()
  const colorTheme = useColorTheme()
  const appearanceMode = useAppearanceMode()
  const [themePickerOpen, setThemePickerOpen] = useState(false)
  const effectiveThemeId = getEffectiveThemeId(colorTheme, appearanceMode)
  const themeDefinition = getColorThemeDefinition(effectiveThemeId)
  // Web (#858): Ctrl+=/-/0 are the browser zoom keys; the web defaults use Alt.
  const zoomKeys =
    language === 'zh-CN'
      ? isTauriContext()
        ? 'Ctrl+=、Ctrl+- 和 Ctrl+0'
        : 'Alt+=、Alt+- 和 Alt+0'
      : isTauriContext()
        ? 'Ctrl+=, Ctrl+- and Ctrl+0'
        : 'Alt+=, Alt+- and Alt+0'

  const handleSelectTheme = (themeId: string): void => {
    const apply = getPickerApplySettings(themeId)
    void updateSettings({
      colorTheme: apply.colorTheme,
      appearanceMode: apply.appearanceMode
    })
  }

  const handleLanguageChange = async (value: string): Promise<void> => {
    if (!isAppLanguage(value)) return
    await updateSetting('language', value)
    void logFrontendError({
      level: 'info',
      source: 'AppPreferences.language',
      message: `Display language changed to ${value}`
    })
  }

  const handleTranslucentRailToggle = async (enabled: boolean): Promise<void> => {
    await updateSetting('translucentRail', enabled)
    void logFrontendError({
      level: 'info',
      source: 'AppPreferences.translucentRail',
      message: `Translucent sidebar ${enabled ? 'enabled' : 'disabled'}`
    })
  }

  return (
    <SettingsGroup
      title={t('Appearance')}
      description={t('Theme, interface zoom, and window chrome.')}
    >
      <SettingsCard>
        <SettingsRow
          id={rowId('app-language')}
          htmlFor="app-language"
          label={t('Language')}
          description={t('Choose the display language for the Trellis interface.')}
        >
          <SettingsSelect
            id="app-language"
            aria-describedby={settingsDescriptionId('app-language')}
            options={LANGUAGE_OPTIONS}
            value={language}
            onValueChange={(value) => void handleLanguageChange(value)}
          />
        </SettingsRow>
        <div>
          <SettingsRow
            id={rowId('color-theme')}
            label={t('Theme')}
            description={
              <span className="inline-flex items-center gap-2">
                <ThemePaletteChip themeId={effectiveThemeId} />
                <span data-i18n-ignore="true" className="text-secondary-foreground">
                  {themeDefinition.name}
                </span>
                <span className="text-muted-foreground">
                  · {themeDefinition.appearance === 'dark' ? t('Dark') : t('Light')}
                </span>
              </span>
            }
            layout="inline"
          >
            <Button
              type="button"
              variant="secondary"
              size="xs"
              aria-expanded={themePickerOpen}
              onClick={() => setThemePickerOpen((open) => !open)}
            >
              {themePickerOpen ? t('Done') : t('Change theme')}
              <ChevronDown
                size={12}
                aria-hidden="true"
                className={cn(
                  'transition-transform duration-150 ease-out motion-reduce:transition-none',
                  themePickerOpen && 'rotate-180'
                )}
              />
            </Button>
          </SettingsRow>
          {themePickerOpen && (
            <div className="border-t-[0.5px] border-border">
              <InlineThemePicker activeThemeId={effectiveThemeId} onSelect={handleSelectTheme} />
            </div>
          )}
        </div>
        <SettingsRow
          id={rowId('ui-zoom')}
          label={t('Interface zoom')}
          describes="ui-zoom"
          description={t(
            `Make everything larger or smaller, from 50% to 300%. ${zoomKeys} also work.`
          )}
        >
          <SettingsStepper
            role="group"
            aria-label={t('Interface zoom')}
            aria-describedby={settingsDescriptionId('ui-zoom')}
            value={uiZoomLevel}
            min={UI_ZOOM_MIN}
            max={UI_ZOOM_MAX}
            step={UI_ZOOM_STEP}
            onValueChange={(value) => updateSetting('uiZoomLevel', value)}
            format={(value) => `${Math.round(value * 100)}%`}
            decrementLabel={t('Decrease interface zoom')}
            incrementLabel={t('Increase interface zoom')}
            resetValue={UI_ZOOM_DEFAULT}
            resetLabel={t('Reset to 100%')}
          />
        </SettingsRow>
        {isTranslucentRailSupported() && (
          <SettingsSwitchRow
            id="translucent-rail"
            label={t('Translucent sidebar')}
            description={t(
              'Show the desktop through the project sidebar, like Finder. Chats, terminals and editors stay solid.'
            )}
            checked={translucentRail}
            onToggle={handleTranslucentRailToggle}
          />
        )}
      </SettingsCard>
    </SettingsGroup>
  )
}

function NotificationsGroup(): React.JSX.Element {
  const t = useT()
  const updateSetting = useUpdateAppSetting()
  const notifyOnTerminalIdle = useNotifyOnTerminalIdle()
  const notifyOnAgentChatTurnFinished = useNotifyOnAgentChatTurnFinished()
  const notifyOnAgentChatNeedsYou = useNotifyOnAgentChatNeedsYou()
  return (
    <SettingsGroup
      title={t('Notifications')}
      description={t('Choose when Trellis alerts you in the background.')}
    >
      <SettingsCard>
        <SettingsSwitchRow
          id="notify-needs-you"
          label={t('Notify when an agent chat needs you')}
          description={t('An agent waits for your approval or an answer.')}
          checked={notifyOnAgentChatNeedsYou}
          onToggle={(enabled) => updateSetting('notifyOnAgentChatNeedsYou', enabled)}
        />
        <SettingsSwitchRow
          id="notify-turn-finished"
          label={t('Notify when an agent chat turn finishes')}
          description={t('A chat turn ends and nothing is queued.')}
          checked={notifyOnAgentChatTurnFinished}
          onToggle={(enabled) => updateSetting('notifyOnAgentChatTurnFinished', enabled)}
        />
        <SettingsSwitchRow
          id="notify-terminal-idle"
          label={t('Notify when a terminal agent finishes')}
          description={t('A long-running terminal tab goes quiet.')}
          checked={notifyOnTerminalIdle}
          onToggle={(enabled) => updateSetting('notifyOnTerminalIdle', enabled)}
        />
      </SettingsCard>
    </SettingsGroup>
  )
}

function LinksGroup(): React.JSX.Element {
  const t = useT()
  const updateSetting = useUpdateAppSetting()
  const linkOpenMode = useLinkOpenMode()
  const clickKey = isMac ? '⌘' : 'Ctrl'
  const linkOpenOptions = useMemo(
    () =>
      LINK_OPEN_MODE_OPTIONS.map((option) => ({
        ...option,
        label: t(option.label)
      })),
    [t]
  )
  return (
    <SettingsGroup
      title={t('Links')}
      description={t('Control where links from chats and terminals open.')}
    >
      <SettingsCard>
        <SettingsRow
          id={rowId('link-open-mode')}
          htmlFor="link-open-mode"
          label={t('Open links in')}
          description={t(
            `For links in chats, terminals, Markdown and files. In a terminal, ${clickKey}‑click a link.`
          )}
        >
          <SettingsSelect
            id="link-open-mode"
            aria-describedby={settingsDescriptionId('link-open-mode')}
            options={linkOpenOptions}
            value={linkOpenMode}
            onValueChange={(value) => {
              if (isLinkOpenMode(value)) void updateSetting('linkOpenMode', value)
            }}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  )
}

function EditorGroup(): React.JSX.Element {
  const t = useT()
  const updateSetting = useUpdateAppSetting()
  const editorAutoSave = useEditorAutoSave()
  const editorAutoSaveDelayMs = useEditorAutoSaveDelayMs()
  const delay = EDITOR_AUTO_SAVE_DELAY_OPTIONS.some(
    (option) => option.value === editorAutoSaveDelayMs
  )
    ? editorAutoSaveDelayMs
    : DEFAULT_APP_SETTINGS.editorAutoSaveDelayMs

  const autoSaveOptions = useMemo(
    () => [
      { value: AUTO_SAVE_OFF, label: t('Off') },
      ...EDITOR_AUTO_SAVE_DELAY_OPTIONS.map((option) => ({
        value: String(option.value),
        label: t(`After ${option.label}`)
      }))
    ],
    [t]
  )

  const handleChange = async (value: string): Promise<void> => {
    if (value === AUTO_SAVE_OFF) {
      await updateSetting('editorAutoSave', false)
      return
    }
    await updateSetting('editorAutoSaveDelayMs', Number.parseInt(value, 10))
    if (!editorAutoSave) {
      await updateSetting('editorAutoSave', true)
      // Cover buffers that were already dirty when auto save was turned on.
      scheduleAllDirtyAutoSaves()
    }
  }

  return (
    <SettingsGroup title={t('Editor')} description={t('How edited files are written to disk.')}>
      <SettingsCard>
        <SettingsRow
          id={rowId('editor-auto-save')}
          htmlFor="editor-auto-save"
          label={t('Auto save')}
          description={t(
            'Save files after you stop typing. Files with changes save as soon as you turn it on.'
          )}
        >
          <SettingsSelect
            id="editor-auto-save"
            aria-describedby={settingsDescriptionId('editor-auto-save')}
            options={autoSaveOptions}
            value={editorAutoSave ? String(delay) : AUTO_SAVE_OFF}
            onValueChange={(value) => void handleChange(value)}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  )
}

function NewProjectsGroup(): React.JSX.Element {
  const t = useT()
  const updateSetting = useUpdateAppSetting()
  const defaultProjectColor = useDefaultProjectColor() as ProjectColor
  return (
    <SettingsGroup
      title={t('New projects')}
      description={t('Defaults applied when you add a project.')}
    >
      <SettingsCard>
        <SettingsRow
          id={rowId('default-project-color')}
          label={t('Default color')}
          description={t('New projects start with this color. You can change it per project.')}
        >
          <ColorSwatchGroup
            aria-label="Default project color"
            value={defaultProjectColor}
            onValueChange={(value) => updateSetting('defaultProjectColor', value)}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  )
}
