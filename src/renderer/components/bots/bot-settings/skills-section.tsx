import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsSegmented } from '@/components/settings/SettingsSegmented'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import type { SkillMode } from '@/lib/bots-api'
import type { AgentSkillSummary } from '@/lib/skills-api'
import { cn } from '@/lib/utils'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotSettingsSurfaceBox, useBotSettingsSurface } from './surface-context'

export interface BotSkillsSectionProps {
  skillMode: SkillMode
  skillNames: string[]
  sharedSkills: readonly AgentSkillSummary[]
  sharedSkillsLoading: boolean
  busy: boolean
  onSkillModeChange: (next: SkillMode) => void
  onSkillNamesChange: (next: string[]) => void
}

/**
 * Bot Settings → 技能: the skill pool is managed in 软件设置 → 智能体 → 技能.
 * A Bot chooses to inherit that pool or pick its own subset; there is no skill
 * editor or folder shortcut in this page.
 */
export function BotSkillsSection({
  skillMode,
  skillNames,
  sharedSkills,
  sharedSkillsLoading,
  busy,
  onSkillModeChange,
  onSkillNamesChange
}: BotSkillsSectionProps): React.JSX.Element {
  const flat = useBotSettingsSurface() === 'flat'

  return (
    <SettingsSection id="skills" className={flat ? 'gap-5' : undefined}>
      <SettingsGroup
        title="技能"
        description="选择继承全部技能，或仅勾选此 Bot 运行时要启用的技能。"
      >
        <BotSettingsSurfaceBox>
          <div
            className={cn(
              'flex items-center justify-between gap-2',
              flat ? 'py-2' : 'px-3.5 py-2.5'
            )}
          >
            <span className="text-xs font-medium text-foreground">技能策略</span>
            <SettingsSegmented<SkillMode>
              id="bot-settings-skill-mode"
              label="技能策略"
              value={skillMode}
              disabled={busy}
              onValueChange={onSkillModeChange}
              options={[
                { value: 'inherit', label: '继承全局' },
                { value: 'isolated', label: '仅自选' }
              ]}
            />
          </div>
          {skillMode === 'isolated' ? (
            <div
              className={cn('space-y-2', flat ? 'py-2.5' : 'p-3.5')}
              data-testid="bot-skills-selection-list"
            >
              <div className="text-xs font-medium text-muted-foreground">可用技能</div>
              {sharedSkillsLoading ? (
                <p className="text-xs text-muted-foreground">正在加载技能…</p>
              ) : sharedSkills.length === 0 ? (
                <p className="text-xs text-muted-foreground">本机尚未配置技能。</p>
              ) : (
                <div className="space-y-1.5">
                  {sharedSkills.map((skill) => {
                    const checked = skillNames.includes(skill.name)
                    return (
                      <div
                        key={`${skill.scope}:${skill.name}`}
                        className="flex items-center justify-between gap-2 text-xs text-foreground"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono">{skill.name}</span>
                        <Switch
                          size="sm"
                          aria-label={`启用技能 ${skill.name}`}
                          checked={checked}
                          disabled={busy}
                          onCheckedChange={(next) =>
                            onSkillNamesChange(
                              next
                                ? [...skillNames, skill.name]
                                : skillNames.filter((kept) => kept !== skill.name)
                            )
                          }
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ) : null}
          <div className={cn('border-t-[0.5px] border-border/70', flat ? 'py-2' : 'px-3.5 py-2.5')}>
            <button
              type="button"
              data-testid="bot-skills-manage-link"
              onClick={() => useSettingsModalStore.getState().openApp('skills')}
              className={cn(
                'text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              前往软件设置 → 智能体 → 技能查看技能详情
            </button>
          </div>
        </BotSettingsSurfaceBox>
      </SettingsGroup>
    </SettingsSection>
  )
}
