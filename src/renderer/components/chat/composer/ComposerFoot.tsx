import { useRef } from 'react'
import { ChevronDown, Folder, FolderGit2, RefreshCw, Settings2 } from '@/components/icons'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { MENU_SHORTCUT_CLASS } from '@/components/ui/menu-styles'
import { SwitchMark } from '@/components/ui/switch'
import { useChatIsolationContext } from '@/hooks/use-chat-isolation-context'
import { showBotSettingsPanelForSlug } from '@/lib/bot-settings-panel'
import { emptyBotConnectorsConfig } from '@/lib/bots-api'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { workingCopyOf } from '@/lib/working-copy'
import type { AcpSession } from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { COMPOSER_RAISED_CLASS } from '../chat-layout'
import { ConnectorLogo, connectorBrand, SAMPLE_CONNECTOR_BRANDS } from './connector-logos'
import {
  type ComposerConnectorsProps,
  type ConnectorRow,
  type ConnectorsHost,
  connectorsMenuModel
} from './connectors-menu-model'

const NOTE = 'px-2 py-1.5 text-xs text-muted-foreground'

/**
 * Desktop Composer V2: the raised card inside the tray. The phone keeps the
 * single card, so its content renders without the extra layer.
 */
export function ComposerRaised({
  raised,
  children
}: {
  raised: boolean
  children: React.ReactNode
}): React.JSX.Element {
  if (!raised) return <>{children}</>
  return (
    <div data-composer-raised="true" className={cn('relative', COMPOSER_RAISED_CLASS)}>
      {children}
    </div>
  )
}

/** Logos shown on the Connectors button before the rest are summed up. */
const MAX_FOOT_LOGOS = 3

/**
 * The Composer V2 foot row under the raised card (Paper "Composer V2 ·
 * States", desktop): 40px tall, 8px side padding. The worktree sits on the
 * left (it gives way first), the Connectors button on the right.
 */
export function ComposerFootRow({
  start,
  end
}: {
  start?: React.ReactNode
  end?: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      data-composer-foot-row="true"
      className="flex h-10 shrink-0 items-center justify-between gap-4 px-2"
    >
      <div className="flex min-w-0 flex-1 items-center">{start}</div>
      {end}
    </div>
  )
}

function lastPathSegment(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/**
 * The working copy of a running chat, read-only (Paper "2.5 Working chat"):
 * folder icon, then "worktree · branch", or "Current checkout · branch" when
 * the chat runs in the project folder. The label fills the foot row's free
 * width, so only a name longer than the row reaches the 24px end fade.
 */
export function ComposerWorktreeLabel({
  session
}: {
  session: Pick<AcpSession, 'projectId' | 'cwd' | 'worktreePath' | 'worktreeBranch'>
}): React.JSX.Element | null {
  const { projectId, cwd, worktreePath, worktreeBranch } = session
  const { isWorktree, isolationModeTitle, isolationBranch, isDetachedHead } =
    useChatIsolationContext({ projectId, worktreePath, worktreeBranch })
  const project = useProjectStore((s) => s.projects.find((p) => p.id === projectId))
  if (!project) return null

  // A worktree chat prefers the listed worktree's branch (the reconciler keeps
  // it fresh after a checkout) over the branch recorded at launch.
  const wc = isWorktree ? workingCopyOf(cwd, project) : null
  const listedBranch =
    wc?.state === 'resolved' && wc.kind === 'worktree'
      ? project.worktrees?.find((w) => w.id === wc.worktreeId)?.branch
      : undefined
  const branch =
    (isWorktree ? listedBranch : undefined) ||
    isolationBranch ||
    (isDetachedHead ? 'Detached HEAD' : null)
  const name = isWorktree ? lastPathSegment(worktreePath ?? cwd) : 'Current checkout'
  const Icon = isWorktree ? FolderGit2 : Folder
  const text = branch ? `${name} · ${branch}` : name

  return (
    <span
      data-composer-worktree="true"
      title={isolationModeTitle}
      className="flex h-7 min-w-0 flex-1 items-center gap-2 px-1.5 text-xs text-muted-foreground"
    >
      <Icon size={14} aria-hidden="true" className="shrink-0" />
      <span className="sr-only">Workspace: </span>
      <span className="fade-end min-w-0 flex-1">{text}</span>
    </span>
  )
}

/** First letter of a connector name, the tile for a server with no known logo. */
function connectorInitial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?'
}

