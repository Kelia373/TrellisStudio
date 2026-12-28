import { useSyncExternalStore } from 'react'
import { getWorkspaceContext } from '@/lib/workspace-context-store'
import * as acpStoreModule from '@/stores/acp-store'
import * as botGroupsStoreModule from '@/stores/bot-groups-store'
import * as botWorkspaceStoreModule from '@/stores/bot-workspace-store'
import * as projectStoreModule from '@/stores/project-store'
import * as shellLayoutStoreModule from '@/stores/shell-layout-store'
import * as terminalStoreModule from '@/stores/terminal-store'
import * as workspaceStoreModule from '@/stores/workspace-store'

interface SubscribableStore {
  getState?: () => unknown
  subscribe?: (listener: () => void) => () => void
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

function subscribe(listener: () => void): () => void {
  const unsubscribes = [
    subscribeToModule(workspaceStoreModule.useWorkspaceStore, listener),
    subscribeToModule(projectStoreModule.useProjectStore, listener),
    subscribeToModule(botWorkspaceStoreModule.useBotWorkspaceStore, listener),
    subscribeToModule(botGroupsStoreModule.useBotGroupsStore, listener),
    subscribeToModule(acpStoreModule.useAcpStore, listener),
    subscribeToModule(shellLayoutStoreModule.useShellLayoutStore, listener),
    subscribeToModule(terminalStoreModule.useTerminalStore, listener)
  ]
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe()
  }
}

/**
 * Primitive snapshot: the live resolved directory the Explorer root action may
 * open, or null for invalid/unresolved contexts. Re-reads the same safe store
 * snapshot the side panel uses via `getState`/`subscribe`, so partial test
 * mocks stay safe and Bot/group/worktree switches update immediately.
 */
function getRootPath(): string | null {
  const context = getWorkspaceContext()
  if (
    (context.state === 'resolved' || context.state === 'bot-assets') &&
    context.directory &&
    context.directory.trim() !== ''
  ) {
    return context.directory
  }
  return null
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
  if (context.state === 'bot-assets' || context.isBotAssets) return false
  if (context.state === 'resolved' && context.project?.isGitRepo === false) return false
  return true
}

export function useExplorerGitDecorationsAllowed(): boolean {
  return useSyncExternalStore(subscribe, getRootAllowsGitDecorations, getRootAllowsGitDecorations)
}
