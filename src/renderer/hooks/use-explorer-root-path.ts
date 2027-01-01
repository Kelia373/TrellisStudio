import { useCallback, useSyncExternalStore } from 'react'
import { type ExplorerBrowseMode, resolveExplorerRoot } from '@/lib/workspace-context'
import { getWorkspaceContext } from '@/lib/workspace-context-store'
import * as acpStoreModule from '@/stores/acp-store'
import * as botGroupsStoreModule from '@/stores/bot-groups-store'
import * as botWorkspaceStoreModule from '@/stores/bot-workspace-store'
import * as fileExplorerStoreModule from '@/stores/file-explorer-store'
import * as projectStoreModule from '@/stores/project-store'
import * as shellLayoutStoreModule from '@/stores/shell-layout-store'
import * as terminalStoreModule from '@/stores/terminal-store'
import * as workspaceStoreModule from '@/stores/workspace-store'

interface SubscribableStore {
  getState?: () => unknown
  subscribe?: (listener: () => void) => () => void
}

interface ExplorerScopeSnapshot {
  explorerScopeByWorkspace?: Record<string, ExplorerBrowseMode>
  setExplorerScope?: (workspaceId: string, scope: ExplorerBrowseMode) => void
}

function asStore(value: unknown): SubscribableStore {
  return value && (typeof value === 'function' || typeof value === 'object')
    ? (value as SubscribableStore)
    : {}
}

function subscribeToModule(moduleValue: unknown, listener: () => void): () => void {
  const store = asStore(moduleValue)
  return typeof store.subscribe === 'function' ? store.subscribe(listener) : () => undefined
}

function fileExplorerState(): ExplorerScopeSnapshot {
  const store = asStore(fileExplorerStoreModule.useFileExplorerStore) as {
    getState?: () => ExplorerScopeSnapshot | undefined
  }
  try {
    return store.getState?.() ?? {}
  } catch {
    return {}
  }
}

function browseModeOf(workspaceId: string): ExplorerBrowseMode {
  return fileExplorerState().explorerScopeByWorkspace?.[workspaceId] === 'bot' ? 'bot' : 'workspace'
}

function explorerPlanOf(context = getWorkspaceContext()) {
  return resolveExplorerRoot(context, browseModeOf(context.targetId))
}

function subscribe(listener: () => void): () => void {
  const unsubscribes = [
    subscribeToModule(workspaceStoreModule.useWorkspaceStore, listener),
    subscribeToModule(projectStoreModule.useProjectStore, listener),
    subscribeToModule(botWorkspaceStoreModule.useBotWorkspaceStore, listener),
    subscribeToModule(botGroupsStoreModule.useBotGroupsStore, listener),
    subscribeToModule(acpStoreModule.useAcpStore, listener),
    subscribeToModule(shellLayoutStoreModule.useShellLayoutStore, listener),
    subscribeToModule(terminalStoreModule.useTerminalStore, listener),
    subscribeToModule(fileExplorerStoreModule.useFileExplorerStore, listener)
  ]
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe()
  }
}

/**
 * Primitive snapshot: the live resolved directory the Explorer root action may
 * open, or null for invalid/unresolved contexts. Re-reads the same safe store
 * snapshot the side panel uses via `getState`/`subscribe`, so partial test
 * mocks stay safe and Bot/group/worktree switches update immediately. Honors
 * the Explorer-only Bot-root scope without changing the job context.
 */
function getRootPath(): string | null {
  const root = explorerPlanOf().root
  return root && root.trim() !== '' ? root : null
}

export function useExplorerRootPath(): string | null {
  return useSyncExternalStore(subscribe, getRootPath, getRootPath)
}

/**
 * Whether the Explorer should ask git for decorations for the current root.
 * Bot asset folders live under app data and are not repositories; projects
 * already known to be non-git (`isGitRepo === false`) are skipped too so their
 * tree never pays for `git status` probes. Primitive snapshot -> stable
 * between unrelated store updates.
 */
function getRootAllowsGitDecorations(): boolean {
  const context = getWorkspaceContext()
  const plan = resolveExplorerRoot(context, browseModeOf(context.targetId))
  if (plan.isBotRoot || context.state === 'bot-assets' || context.isBotAssets) return false
  if (
    (context.state === 'resolved' || context.state === 'unresolved') &&
    context.project?.isGitRepo === false
  ) {
    return false
  }
  return true
}

export function useExplorerGitDecorationsAllowed(): boolean {
  return useSyncExternalStore(subscribe, getRootAllowsGitDecorations, getRootAllowsGitDecorations)
}

function getBrowseSwitchKey(): string {
  const context = getWorkspaceContext()
  if (context.target.kind !== 'bot') return 'unavailable'
  const plan = resolveExplorerRoot(context, 'workspace')
  if (!plan.canSwitchToBotRoot) return 'unavailable'
  return `${context.targetId}\u0000${browseModeOf(context.targetId)}`
}

export interface ExplorerBrowseSwitch {
  available: boolean
  mode: ExplorerBrowseMode
  select: (mode: ExplorerBrowseMode) => void
}

/**
 * The Explorer top-bar scope switch (job directory <-> Bot asset folder).
 * It writes only the Explorer scope; the workspace context, session cwd and
 * Git/History surfaces keep reading the job directory untouched.
 */
export function useExplorerBrowseSwitch(): ExplorerBrowseSwitch {
  const key = useSyncExternalStore(subscribe, getBrowseSwitchKey, getBrowseSwitchKey)
  const available = key !== 'unavailable'
  const [workspaceId = '', rawMode = 'workspace'] = available ? key.split('\u0000') : []
  const mode: ExplorerBrowseMode = rawMode === 'bot' ? 'bot' : 'workspace'
  const select = useCallback(
    (next: ExplorerBrowseMode) => {
      if (!workspaceId) return
      fileExplorerState().setExplorerScope?.(workspaceId, next)
    },
    [workspaceId]
  )
  return { available, mode, select }
}