function connectorStatusLabel(row: ConnectorRow, botSurface: boolean): string {
  if (row.comingSoon) return '即将支持'
  if (row.connected) {
    if (botSurface) {
      if (row.id === 'composio') {
        if (!row.enabled) return '已连接 · 未启用'
        return row.account ? `已启用 · ${row.account}` : (row.detail ?? '已启用 · 尚未勾选应用')
      }
      return row.enabled
        ? row.account
          ? `已启用 · ${row.account}`
          : '已启用 · 已连接'
        : '已连接 · 未启用'
    }
    if (row.id === 'composio' && row.account) return `已连接 · ${row.account}`
    return row.account ? `已连接 · ${row.account}` : '已连接'
  }
  if (row.state === 'not_installed') return '未安装'
  return '未连接'
}

function ConnectorTile({ name, size }: { name: string; size: 14 | 16 }): React.JSX.Element {
  const brand = connectorBrand(name)
  if (brand) return <ConnectorLogo brand={brand} size={size} />
  return (
    <span
      aria-hidden="true"
      className={cn(
        // 12px is the type floor (docs/design/typography.md), even in a tile.
        'flex shrink-0 select-none items-center justify-center rounded bg-muted text-xs font-semibold leading-none text-muted-foreground',
        size === 14 ? 'size-3.5' : 'size-4'
      )}
    >
      {connectorInitial(name)}
    </span>
  )
}

/**
 * The foot row's Connectors button and its panel: the real external-platform
 * connectors (GitHub, Google / Gmail, …) for the current Bot or host, never
 * MCP servers. In a Bot chat only connectors that are both enabled in that
 * Bot's binding and connected on this host are highlighted; the panel shows
 * each connector's live state and links to the Bot's Settings → 连接器 page.
 */
