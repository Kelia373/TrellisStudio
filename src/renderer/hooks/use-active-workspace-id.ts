import { useSyncExternalStore } from 'react'
import * as projectStoreModule from '@/stores/project-store'
import * as workspaceStoreModule from '@/stores/workspace-store'

interface WorkspaceIdState {
  activeProjectId?: string
}

interface StoreLike {
  getState?: () => WorkspaceIdState
  subscribe?: (listener: () => void) => () => void
}

function storeOf(moduleValue: unknown): StoreLike {
  return moduleValue && (typeof moduleValue === 'function' || typeof moduleValue === 'object')
    ? (moduleValue as StoreLike)
    : {}
}

function readState(store: StoreLike): WorkspaceIdState {
  try {
    return typeof store.getState === 'function' ? (store.getState() ?? {}) : {}
  } catch {
    return {}
  }
}

function readActiveWorkspaceId(): string {
  const committed = readState(storeOf(workspaceStoreModule.useWorkspaceStore)).activeProjectId
  const intended = readState(storeOf(projectStoreModule.useProjectStore)).activeProjectId
  return committed || intended || ''
}

function subscribe(store: StoreLike, listener: () => void): () => void {
  return typeof store.subscribe === 'function' ? store.subscribe(listener) : () => undefined
}

function subscribeActiveWorkspaceId(listener: () => void): () => void {
  const unsubscribeWorkspace = subscribe(storeOf(workspaceStoreModule.useWorkspaceStore), listener)
  const unsubscribeProject = subscribe(storeOf(projectStoreModule.useProjectStore), listener)
  return () => {
    unsubscribeWorkspace()
    unsubscribeProject()
  }
}

/**
 * The workspace id currently on screen: the committed workspace tree wins over
 * the project-store intent while a switch is hydrating. Falls back to the
 * selected project during boot (and in tests without a workspace tree). Reads
 * store state through `getState`/`subscribe` so partial test mocks stay safe.
 */
export function useActiveWorkspaceId(): string {
  return useSyncExternalStore(
    subscribeActiveWorkspaceId,
    readActiveWorkspaceId,
    readActiveWorkspaceId
  )
}
