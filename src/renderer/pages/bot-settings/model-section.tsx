import { BotModelPicker } from '@/components/bots/BotModelPicker'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow } from '@/components/settings/SettingsRow'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { type EngineBinding, PERMISSION_BIAS_LABEL, type PermissionBias } from '@/lib/bots-api'

export interface BotModelSectionProps {
  engineBinding: EngineBinding
  permissionBias: PermissionBias
  folderPath: string
  busy: boolean
  onEngineChange: (next: EngineBinding) => void
  onPermissionChange: (next: PermissionBias) => void
}

export function BotModelSection({
  engineBinding,
  permissionBias,
  folderPath,
  busy,
  onEngineChange,
  onPermissionChange
}: BotModelSectionProps): React.JSX.Element {
  return (
    <SettingsSection id="model">
      <SettingsGroup
        title="Model"
        description="Choose the agent and model new chats with this bot start on."
      >
        <SettingsCard>
          <SettingsRow
            label="Model"
            description="Uses the same model selector as the chat composer."
          >
            <BotModelPicker
              value={engineBinding}
              cwd={folderPath}
              disabled={busy}
              onChange={onEngineChange}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Permission"
        description="The same limit every chat can ask for: reading only, writing in the workspace, or writing in a worktree."
      >
        <SettingsCard>
          <SettingsRow
            htmlFor="bot-settings-permission"
            label="Permission"
            description="Default write boundary when this bot runs tools."
          >
            <Select
              value={permissionBias}
              onValueChange={(next) => onPermissionChange(next as PermissionBias)}
              disabled={busy}
            >
              <SelectTrigger id="bot-settings-permission" className="h-9 w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(PERMISSION_BIAS_LABEL) as PermissionBias[]).map((bias) => (
                  <SelectItem key={bias} value={bias}>
                    {PERMISSION_BIAS_LABEL[bias]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
    </SettingsSection>
  )
}
