import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { BotSettingsSurfaceBox, useBotSettingsSurface } from './surface-context'

export interface BotUserProfileSectionProps {
  userMd: string
  includeUserMd: boolean
  busy: boolean
  onUserMdChange: (next: string) => void
  onIncludeUserMdChange: (next: boolean) => void
  onSaveUserMd: () => void
}

/**
 * Dedicated Shared Profile (`USER.md`) subpage promoted to Level 1 under
 * "灵魂与记忆": real injection switch + full-width `USER.md` editor.
 */
export function BotUserProfileSection({
  userMd,
  includeUserMd,
  busy,
  onUserMdChange,
  onIncludeUserMdChange,
  onSaveUserMd
}: BotUserProfileSectionProps): React.JSX.Element {
  const flat = useBotSettingsSurface() === 'flat'

  return (
    <SettingsSection id="user-profile" className={flat ? 'gap-5' : undefined}>
      <SettingsGroup title="注入策略" description="开启后将在新会话启动时自动注入共享画像。">
        <BotSettingsSurfaceBox>
          <SettingsSwitchRow
            id="bot-settings-include-user"
            label="注入共享画像"
            description="让此 Bot 了解你对所有 Bot 通用的个人偏好与协作约束。"
            checked={includeUserMd}
            disabled={busy}
            className={flat ? 'px-0 py-2.5' : undefined}
            onToggle={onIncludeUserMdChange}
          />
        </BotSettingsSurfaceBox>
      </SettingsGroup>

      <SettingsGroup
        title="共享画像（USER.md）"
        description="由所有已启用该开关的 Bot 共享的 Markdown 文件。"
        className={flat ? 'border-t-[0.5px] border-border pt-4' : undefined}
        actions={
          <Button
            type="button"
            size="xs"
            variant="secondary"
            className="shrink-0 whitespace-nowrap"
            disabled={busy}
            onClick={onSaveUserMd}
          >
            {busy ? '保存中…' : '保存'}
          </Button>
        }
      >
        {flat ? (
          <div className="space-y-1.5">
            <Label
              htmlFor="bot-settings-user-md"
              className="font-mono text-2xs text-muted-foreground"
            >
              USER.md
            </Label>
            <Textarea
              id="bot-settings-user-md"
              aria-label="USER.md"
              value={userMd}
              onChange={(event) => onUserMdChange(event.target.value)}
              rows={12}
              placeholder="填写对所有 Bot 通用的个人背景、偏好与协作约束…"
              className={cn('font-mono text-xs leading-relaxed', flat && 'bg-card/45')}
              disabled={busy}
            />
          </div>
        ) : (
          <BotSettingsSurfaceBox>
            <div className="space-y-2 p-3.5">
              <Label
                htmlFor="bot-settings-user-md"
                className="font-mono text-2xs text-muted-foreground"
              >
                USER.md
              </Label>
              <Textarea
                id="bot-settings-user-md"
                aria-label="USER.md"
                value={userMd}
                onChange={(event) => onUserMdChange(event.target.value)}
                rows={12}
                placeholder="填写对所有 Bot 通用的个人背景、偏好与协作约束…"
                className="font-mono text-xs leading-relaxed"
                disabled={busy}
              />
            </div>
          </BotSettingsSurfaceBox>
        )}
      </SettingsGroup>
    </SettingsSection>
  )
}
