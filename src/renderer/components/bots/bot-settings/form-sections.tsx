import type { BotSettingsPage } from '@/lib/bot-settings-pages'
import type { BotSettingsDrillView } from '@/stores/bot-settings-drill-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { BotConnectorsSection } from './connectors-section'
import { BotGeneralSection } from './general-section'
import { BotMemorySection } from './memory-section'
import { BotModelSection } from './model-section'
import { BotSkillsSection } from './skills-section'
import { BotSoulSection } from './soul-section'
import { BotToolsSection } from './tools-section'
import type { useBotSettings } from './use-bot-settings'
import { BotUserProfileSection } from './user-profile-section'

type BotSettingsController = ReturnType<typeof useBotSettings>

function GeneralSection({
  settings,
  showEnabledSwitch = true,
  showDangerZone = true
}: {
  settings: BotSettingsController
  showEnabledSwitch?: boolean
  showDangerZone?: boolean
}): React.JSX.Element | null {
  const { bot, draft, busy } = settings
  if (!bot || !draft) return null
  return (
    <BotGeneralSection
      slug={bot.slug}
      name={draft.name}
      avatar={draft.avatar}
      enabled={draft.enabled}
      folderPath={bot.folderPath}
      projects={settings.projects}
      defaultWorkingDir={draft.defaultWorkingDir}
      busy={busy}
      showEnabledSwitch={showEnabledSwitch}
      showDangerZone={showDangerZone}
      onNameChange={(name) => settings.patchDraft({ name })}
      onAvatarChange={(encoded) => void settings.handleAvatarChange(encoded)}
      onEnabledChange={(enabled) => void settings.handleEnabledChange(enabled)}
      onDefaultWorkingDirChange={(defaultWorkingDir) => settings.patchDraft({ defaultWorkingDir })}
      onCopyPath={() => void settings.handleCopyPath()}
      onOpenFolder={() => void settings.handleOpenFolder()}
      onRequestDelete={() => settings.setDeleteConfirmOpen(true)}
    />
  )
}

function ModelSection({
  settings,
  section = 'all'
}: {
  settings: BotSettingsController
  section?: 'all' | 'agent' | 'permission'
}): React.JSX.Element | null {
  const { bot, draft, busy } = settings
  if (!bot || !draft) return null
  return (
    <BotModelSection
      engineBinding={draft.engineBinding}
      permissionBias={draft.permissionBias}
      folderPath={bot.folderPath}
      busy={busy}
      section={section}
      onEngineChange={(engineBinding) => settings.patchDraft({ engineBinding })}
      onPermissionChange={(permissionBias) => settings.patchDraft({ permissionBias })}
    />
  )
}

function SoulSection({ settings }: { settings: BotSettingsController }): React.JSX.Element | null {
  const { draft } = settings
  if (!draft) return null
  return (
    <BotSoulSection
      soul={settings.soul}
      busy={settings.busy}
      onSoulChange={settings.setSoul}
      onSaveSoul={() => void settings.handleSaveSoulFiles()}
    />
  )
}

function UserProfileSection({
  settings
}: {
  settings: BotSettingsController
}): React.JSX.Element | null {
  const { draft } = settings
  if (!draft) return null
  return (
    <BotUserProfileSection
      userMd={settings.userMd}
      includeUserMd={draft.includeUserMd}
      busy={settings.busy}
      onUserMdChange={settings.setUserMd}
      onIncludeUserMdChange={(includeUserMd) => settings.patchDraft({ includeUserMd })}
      onSaveUserMd={() => void settings.handleSaveSoulFiles()}
    />
  )
}

function MemorySection({
  settings
}: {
  settings: BotSettingsController
}): React.JSX.Element | null {
  const { bot, draft } = settings
  if (!bot || !draft) return null
  return (
    <BotMemorySection
      botSlug={bot.slug}
      busy={settings.busy}
      onChanged={() => void useBotWorkspaceStore.getState().refreshBots()}
    />
  )
}

