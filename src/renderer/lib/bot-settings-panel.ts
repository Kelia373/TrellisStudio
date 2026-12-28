import type { BotSettingsPage } from '@/lib/bot-settings-pages'
import { botWorkspaceId } from '@/lib/workspace-target'
import {
  drillViewFromStoredPage,
  useBotSettingsDrillStore
} from '@/pages/bot-settings/bot-settings-drill-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'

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
