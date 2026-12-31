/**
 * Bot workspace right-panel Bot Settings view:
 * - Lives inside `BotSidePanelShell` (`activeTab="settings"`).
 * - Orca-style two-level drill-down:
 *   - Level 1: Single grouped settings list (identity card, 智能体, 灵魂与记忆,
 *     能力 (连接器 / 工具 / 技能), bottom danger delete) with zero fake controls.
 *   - Level 2: Full-pane focused subpage with `< <BotName> / 设置` breadcrumb
 *     back to Level 1, releasing the full panel height & width for editing.
 * - Sticky unsaved-changes footer with amber dot + Discard / Save CTA.
 */

import { useCallback } from 'react'
import { BotSidePanelShell } from '@/components/bots/BotSidePanelShell'
import { BotSettingsHomeList } from '@/components/bots/bot-settings/BotSettingsHomeList'
import { BotSettingsDrillSubpage } from '@/components/bots/bot-settings/form-sections'
import { BotSettingsSurfaceProvider } from '@/components/bots/bot-settings/surface-context'
import { useBotSettings } from '@/components/bots/bot-settings/use-bot-settings'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ChevronLeft } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { FOCUS_RING_CLASS, SIDEBAR_SCROLL_CLASS } from '@/components/ui/panel-styles'
import { isBotSettingsPage } from '@/lib/bot-settings-pages'
import { resetBotSettingsPanelToRoot } from '@/lib/bot-settings-panel'
import { cn } from '@/lib/utils'
import {
  type BotSettingsDrillView,
  canonicalPageForDrillView,
  DRILL_SUBPAGE_TITLES,
  drillViewFromStoredPage,
  useBotSettingsDrillStore
} from '@/stores/bot-settings-drill-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'

interface BotSettingsPanelProps {
  workspaceId: string
  botSlug: string
}

export function BotSettingsPanel({
  workspaceId,
  botSlug
}: BotSettingsPanelProps): React.JSX.Element {
  const storedRawPage = useShellLayoutStore((state) => state.botSettingsPageByProject[workspaceId])
  const storedPage = isBotSettingsPage(storedRawPage) ? storedRawPage : undefined
  const drillStored = useBotSettingsDrillStore((state) => state.viewByWorkspace[workspaceId])
  const setDrillView = useBotSettingsDrillStore((state) => state.setView)

  const activeView: BotSettingsDrillView = drillStored ?? drillViewFromStoredPage(storedPage)

  const handleNavigate = useCallback(
    (next: Exclude<BotSettingsDrillView, 'root'>) => {
      setDrillView(workspaceId, next)
      useShellLayoutStore
        .getState()
        .setBotSettingsPage(workspaceId, canonicalPageForDrillView(next))
    },
    [setDrillView, workspaceId]
  )

  const handleBackToRoot = useCallback(() => {
    resetBotSettingsPanelToRoot(workspaceId)
  }, [workspaceId])

  const settings = useBotSettings({
    scopeKey: workspaceId,
    botSlug,
    active: true,
    page: activeView === 'root' ? 'general' : canonicalPageForDrillView(activeView),
    onPageChange: (next) => {
      if (isBotSettingsPage(next)) {
        setDrillView(workspaceId, drillViewFromStoredPage(next))
        useShellLayoutStore.getState().setBotSettingsPage(workspaceId, next)
      }
    },
    onClose: () => {
      useShellLayoutStore.getState().setSidePanelVisible(false, workspaceId)
    },
    resetOnInactive: false
  })

  const { bot, draft, busy, deleteConfirmOpen, setDeleteConfirmOpen, hasUnsavedChanges } = settings

  const displayName = draft?.name.trim() || bot?.name.trim() || 'Bot'

  const subHeader =
    activeView !== 'root' ? (
      <div
        data-testid="bot-settings-subpage-header"
        className="flex h-9 shrink-0 items-center gap-1 border-b-[0.5px] border-border bg-background px-2"
      >
        <button
          type="button"
          data-testid="bot-settings-back"
          aria-label="返回设置清单"
          onClick={handleBackToRoot}
          className={cn(
            'inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs transition-colors duration-150 ease-out hover:bg-foreground/[0.04]',
            FOCUS_RING_CLASS
          )}
        >
          <ChevronLeft size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
          <span className="truncate text-muted-foreground">{displayName}</span>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground/50">
            /
          </span>
          <span className="shrink-0 font-medium text-foreground">设置</span>
        </button>
        <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/45">
          ·
        </span>
        <span
          data-testid="bot-settings-subpage-title"
          className="min-w-0 truncate text-xs font-medium text-secondary-foreground"
        >
          {DRILL_SUBPAGE_TITLES[activeView]}
        </span>
      </div>
    ) : undefined

  const footer =
    bot && draft && hasUnsavedChanges ? (
      <div
        data-testid="bot-settings-footer"
        className="flex shrink-0 items-center justify-end gap-2 border-t-[0.5px] border-border bg-card/95 px-3 py-2 backdrop-blur-sm"
      >
        <p
          role="status"
          className="mr-auto flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
          <span className="truncate">有未保存的更改</span>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={busy}
          onClick={settings.handleDiscard}
        >
          放弃
        </Button>
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={busy}
          onClick={() => void settings.handleSaveAll()}
        >
          保存更改
        </Button>
      </div>
    ) : undefined

  return (
    <>
      <BotSidePanelShell
        botSlug={botSlug}
        activeTab="settings"
        testId="bot-settings-panel"
        dataWorkspace={workspaceId}
        subHeader={subHeader}
        footer={footer}
      >
        <div
          className={cn(
            SIDEBAR_SCROLL_CLASS,
            '@container/settings h-full overflow-y-auto overflow-x-hidden py-3 pr-2 pl-3'
          )}
        >
          {bot && draft ? (
            activeView === 'root' ? (
              <BotSettingsHomeList settings={settings} onNavigate={handleNavigate} />
            ) : (
              <div
                key={activeView}
                data-testid={`bot-settings-subpage-${activeView}`}
                className="animate-panel-forward motion-reduce:animate-none"
              >
                <BotSettingsSurfaceProvider surface="flat">
                  <BotSettingsDrillSubpage settings={settings} view={activeView} />
                </BotSettingsSurfaceProvider>
              </div>
            )
          ) : (
            <p className="px-1 py-8 text-center text-xs text-muted-foreground">正在加载设置…</p>
          )}
        </div>
      </BotSidePanelShell>

      <ConfirmDialog
        isOpen={deleteConfirmOpen}
        title="删除 Bot"
        message="确认永久删除此 Bot？它的 SOUL.md、记忆文件与技能将被一并移除，且无法恢复。"
        confirmLabel="确认删除"
        cancelLabel="取消"
        variant="danger"
        onConfirm={() => void settings.handleConfirmDelete()}
        onCancel={() => setDeleteConfirmOpen(false)}
      />
    </>
  )
}
