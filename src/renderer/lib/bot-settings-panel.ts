import { type BotSettingsPage, isBotSettingsPage } from '@/lib/bot-settings-pages'
import { botWorkspaceId } from '@/lib/workspace-target'
import {
  type BotSettingsDrillView,
  drillViewFromStoredPage,
  useBotSettingsDrillStore
} from '@/pages/bot-settings/bot-settings-drill-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'

/** The Bot Settings level currently shown for a workspace (drill view, then persisted page). */
export function resolveBotSettingsPanelView(workspaceId: string): BotSettingsDrillView {
  const drillView = useBotSettingsDrillStore.getState().viewByWorkspace[workspaceId]
  if (drillView) return drillView
  const storedPage = useShellLayoutStore.getState().botSettingsPageByProject[workspaceId]
  return drillViewFromStoredPage(isBotSettingsPage(storedPage) ? storedPage : undefined)
}

/** Returns a Bot workspace to the Bot Settings level-1 root and drops the stale persisted page. */
export function resetBotSettingsPanelToRoot(workspaceId: string): void {
  if (!workspaceId) return
  useShellLayoutStore.getState().clearBotSettingsPage(workspaceId)
  useBotSettingsDrillStore.getState().setView(workspaceId, 'root')
}

/**
 * Shows a Bot's Settings form in its workspace's right panel. The canvas stays
 * mounted under it; the page choice is remembered per Bot workspace.
 */
export function showBotSettingsPanel(workspaceId: string, page: BotSettingsPage = 'general'): void {
  const layout = useShellLayoutStore.getState()
  layout.setBotSettingsPage(workspaceId, page)
  layout.setLastColumnTab(workspaceId, 'settings')
  layout.setSidePanelVisible(true, workspaceId)
  useBotSettingsDrillStore.getState().setView(workspaceId, drillViewFromStoredPage(page))
}

/** Same as {@link showBotSettingsPanel}, resolving the workspace id from a bot slug. */
export function showBotSettingsPanelForSlug(
  botSlug: string,
  page: BotSettingsPage = 'general'
): void {
  showBotSettingsPanel(botWorkspaceId(botSlug), page)
}
