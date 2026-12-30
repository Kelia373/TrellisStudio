import { BotRoutingPicker } from '@/components/bots/BotRoutingPicker'
import { Check, FileEdit, MessageSquare, ShieldCheck, Zap } from '@/components/icons'
import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow } from '@/components/settings/SettingsRow'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import type { EngineBinding, PermissionBias } from '@/lib/bots-api'
import { cn } from '@/lib/utils'
import { BotSettingsSurfaceBox, useBotSettingsSurface } from './surface-context'

export interface BotModelSectionProps {
  engineBinding: EngineBinding
  permissionBias: PermissionBias
  folderPath: string
  busy: boolean
  section?: 'all' | 'agent' | 'permission'
  onEngineChange: (next: EngineBinding) => void
  onPermissionChange: (next: PermissionBias) => void
}

const PERMISSION_OPTIONS: readonly {
  value: PermissionBias
  label: string
  hint: string
  icon: 'chat' | 'ask' | 'edits' | 'full'
}[] = [
  {
    value: 'same-as-chat',
    label: '与聊天相同',
    hint: '沿用当前会话自身的权限档位，不做额外覆盖。',
    icon: 'chat'
  },
  {
    value: 'ask',
    label: '请求批准',
    hint: '写入文件或执行命令前向你弹窗确认，适合高风险审查。',
    icon: 'ask'
  },
  {
    value: 'accept-edits',
    label: '接受编辑',
    hint: '自动放行文件编辑，执行命令与高风险操作仍需确认。',
    icon: 'edits'
  },
  {
    value: 'full-access',
    label: '完全访问',
    hint: '自动放行文件编辑与命令执行，适合全权委托任务。',
    icon: 'full'
  }
]

function PermissionOptionIcon({
  icon
}: {
  icon: 'chat' | 'ask' | 'edits' | 'full'
}): React.JSX.Element {
  if (icon === 'ask') return <ShieldCheck size={15} aria-hidden="true" />
  if (icon === 'edits') return <FileEdit size={15} aria-hidden="true" />
  if (icon === 'full') return <Zap size={15} aria-hidden="true" />
  return <MessageSquare size={15} aria-hidden="true" />
}

export function BotModelSection({
  engineBinding,
  permissionBias,
  folderPath,
  busy,
  section = 'all',
  onEngineChange,
  onPermissionChange
}: BotModelSectionProps): React.JSX.Element {
  const flat = useBotSettingsSurface() === 'flat'
  const showAgent = section === 'all' || section === 'agent'
  const showPermission = section === 'all' || section === 'permission'

  return (
    <SettingsSection id="model" className={flat ? 'gap-5' : undefined}>
      {showAgent ? (
        <SettingsGroup
          title="智能体 & 模型"
          description="决定新建会话与后续派单的默认路由。修改只影响新会话，不会破坏已有历史会话。"
        >
          <BotSettingsSurfaceBox>
            <SettingsRow
              label="路由策略"
              description="默认「自动路由」；创建自定义路由池后可按优先级与切前确认自动切流。"
              className={flat ? 'px-0 py-2' : undefined}
            >
              <BotRoutingPicker
                value={engineBinding}
                cwd={folderPath}
                disabled={busy}
                onChange={onEngineChange}
              />
            </SettingsRow>
          </BotSettingsSurfaceBox>
        </SettingsGroup>
      ) : null}

      {showPermission ? (
        <SettingsGroup
          title="权限模式"
          description="控制此 Bot 启动新对话时的默认执行权限。"
          className={flat && showAgent ? 'border-t-[0.5px] border-border pt-4' : undefined}
        >
          <fieldset
            aria-label="默认权限模式"
            data-testid="bot-settings-permission-list"
            className="m-0 flex flex-col gap-2 border-0 p-0"
          >
            {PERMISSION_OPTIONS.map((option) => {
              const selected = option.value === permissionBias
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  data-testid={`bot-permission-option-${option.value}`}
                  disabled={busy}
                  onClick={() => onPermissionChange(option.value)}
                  className={cn(
                    'flex w-full items-start gap-3 rounded-lg border-[0.5px] px-3 py-3 text-left transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60',
                    FOCUS_RING_CLASS,
                    selected
                      ? 'border-foreground/20 bg-foreground/[0.04] shadow-control ring-1 ring-inset ring-foreground/[0.12]'
                      : 'border-border bg-card hover:bg-foreground/[0.03]'
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md',
                      selected
                        ? 'bg-foreground/10 text-foreground'
                        : 'bg-muted/80 text-muted-foreground'
                    )}
                  >
                    <PermissionOptionIcon icon={option.icon} />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">{option.label}</span>
                    <span className="text-2xs leading-relaxed text-muted-foreground">
                      {option.hint}
                    </span>
                  </div>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-150',
                      selected
                        ? 'border-foreground bg-foreground text-background'
                        : 'border-border bg-transparent text-transparent'
                    )}
                  >
                    <Check size={10} />
                  </span>
                </button>
              )
            })}
          </fieldset>
        </SettingsGroup>
      ) : null}
    </SettingsSection>
  )
}
