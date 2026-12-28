import { Settings2 } from '@/components/icons'
import { SheetGroup, SheetIconWell, SheetRow, SheetSwitchRow } from '@/components/ui/mobile-sheet'
import { showBotSettingsPanelForSlug } from '@/lib/bot-settings-panel'
import { emptyBotConnectorsConfig } from '@/lib/bots-api'
import { cn } from '@/lib/utils'
import {
  type ComposerConnectorsProps,
  type ConnectorRow,
  type ConnectorsFootnote,
  type ConnectorsHost,
  connectorsMenuModel
} from './connectors-menu-model'

/** A 6px status dot in the row's 18px icon slot. */
function StatusDot({ tone }: { tone: 'on' | 'off' | 'warning' }): React.JSX.Element {
  return (
    <SheetIconWell>
      <span
        className={cn(
          'size-1.5 rounded-full',
          tone === 'on' && 'bg-success',
          tone === 'off' && 'bg-muted-foreground',
          tone === 'warning' && 'bg-warning'
        )}
      />
    </SheetIconWell>
  )
}

function rowSubtitle(row: ConnectorRow, botSurface: boolean): string | undefined {
  if (row.comingSoon) return '即将支持'
  if (row.connected) {
    const account = row.account ?? undefined
    if (botSurface) {
      if (row.id === 'composio') {
        if (!row.enabled) return '已连接 · 未启用'
        return account ? `已启用 · ${account}` : (row.detail ?? '已启用 · 尚未勾选应用')
      }
      if (!row.enabled) return account ? `已连接 · ${account} · 未启用` : '已连接 · 未启用'
      return account ? `已连接 · ${account}` : '已连接'
    }
    return account ? `已连接 · ${account}` : '已连接'
  }
  if (row.state === 'not_installed') return '未安装 · 前往 Bot 设置配置'
  return '未连接 · 前往 Bot 设置配置'
}

function summaryLine(onCount: number, available: number, footnote: ConnectorsFootnote): string {
  const parts = [`${onCount} of ${available} on.`]
  if (footnote === 'next-chat') parts.push('Changes apply to the next chat.')
  return parts.join(' ')
}

/**
 * The phone Add sheet's Connectors view: the real connector statuses for the
 * current Bot (or host), with a switch per Bot binding and a link to the Bot's
 * Settings → 连接器 page. Never an MCP server list.
 */
export function ConnectorsSheetView({
  connectors,
  host
}: {
  connectors: ComposerConnectorsProps
  host: ConnectorsHost
}): React.JSX.Element {
  const botSurface = Boolean(connectors.botSlug)
  const binding = botSurface ? (connectors.binding ?? emptyBotConnectorsConfig()) : null
  const { rows, onCount, footnote } = connectorsMenuModel(
    connectors.statuses,
    binding,
    host,
    connectors.composio
  )
  const available = rows.filter((row) => row.available)
  const openSettings = (): void => {
    if (connectors.botSlug) showBotSettingsPanelForSlug(connectors.botSlug, 'connectors')
  }

  return (
    <>
      {rows.length > 0 ? (
        <p className="px-1 text-sm leading-[18px] text-muted-foreground">
          {summaryLine(onCount, available.length, footnote)}
        </p>
      ) : (
        <p className="px-1 text-sm leading-[18px] text-muted-foreground">
          尚未探测到连接器。请前往 Bot 设置 → 连接器 配置 GitHub 或 Google (Gmail)。
        </p>
      )}
      <SheetGroup label="连接器">
        {rows.map((row) => {
          const subtitle = rowSubtitle(row, botSurface)
          const canToggle =
            botSurface && row.available && Boolean(connectors.onToggle) && !row.comingSoon
          if (canToggle) {
            return (
              <SheetSwitchRow
                key={row.id}
                icon={<StatusDot tone={row.connected ? 'on' : 'warning'} />}
                title={row.name}
                subtitle={subtitle}
                checked={row.enabled}
                onCheckedChange={(checked) => {
                  if (checked !== row.enabled) connectors.onToggle?.(row.id, checked)
                }}
                testId={`connector-switch-${row.id}`}
              />
            )
          }
          return (
            <SheetRow
              key={row.id}
              disabled={!row.available}
              icon={<StatusDot tone={row.comingSoon ? 'off' : row.connected ? 'on' : 'warning'} />}
              title={row.name}
              subtitle={subtitle}
              onSelect={row.comingSoon ? undefined : openSettings}
            />
          )
        })}
      </SheetGroup>
      {footnote === 'reload-chat' && connectors.onReloadChat ? (
        <SheetGroup>
          <SheetRow
            title={connectors.reloading ? 'Reloading…' : 'Reload this chat'}
            subtitle={
              connectors.reloadDisabled && connectors.reloadDisabledReason
                ? connectors.reloadDisabledReason
                : 'This chat still uses the previous connectors.'
            }
            disabled={connectors.reloadDisabled || connectors.reloading}
            onSelect={connectors.onReloadChat}
          />
        </SheetGroup>
      ) : null}
      <SheetGroup>
        <SheetRow
          testId="connectors-sheet-manage"
          icon={
            <SheetIconWell>
              <Settings2 size={18} />
            </SheetIconWell>
          }
          title={connectors.botSlug ? '管理连接器' : '在 Bot 设置 → 连接器中按 Bot 启用'}
          accessory={connectors.botSlug ? 'chevron' : undefined}
          onSelect={connectors.botSlug ? openSettings : undefined}
        />
      </SheetGroup>
    </>
  )
}
