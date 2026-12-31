import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { BotSettingsSurfaceBox, useBotSettingsSurface } from './surface-context'

export interface BotSoulSectionProps {
  soul: string
  busy: boolean
  onSoulChange: (next: string) => void
  onSaveSoul: () => void
}

/**
 * Pure `SOUL.md` editor subpage. `USER.md` lives in its own top-level
 * `共享画像` entry, and developer injection preview has been retired.
 */
export function BotSoulSection({
  soul,
  busy,
  onSoulChange,
  onSaveSoul
}: BotSoulSectionProps): React.JSX.Element {
  const flat = useBotSettingsSurface() === 'flat'

  return (
    <SettingsSection id="soul" className={flat ? 'gap-4' : undefined}>
      <SettingsGroup
        title="核心灵魂（SOUL.md）"
        description="唯一定义该 Bot 身份、风格与工作纪律的常驻指令文件。"
        actions={
          <Button
            type="button"
            size="xs"
            variant="secondary"
            className="shrink-0 whitespace-nowrap"
            disabled={busy}
            onClick={onSaveSoul}
          >
            {busy ? '保存中…' : '保存'}
          </Button>
        }
      >
        {flat ? (
          <div className="space-y-1.5">
            <Label htmlFor="bot-settings-soul" className="font-mono text-2xs text-muted-foreground">
              SOUL.md
            </Label>
            <Textarea
              id="bot-settings-soul"
              aria-label="SOUL.md"
              value={soul}
              onChange={(event) => onSoulChange(event.target.value)}
              rows={16}
              placeholder="在此编写 Bot 的角色定位、工作原则与输出规范…"
              className="bg-card/45 font-mono text-xs leading-relaxed"
              disabled={busy}
            />
          </div>
        ) : (
          <BotSettingsSurfaceBox>
            <div className="space-y-2 p-3.5">
              <Label
                htmlFor="bot-settings-soul"
                className="font-mono text-2xs text-muted-foreground"
              >
                SOUL.md
              </Label>
              <Textarea
                id="bot-settings-soul"
                aria-label="SOUL.md"
                value={soul}
                onChange={(event) => onSoulChange(event.target.value)}
                rows={16}
                placeholder="在此编写 Bot 的角色定位、工作原则与输出规范…"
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
