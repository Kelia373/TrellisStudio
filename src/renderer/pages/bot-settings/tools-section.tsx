import { SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsSegmented } from '@/components/settings/SettingsSegmented'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import type { McpMode } from '@/lib/bots-api'
import { cn } from '@/lib/utils'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotSettingsSurfaceBox, useBotSettingsSurface } from './surface-context'

export interface BotToolsSectionProps {
  mcpMode: McpMode
  mcpServerIds: string[]
  availableMcpServers: readonly { id?: string; name: string }[]
  busy: boolean
  onMcpModeChange: (next: McpMode) => void
  onMcpServerIdsChange: (next: string[]) => void
}

/**
 * Bot Settings → 工具: MCP servers are managed in 软件设置 → MCP.
 * A Bot chooses to inherit that list or pick its own subset; there is no
 * private MCP editor here.
 */
export function BotToolsSection({
  mcpMode,
  mcpServerIds,
  availableMcpServers,
  busy,
  onMcpModeChange,
  onMcpServerIdsChange
}: BotToolsSectionProps): React.JSX.Element {
  const flat = useBotSettingsSurface() === 'flat'

  return (
    <SettingsSection id="tools" className={flat ? 'gap-5' : undefined}>
      <SettingsGroup
        title="MCP 服务器"
        description="选择继承全部 MCP，或仅勾选此 Bot 运行时要注入的 MCP 服务器。"
      >
        <BotSettingsSurfaceBox>
          <div
            className={cn(
              'flex items-center justify-between gap-2',
              flat ? 'py-2' : 'px-3.5 py-2.5'
            )}
          >
            <span className="text-xs font-medium text-foreground">访问策略</span>
            <SettingsSegmented<McpMode>
              id="bot-settings-mcp-mode"
              label="MCP 策略"
              value={mcpMode}
              disabled={busy}
              onValueChange={onMcpModeChange}
              options={[
                { value: 'inherit', label: '继承全局' },
                { value: 'isolated', label: '仅自选' }
              ]}
            />
          </div>
          {mcpMode === 'isolated' ? (
            <div className="divide-y-[0.5px] divide-border/70">
              {availableMcpServers.length === 0 ? (
                <p className={cn('text-xs text-muted-foreground', flat ? 'py-2' : 'px-3.5 py-2.5')}>
                  本机尚未配置 MCP 服务器。
                </p>
              ) : (
                availableMcpServers.map((server) => {
                  const id = server.id ?? server.name
                  const checked = mcpServerIds.includes(id)
                  return (
                    <div
                      key={id}
                      className={cn(
                        'flex items-center justify-between gap-2 text-xs text-foreground',
                        flat ? 'py-2' : 'px-3.5 py-2'
                      )}
                    >
                      <span className="truncate">{server.name}</span>
                      <Switch
                        size="sm"
                        aria-label={server.name}
                        checked={checked}
                        disabled={busy}
                        onCheckedChange={(next) =>
                          onMcpServerIdsChange(
                            next
                              ? [...mcpServerIds, id]
                              : mcpServerIds.filter((kept) => kept !== id)
                          )
                        }
                      />
                    </div>
                  )
                })
              )}
            </div>
          ) : null}
          <div className={cn('border-t-[0.5px] border-border/70', flat ? 'py-2' : 'px-3.5 py-2.5')}>
            <button
              type="button"
              data-testid="bot-tools-manage-link"
              onClick={() => useSettingsModalStore.getState().openApp('mcp-servers')}
              className={cn(
                'text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              前往软件设置 → MCP 管理服务器详情
            </button>
          </div>
        </BotSettingsSurfaceBox>
      </SettingsGroup>
    </SettingsSection>
  )
}