export function ComposerConnectorsButton({
  connectors,
  connectorsHost,
  onClosed
}: {
  connectors: ComposerConnectorsProps
  connectorsHost: ConnectorsHost
  /** Focus goes back here when the menu closes on its own (Escape). */
  onClosed?: () => void
}): React.JSX.Element {
  const t = useT()
  const botSurface = Boolean(connectors.botSlug)
  const binding = botSurface ? (connectors.binding ?? emptyBotConnectorsConfig()) : null
  const model = connectorsMenuModel(
    connectors.statuses,
    binding,
    connectorsHost,
    connectors.composio
  )
  const onRows = model.rows.filter((row) => row.on)
  const logos = onRows.slice(0, MAX_FOOT_LOGOS)
  // A click outside or a settings page takes focus itself: leave it alone.
  const keepFocusRef = useRef(false)
  const openBotConnectorSettings = (): void => {
    if (!connectors.botSlug) return
    keepFocusRef.current = true
    showBotSettingsPanelForSlug(connectors.botSlug, 'connectors')
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t(`Connectors, ${model.onCount} on`)}
          // Same box and hover as the worktree pick on its left
          // (ROW_TRIGGER_CLASS): 24px, radius 6, `muted` fill on hover and
          // while open; the hit area grows 8px up and down (40px).
          className="group/connectors relative flex h-6 shrink-0 items-center gap-2.5 rounded-md px-2 text-xs text-muted-foreground transition-colors duration-150 ease-out after:absolute after:inset-x-0 after:-inset-y-2 after:content-[''] hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 data-[state=open]:bg-muted data-[state=open]:text-foreground"
        >
          Connectors
          {logos.length > 0 ? (
            <span className="flex items-center gap-1.5">
              {logos.map((row) => (
                <ConnectorTile key={row.id} name={row.name} size={14} />
              ))}
              {onRows.length > logos.length ? (
                <span className="tabular-nums">+{onRows.length - logos.length}</span>
              ) : null}
            </span>
          ) : (
            // No connector is on: sample app logos, decoration only, so the
            // button reads as "connect apps" (Paper "Connect apps" reference).
            <span data-connector-samples="true" className="flex items-center gap-1.5">
              {SAMPLE_CONNECTOR_BRANDS.map((brand) => (
                <ConnectorLogo key={brand} brand={brand} size={14} />
              ))}
            </span>
          )}
          <ChevronDown
            size={12}
            aria-hidden="true"
            className="-ml-1 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-data-[state=open]/connectors:rotate-180 motion-reduce:transition-none"
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        className="max-h-[min(26rem,var(--radix-dropdown-menu-content-available-height))] w-72 overflow-y-auto"
        onInteractOutside={() => {
          keepFocusRef.current = true
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const keep = keepFocusRef.current
          keepFocusRef.current = false
          if (!keep) onClosed?.()
        }}
      >
        <DropdownMenuLabel className="flex items-center justify-between font-normal">
          Connectors
          <span className="tabular-nums">{t(`${model.onCount} on`)}</span>
        </DropdownMenuLabel>
        {model.rows.length === 0 ? <p className={NOTE}>No connectors yet</p> : null}
        {model.rows.map((row) => {
          const statusLabel = connectorStatusLabel(row, botSurface)
          const canToggle = botSurface && row.available && Boolean(connectors.onToggle)
          return (
            <DropdownMenuItem
              key={row.id}
              data-testid={`composer-connector-${row.id}`}
              disabled={!row.available}
              role={canToggle ? 'menuitemcheckbox' : undefined}
              aria-checked={canToggle ? row.enabled : undefined}
              onSelect={(event) => {
                event.preventDefault()
                if (canToggle) connectors.onToggle?.(row.id, !row.enabled)
                else if (row.available && row.loginCommand) openBotConnectorSettings()
              }}
            >
              <ConnectorTile name={row.name} size={16} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cn('truncate', !row.on && 'text-muted-foreground')}>
                  {row.name}
                </span>
                <span className="truncate text-2xs text-muted-foreground">{statusLabel}</span>
              </span>
              {canToggle ? (
                <span className="ml-auto shrink-0 pl-4">
                  <SwitchMark on={row.enabled} />
                </span>
              ) : row.comingSoon ? (
                <span className="ml-auto shrink-0 pl-4 text-2xs text-muted-foreground">
                  即将支持
                </span>
              ) : null}
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuSeparator />
        {connectors.botSlug ? (
          <DropdownMenuItem
            data-testid="composer-connectors-manage"
            onSelect={(event) => {
              event.preventDefault()
              openBotConnectorSettings()
            }}
          >
            <Settings2 size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            管理连接器
            <span className={MENU_SHORTCUT_CLASS}>Bot 设置</span>
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            data-testid="composer-connectors-manage"
            onSelect={(event) => {
              event.preventDefault()
              keepFocusRef.current = true
            }}
          >
            <Settings2 size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />在
            Bot 设置 → 连接器中按 Bot 启用
          </DropdownMenuItem>
        )}
        {connectors.onRefresh ? (
          <DropdownMenuItem
            data-testid="composer-connectors-refresh"
            disabled={connectors.refreshing}
            onSelect={(event) => {
              event.preventDefault()
              connectors.onRefresh?.()
            }}
          >
            <RefreshCw
              size={14}
              aria-hidden="true"
              className={cn(
                'shrink-0 text-muted-foreground',
                connectors.refreshing && 'animate-spin'
              )}
            />
            {connectors.refreshing ? '正在刷新探测…' : '刷新连接状态'}
          </DropdownMenuItem>
        ) : null}
        {model.footnote === 'next-chat' ? (
          <p className={NOTE}>Changes apply to the next chat you start.</p>
        ) : null}
        {model.footnote === 'reload-chat' ? (
          <>
            <p className={NOTE}>This chat still uses the previous connectors.</p>
            <DropdownMenuItem
              disabled={connectors.reloadDisabled || connectors.reloading}
              title={
                connectors.reloadDisabled
                  ? (connectors.reloadDisabledReason ?? undefined)
                  : undefined
              }
              onSelect={() => {
                // A reload may ask to confirm first; that dialog takes focus.
                keepFocusRef.current = true
                connectors.onReloadChat?.()
              }}
            >
              <RefreshCw size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              {connectors.reloading ? 'Reloading…' : 'Reload this chat'}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
