import { BotAvatarPicker } from '@/components/bots/BotAvatarPicker'
import { Copy, FolderOpen, Trash2 } from '@/components/icons'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow } from '@/components/settings/SettingsRow'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export interface BotGeneralSectionProps {
  slug: string
  name: string
  avatar: string | null
  enabled: boolean
  folderPath: string
  busy: boolean
  onNameChange: (next: string) => void
  onAvatarChange: (encoded: string) => void
  onEnabledChange: (next: boolean) => void
  onCopyPath: () => void
  onOpenFolder: () => void
  onRequestDelete: () => void
}

export function BotGeneralSection({
  slug,
  name,
  avatar,
  enabled,
  folderPath,
  busy,
  onNameChange,
  onAvatarChange,
  onEnabledChange,
  onCopyPath,
  onOpenFolder,
  onRequestDelete
}: BotGeneralSectionProps): React.JSX.Element {
  return (
    <SettingsSection id="general">
      <SettingsGroup
        title="Identity"
        description="How this bot appears in the sidebar and across its chats."
      >
        <SettingsCard>
          <SettingsRow
            label="Avatar"
            description="Pick a Thumbs character and soft background color."
          >
            <BotAvatarPicker
              value={avatar}
              fallbackSeed={slug}
              size="lg"
              disabled={busy}
              onChange={onAvatarChange}
            />
          </SettingsRow>
          <SettingsRow
            htmlFor="bot-settings-name"
            label="Name"
            description="Display name shown in the Bots sidebar."
          >
            <Input
              id="bot-settings-name"
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
              placeholder="e.g. Release notes"
              className="h-9 w-64"
              disabled={busy}
            />
          </SettingsRow>
          <SettingsSwitchRow
            id="bot-settings-enabled"
            label="Enabled"
            description="Offered in the Rail. A paused bot keeps its files."
            checked={enabled}
            disabled={busy}
            onToggle={onEnabledChange}
          />
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Bot folder"
        description="Managed automatically by the host. Switching to this bot opens this folder in the file explorer."
      >
        <SettingsCard>
          <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs text-foreground">
              {folderPath}
            </code>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" size="xs" variant="secondary" onClick={onCopyPath}>
                <Copy size={12} /> Copy path
              </Button>
              <Button type="button" size="xs" variant="secondary" onClick={onOpenFolder}>
                <FolderOpen size={12} /> Open folder
              </Button>
            </div>
          </div>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Danger zone"
        description="Permanently remove this bot and all files inside its folder."
      >
        <div className="flex items-center justify-between gap-4 rounded-lg border border-destructive/40 bg-card px-4 py-3">
          <div className="min-w-0">
            <div className="text-xs font-medium text-foreground">Delete bot</div>
            <p className="text-xs text-muted-foreground">
              Its folder, SOUL.md, memory and skills are removed with it.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={onRequestDelete}
          >
            <Trash2 size={14} /> Delete bot…
          </Button>
        </div>
      </SettingsGroup>
    </SettingsSection>
  )
}