function ToolsSection({ settings }: { settings: BotSettingsController }): React.JSX.Element | null {
  const { bot, draft } = settings
  if (!bot || !draft) return null
  return (
    <BotToolsSection
      mcpMode={draft.mcpMode}
      mcpServerIds={draft.mcpServerIds}
      availableMcpServers={settings.mcpServers}
      busy={settings.busy}
      onMcpModeChange={(mcpMode) => settings.patchDraft({ mcpMode })}
      onMcpServerIdsChange={(mcpServerIds) => settings.patchDraft({ mcpServerIds })}
    />
  )
}

function SkillsSection({
  settings
}: {
  settings: BotSettingsController
}): React.JSX.Element | null {
  const { bot, draft } = settings
  if (!bot || !draft) return null
  return (
    <BotSkillsSection
      skillMode={draft.skillMode}
      skillNames={draft.skillNames}
      sharedSkills={settings.sharedSkills}
      sharedSkillsLoading={settings.sharedSkillsLoading}
      busy={settings.busy}
      onSkillModeChange={(skillMode) => settings.patchDraft({ skillMode })}
      onSkillNamesChange={(skillNames) => settings.patchDraft({ skillNames })}
    />
  )
}

function ConnectorsSection({
  settings
}: {
  settings: BotSettingsController
}): React.JSX.Element | null {
  const { bot } = settings
  if (!bot) return null
  return <BotConnectorsSection botSlug={bot.slug} />
}

/**
 * The shared Bot Settings form sections. The full-window modal renders them
 * through `SettingsLayout` (which hides inactive pages); the right panel shows
 * focused drill-down subpages via {@link BotSettingsDrillSubpage}.
 */
export function BotSettingsSections({
  settings
}: {
  settings: BotSettingsController
}): React.JSX.Element | null {
  if (!settings.bot || !settings.draft) return null
  return (
    <>
      <GeneralSection settings={settings} />
      <ModelSection settings={settings} />
      <SoulSection settings={settings} />
      <MemorySection settings={settings} />
      <ConnectorsSection settings={settings} />
      <ToolsSection settings={settings} />
      <SkillsSection settings={settings} />
    </>
  )
}

/** The single page shown in the right-panel Bot Settings form (legacy full-page mapping). */
export function BotSettingsPageSection({
  settings,
  page
}: {
  settings: BotSettingsController
  page: BotSettingsPage
}): React.JSX.Element | null {
  if (!settings.bot || !settings.draft) return null
  switch (page) {
    case 'general':
      return <GeneralSection settings={settings} />
    case 'model':
      return <ModelSection settings={settings} />
    case 'soul':
      return <SoulSection settings={settings} />
    case 'memory':
      return <MemorySection settings={settings} />
    case 'connectors':
      return <ConnectorsSection settings={settings} />
    case 'tools':
      return <ToolsSection settings={settings} />
    case 'skills':
      return <SkillsSection settings={settings} />
  }
}

/** Focused Level 2 drill-down subpage rendered inside the right-panel Bot Settings sidebar. */
export function BotSettingsDrillSubpage({
  settings,
  view
}: {
  settings: BotSettingsController
  view: Exclude<BotSettingsDrillView, 'root'>
}): React.JSX.Element | null {
  if (!settings.bot || !settings.draft) return null
  switch (view) {
    case 'general':
      return <GeneralSection settings={settings} showEnabledSwitch={false} showDangerZone={false} />
    case 'agent':
      return <ModelSection settings={settings} section="agent" />
    case 'permission':
      return <ModelSection settings={settings} section="permission" />
    case 'soul':
      return <SoulSection settings={settings} />
    case 'user':
      return <UserProfileSection settings={settings} />
    case 'memory':
      return <MemorySection settings={settings} />
    case 'connectors':
      return <ConnectorsSection settings={settings} />
    case 'tools':
      return <ToolsSection settings={settings} />
    case 'skills':
      return <SkillsSection settings={settings} />
  }
}
