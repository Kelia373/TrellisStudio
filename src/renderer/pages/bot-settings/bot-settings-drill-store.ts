/**
 * Per-workspace drill-down navigation state for the right-panel Bot Settings
 * sidebar (Level 1 grouped list <-> Level 2 full-pane subpages).
 *
 * Syncs coarse canonical page ids back to `useShellLayoutStore` while allowing
 * fine-grained subpages (`agent` vs `permission`, `soul` vs `user`, and the
 * three independent capability pages `connectors` / `tools` / `skills`)
 * without touching the shared shell layout schema.
 */

import { create } from 'zustand'
import type { BotSettingsPage } from '@/lib/bot-settings-pages'

export type BotSettingsDrillView =
  | 'root'
  | 'general'
  | 'agent'
  | 'permission'
  | 'soul'
  | 'user'
  | 'memory'
  | 'connectors'
  | 'tools'
  | 'skills'

export const DRILL_SUBPAGE_TITLES: Record<Exclude<BotSettingsDrillView, 'root'>, string> = {
  general: '常规',
  agent: '智能体 & 模型',
  permission: '权限',
  soul: '灵魂',
  user: '共享画像',
  memory: '记忆',
  connectors: '连接器',
  tools: '工具',
  skills: '技能'
}

export function drillViewFromStoredPage(page: BotSettingsPage | undefined): BotSettingsDrillView {
  switch (page) {
    case 'general':
      return 'general'
    case 'model':
      return 'agent'
    case 'soul':
      return 'soul'
    case 'memory':
      return 'memory'
    case 'connectors':
      return 'connectors'
    case 'tools':
      return 'tools'
    case 'skills':
      return 'skills'
    default:
      return 'root'
  }
}

export function canonicalPageForDrillView(
  view: Exclude<BotSettingsDrillView, 'root'>
): BotSettingsPage {
  switch (view) {
    case 'general':
      return 'general'
    case 'agent':
    case 'permission':
      return 'model'
    case 'soul':
    case 'user':
      return 'soul'
    case 'memory':
      return 'memory'
    case 'connectors':
      return 'connectors'
    case 'tools':
      return 'tools'
    case 'skills':
      return 'skills'
  }
}

interface BotSettingsDrillState {
  viewByWorkspace: Record<string, BotSettingsDrillView>
  setView: (workspaceId: string, view: BotSettingsDrillView) => void
  clearWorkspace: (workspaceId: string) => void
}

export const useBotSettingsDrillStore = create<BotSettingsDrillState>((set) => ({
  viewByWorkspace: {},
  setView: (workspaceId, view) =>
    set((state) => ({
      viewByWorkspace: { ...state.viewByWorkspace, [workspaceId]: view }
    })),
  clearWorkspace: (workspaceId) =>
    set((state) => {
      if (!(workspaceId in state.viewByWorkspace)) return state
      const next = { ...state.viewByWorkspace }
      delete next[workspaceId]
      return { viewByWorkspace: next }
    })
}))

export function resetBotSettingsDrillForTests(): void {
  useBotSettingsDrillStore.setState({ viewByWorkspace: {} })
}
