/**
 * Shared right-panel shell for Bot workspaces: unified 44px top bar (bot avatar,
 * display name, active view label, panel-specific actions, close button, desktop
 * drag/window inset). Panel switching lives solely in `ShellToolStrip` so there
 * is never a redundant second navigation bar.
 */

import { BotAvatar } from '@/components/bots/BotAvatar'
import { X } from '@/components/icons'
import { useWindowControlsInPanel } from '@/components/shell/SidePanelHeader'
import { logShellEvent } from '@/components/shell/shell-log'
import { WindowControlsInset } from '@/components/shell/TopRowChrome'
import { useTopRowPlatform } from '@/components/shell/top-row-context'
import { useShortcutLabel, withShortcut } from '@/components/shell/use-shortcut-label'
import { useSidePanelToggle } from '@/components/shell/use-side-panel-toggle'
import { PANEL_ICON_BUTTON_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

export type BotSidePanelTab = 'home' | 'chats' | 'settings'

const BOT_VIEW_LABELS: Record<BotSidePanelTab, string> = {
  home: '事项',
  chats: '会话',
  settings: '设置'
}

export interface BotSidePanelShellProps {
  botSlug: string
  activeTab: BotSidePanelTab
  /** Optional contextual action buttons shown before Close in the top row. */
  headerActions?: React.ReactNode
  /** Optional secondary bar pinned directly under the 44px header. */
  subHeader?: React.ReactNode
  /** Optional footer pinned to the bottom of the panel (e.g. unsaved bar). */
  footer?: React.ReactNode
  /** Root container data-testid. */
  testId?: string
  /** Extra root data attributes. */
  dataWorkspace?: string
  className?: string
  children: React.ReactNode
}

export function BotSidePanelShell({
  botSlug,
  activeTab,
  headerActions,
  subHeader,
  footer,
  testId,
  dataWorkspace,
  className,
  children
}: BotSidePanelShellProps): React.JSX.Element {
  const drag = useTopRowPlatform().dragRegions ? true : undefined
  const controls = useWindowControlsInPanel()
  const { toggle } = useSidePanelToggle()
  const closeShortcut = useShortcutLabel('toggleFileExplorer')

  const bot = useBotWorkspaceStore((state) => state.bots.find((item) => item.slug === botSlug))
  const displayName = bot?.name.trim() || '智能体'
  const viewLabel = BOT_VIEW_LABELS[activeTab]

  return (
    <div
      data-testid={testId}
      data-bot={botSlug}
      data-workspace={dataWorkspace}
      className={cn('relative flex h-full min-h-0 flex-col bg-background', className)}
    >
      {/* Top 44px chrome row: Bot identity + current view + contextual actions + Close */}
      <header
        data-testid="side-panel-header"
        data-tauri-drag-region={drag}
        className="flex h-11 shrink-0 items-center gap-2 border-b-[0.5px] border-border pr-2 pl-3"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2" data-tauri-drag-region={drag}>
          <BotAvatar avatar={bot?.avatar} seed={botSlug} size="sm" />
          <div className="flex min-w-0 items-center gap-1.5" data-tauri-drag-region={drag}>
            <h2
              data-testid="bot-side-panel-title"
              className="truncate text-xs font-medium text-foreground"
              data-tauri-drag-region={drag}
            >
              {displayName}
            </h2>
            <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/60">
              ·
            </span>
            <span
              data-testid="bot-side-panel-view-label"
              className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
              data-tauri-drag-region={drag}
            >
              {viewLabel}
            </span>
            {bot && !bot.enabled ? (
              <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                已暂停
              </span>
            ) : null}
          </div>
        </div>
        {headerActions ? (
          <div className="flex shrink-0 items-center gap-0.5">{headerActions}</div>
        ) : null}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            logShellEvent('right panel hidden via header')
            toggle()
          }}
          className={PANEL_ICON_BUTTON_CLASS}
          title={withShortcut('关闭面板', closeShortcut)}
          aria-label="关闭面板"
        >
          <X size={13} aria-hidden="true" />
        </button>
        <WindowControlsInset windowControls={controls} />
      </header>

      {subHeader}

      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>

      {footer}
    </div>
  )
}
