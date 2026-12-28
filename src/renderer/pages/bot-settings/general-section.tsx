import { BotAvatarPicker } from '@/components/bots/BotAvatarPicker'
import { Copy, FolderOpen, Trash2 } from '@/components/icons'
import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow } from '@/components/settings/SettingsRow'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { BotSettingsSurfaceBox, useBotSettingsSurface } from './surface-context'

export interface BotGeneralSectionProps {
  slug: string
  name: string
  avatar: string | null
  enabled: boolean
  folderPath: string
  busy: boolean
  showEnabledSwitch?: boolean
  showDangerZone?: boolean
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
  showEnabledSwitch = true,
  showDangerZone = true,
  onNameChange,
  onAvatarChange,
  onEnabledChange,
  onCopyPath,
  onOpenFolder,
  onRequestDelete
}: BotGeneralSectionProps): React.JSX.Element {
  const flat = useBotSettingsSurface() === 'flat'
  const rowPad = flat ? 'px-0 py-2.5' : undefined

  return (
    <SettingsSection id="general" className={flat ? 'gap-5' : undefined}>
      <SettingsGroup title="身份信息" description="该 Bot 在侧栏与协作会话中的展示方式。">
        <BotSettingsSurfaceBox>
          <SettingsRow label="头像" description="选择角色形象与柔和背景色。" className={rowPad}>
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
            label="显示名称"
            description="用于侧栏、事项与协作线程展示。"
            className={rowPad}
          >
            <Input
              id="bot-settings-name"
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
              placeholder="例如：发布说明助手"
              className="h-8 w-full text-xs @[35rem]/settings:w-64"
              disabled={busy}
            />
          </SettingsRow>
          {showEnabledSwitch ? (
            <SettingsSwitchRow
              id="bot-settings-enabled"
              label="启用此 Bot"
              description="关闭后将从侧栏隐藏，本地文件仍完整保留。"
              checked={enabled}
              disabled={busy}
              className={rowPad}
              onToggle={onEnabledChange}
            />
          ) : null}
        </BotSettingsSurfaceBox>
      </SettingsGroup>

      <SettingsGroup
        title="托管目录"
        description="由宿主自动维护，存放该 Bot 的指令、记忆与私有工具配置。"
        className={flat ? 'border-t-[0.5px] border-border pt-4' : undefined}
      >
        <BotSettingsSurfaceBox>
          <div className={cn('flex flex-col gap-2.5', flat ? 'py-1' : 'px-3.5 py-3')}>
            <code
              title={folderPath}
              className="w-full truncate rounded-md bg-muted/70 px-2.5 py-1.5 font-mono text-2xs text-foreground"
            >
              {folderPath}
            </code>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="secondary"
                className="shrink-0 whitespace-nowrap"
                onClick={onCopyPath}
              >
                <Copy size={12} aria-hidden="true" />
                复制路径
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                className="shrink-0 whitespace-nowrap"
                onClick={onOpenFolder}
              >
                <FolderOpen size={12} aria-hidden="true" />
                打开目录
              </Button>
            </div>
          </div>
        </BotSettingsSurfaceBox>
      </SettingsGroup>

      {showDangerZone ? (
        <SettingsGroup
          title="危险操作"
          description="删除后将永久移除该 Bot 目录及全部配置。"
          className={flat ? 'border-t-[0.5px] border-border pt-4' : undefined}
        >
          <div
            className={cn(
              'flex flex-wrap items-center justify-between gap-3 rounded-lg border-[0.5px] border-destructive/35 px-3 py-2.5',
              flat ? 'bg-destructive/[0.04]' : 'bg-card px-3.5 py-3'
            )}
          >
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-foreground">删除 Bot</div>
              <p className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">
                会同时移除 SOUL.md、记忆笔记与技能目录，不可撤销。
              </p>
            </div>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              className="shrink-0 whitespace-nowrap"
              disabled={busy}
              onClick={onRequestDelete}
            >
              <Trash2 size={12} aria-hidden="true" />
              删除 Bot…
            </Button>
          </div>
        </SettingsGroup>
      ) : null}
    </SettingsSection>
  )
}
