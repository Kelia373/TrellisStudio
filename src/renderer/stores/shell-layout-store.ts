/**
 * Shell-layout store (shell revamp AD-4, CAP-16/CAP-18): the one persisted
 * owner of rail, side panel, SSH section and Git History detail layout plus the per-project
 * last column tab and worktree pick.
 *
 * Persistence runs only through `persistenceApi` under `PersistenceKeys.shellLayout`
 * (the host store on every surface). A hydration gate protects the saved
 * record: nothing is written until the record has been read (or migrated), and
 * a store that could not read it (`unavailable`) stays usable in memory but
 * never writes, so defaults cannot overwrite a record that merely failed to load.
 *
 * No consumer reads this yet; the legacy stores keep driving the layout until
 * the later stories retarget them.
 */

import { PersistenceKeys } from '@shared/types/persistence.types'
import { create } from 'zustand'
import { editorStateKey } from '@/hooks/editor-persistence/types'
import { persistenceApi } from '@/lib/api'
import { type BotSettingsPage, isBotSettingsPage } from '@/lib/bot-settings-pages'
import { logFrontendError } from '@/lib/log-api'
import {
  buildMigratedShellLayout,
  countLegacyShellLayoutSources,
  readLegacyShellLayoutSources,
  upgradeShellLayoutRecord
} from '@/lib/shell-layout-migration'
import {
  clampToBounds,
  defaultShellLayoutRecord,
  isColumnTabAllowed,
  isShellLastColumnTab,
  resolveColumnTab,
  SHELL_LAYOUT_BOUNDS,
  SHELL_LAYOUT_VERSION,
  type ShellLastColumnTab,
  type ShellLayoutRecord,
  sanitizeShellLayout
} from '@/lib/shell-layout-record'
import { normalizePath } from '@/lib/working-copy'
import { useAgentChatLifetimeStore } from '@/stores/agent-chat-lifetime-store'

export {
  defaultShellLayoutRecord,
  isColumnTabAllowed,
  resolveColumnTab,
  SHELL_BOT_COLUMN_TABS,
  SHELL_LAST_COLUMN_TABS,
  SHELL_LAYOUT_BOUNDS,
  SHELL_LAYOUT_VERSION,
  SHELL_PROJECT_COLUMN_TABS,
  type ShellLastColumnTab,
  type ShellLayoutRecord,
  sanitizeShellLayout
} from '@/lib/shell-layout-record'

export type ShellLayoutStatus = 'idle' | 'hydrating' | 'ready' | 'unavailable'

interface ShellLayoutState extends ShellLayoutRecord {
  status: ShellLayoutStatus

  hydrate: () => Promise<void>
  setRailExpanded: (expanded: boolean) => void
  setRailWidth: (width: number) => void
  /**
   * Sets the right panel open state. With a workspace id the choice belongs to
   * that workspace only (the global `sidePanelVisible` default stays intact);
   * without one it updates the default used by workspaces without an override.
   */
  setSidePanelVisible: (visible: boolean, workspaceId?: string) => void
  /** Reset both the default and every per-workspace right-panel choice. */
  resetSidePanelVisibility: () => void
  setSidePanelWidth: (width: number) => void
  /** Remembers the active Bot Settings subpage inside one Bot workspace. */
  setBotSettingsPage: (workspaceId: string, page: BotSettingsPage) => void
  /** Forgets the remembered subpage so the workspace opens on the Bot Settings root. */
  clearBotSettingsPage: (workspaceId: string) => void
  setSshSectionVisible: (visible: boolean) => void
  setSshSectionHeight: (height: number) => void
  setGitHistoryDetailWidth: (width: number) => void
  setChatColumnWidth: (width: number) => void
  setLastColumnTab: (projectId: string, tab: ShellLastColumnTab) => void
  /** Stores `normalizePath(path)`; `null` clears the pick. */
  setWorktreePick: (projectId: string, path: string | null) => void
  /** Collapses or expands the chat list under a project's Rail row. */
  setProjectChatsHidden: (projectId: string, hidden: boolean) => void
  /** Drops everything remembered for a Project that no longer exists. */
  removeProject: (projectId: string) => Promise<void>
}

const SOURCE = 'shell-layout-store'

function log(level: 'warn' | 'info', message: string): void {
  void logFrontendError({ level, source: SOURCE, message })
}

function logIgnored(action: string, status: ShellLayoutStatus): void {
  console.debug(`[shell] ${action} ignored while shell layout is ${status}`)
}

/** The persisted part of the state, in record shape. */
function snapshotOf(state: ShellLayoutRecord): ShellLayoutRecord {
  return {
    version: SHELL_LAYOUT_VERSION,
    railExpanded: state.railExpanded,
    railWidth: state.railWidth,
    sidePanelVisible: state.sidePanelVisible,
    sidePanelWidth: state.sidePanelWidth,
    sshSectionVisible: state.sshSectionVisible,
    sshSectionHeight: state.sshSectionHeight,
    gitHistoryDetailWidth: state.gitHistoryDetailWidth,
    chatColumnWidth: state.chatColumnWidth,
    lastColumnTabByProject: { ...state.lastColumnTabByProject },
    sidePanelVisibleByProject: { ...state.sidePanelVisibleByProject },
    botSettingsPageByProject: { ...state.botSettingsPageByProject },
    worktreePickByProject: { ...state.worktreePickByProject },
    chatsHiddenByProject: { ...state.chatsHiddenByProject }
  }
}

function persistSnapshot(): void {
  const state = useShellLayoutStore.getState()
  if (state.status !== 'ready') return
  void persistenceApi
    .writeDebounced(PersistenceKeys.shellLayout, snapshotOf(state))
    .then((result) => {
      if (!result.success) {
        log('warn', `[shell] persist failed: ${result.code ?? 'UNKNOWN'}`)
      }
    })
    .catch(() => {
      log('warn', '[shell] persist failed: UNKNOWN')
    })
}

/** Applies `update` when the gate allows it, then persists when `ready`. */
function mutate(action: string, update: (state: ShellLayoutState) => Partial<ShellLayoutState>) {
  const { status } = useShellLayoutStore.getState()
  if (status !== 'ready' && status !== 'unavailable') {
    logIgnored(action, status)
    return
  }
  useShellLayoutStore.setState(update)
  persistSnapshot()
}

function withoutKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  const next = { ...map }
  delete next[key]
  return next
}

let hydration: Promise<void> | null = null

/** Projects removed before hydration finished; their entries are dropped as
 * soon as the store can apply it, so a legacy pick never outlives them. */
const pendingRemovedProjects = new Set<string>()

function withoutPendingRemovals(record: ShellLayoutRecord): ShellLayoutRecord {
  if (pendingRemovedProjects.size === 0) return record
  const lastColumnTabByProject = { ...record.lastColumnTabByProject }
  const sidePanelVisibleByProject = { ...record.sidePanelVisibleByProject }
  const botSettingsPageByProject = { ...record.botSettingsPageByProject }
  const worktreePickByProject = { ...record.worktreePickByProject }
  const chatsHiddenByProject = { ...record.chatsHiddenByProject }
  for (const projectId of pendingRemovedProjects) {
    delete lastColumnTabByProject[projectId]
    delete sidePanelVisibleByProject[projectId]
    delete botSettingsPageByProject[projectId]
    delete worktreePickByProject[projectId]
    delete chatsHiddenByProject[projectId]
  }
  return {
    ...record,
    lastColumnTabByProject,
    sidePanelVisibleByProject,
    botSettingsPageByProject,
    worktreePickByProject,
    chatsHiddenByProject
  }
}

/** Applies queued removals to the live state once hydration has settled;
 * `true` when it saved the result. */
function flushPendingRemovals(): boolean {
  if (pendingRemovedProjects.size === 0) return false
  const {
    lastColumnTabByProject,
    sidePanelVisibleByProject,
    botSettingsPageByProject,
    worktreePickByProject,
    chatsHiddenByProject
  } = withoutPendingRemovals(snapshotOf(useShellLayoutStore.getState()))
  pendingRemovedProjects.clear()
  useShellLayoutStore.setState({
    lastColumnTabByProject,
    sidePanelVisibleByProject,
    botSettingsPageByProject,
    worktreePickByProject,
    chatsHiddenByProject
  })
  persistSnapshot()
  return true
}

async function runHydration(): Promise<void> {
  const set = useShellLayoutStore.setState
  set({ status: 'hydrating' })

  try {
    const result = await persistenceApi.read<unknown>(PersistenceKeys.shellLayout)

    if (result.success) {
      const version = (result.data as { version?: unknown } | null | undefined)?.version
      if (typeof version === 'number' && version > SHELL_LAYOUT_VERSION) {
        set({ status: 'unavailable' })
        flushPendingRemovals()
        log('warn', `[shell] unsupported shell-layout version ${version}; layout is not saved`)
        return
      }
      const record = sanitizeShellLayout(upgradeShellLayoutRecord(result.data))
      // A record older than the current version is saved as the current one.
      const upgraded = typeof version !== 'number' || version < SHELL_LAYOUT_VERSION
      set({ ...record, status: 'ready' })
      if (!flushPendingRemovals() && upgraded) persistSnapshot()
      log('info', '[shell] shell layout hydrated')
      return
    }

    if (result.code !== 'KEY_NOT_FOUND') {
      set({ status: 'unavailable' })
      flushPendingRemovals()
      log('warn', `[shell] shell layout read failed (${result.code ?? 'UNKNOWN'}); not saved`)
      return
    }

    // No record yet: one-time carry-over from the legacy sources.
    const legacy = await readLegacyShellLayoutSources()
    // Dropped before the first write so a removed project's legacy pick is
    // never recorded.
    const migrated = withoutPendingRemovals(buildMigratedShellLayout(legacy))
    pendingRemovedProjects.clear()
    const counts = countLegacyShellLayoutSources(legacy)
    set({ ...migrated, status: 'ready' })

    const written = await persistenceApi.write(PersistenceKeys.shellLayout, migrated)
    if (written.success) {
      void logFrontendError({
        level: 'info',
        source: 'shell-layout-migration',
        message: `[shell-migrate] migrated (flags ${counts.flags}, sizes ${counts.widths}, picks ${counts.picks})`
      })
    } else {
      void logFrontendError({
        level: 'warn',
        source: 'shell-layout-migration',
        message: `[shell-migrate] write failed (${written.code ?? 'UNKNOWN'}); retried next launch`
      })
    }
  } catch (error) {
    // Only reachable while still gated; a ready store never throws here.
    if (useShellLayoutStore.getState().status !== 'ready') {
      set({ status: 'unavailable' })
    }
    flushPendingRemovals()
    log(
      'warn',
      `[shell] shell layout hydration failed: ${error instanceof Error ? error.message : 'unknown error'}`
    )
  }
}

export const useShellLayoutStore = create<ShellLayoutState>((_set, get) => ({
  ...defaultShellLayoutRecord(),
  status: 'idle',

  hydrate: () => {
    if (hydration) return hydration
    if (get().status !== 'idle') return Promise.resolve()
    hydration = runHydration()
    return hydration
  },

  setRailExpanded: (expanded) => {
    if (typeof expanded !== 'boolean') return
    mutate('setRailExpanded', () => ({ railExpanded: expanded }))
  },
  setRailWidth: (width) =>
    mutate('setRailWidth', () => ({
      railWidth: clampToBounds(width, SHELL_LAYOUT_BOUNDS.railWidth)
    })),
  setSidePanelVisible: (visible, workspaceId) => {
    if (typeof visible !== 'boolean') return
    if (workspaceId) {
      if (workspaceId === '__proto__') return
      mutate('setSidePanelVisible', (state) => ({
        sidePanelVisibleByProject: {
          ...state.sidePanelVisibleByProject,
          [workspaceId]: visible
        }
      }))
      return
    }
    mutate('setSidePanelVisible', () => ({ sidePanelVisible: visible }))
  },
  resetSidePanelVisibility: () =>
    mutate('resetSidePanelVisibility', () => ({
      sidePanelVisible: false,
      sidePanelVisibleByProject: {}
    })),
  setSidePanelWidth: (width) =>
    mutate('setSidePanelWidth', () => ({
      sidePanelWidth: clampToBounds(width, SHELL_LAYOUT_BOUNDS.sidePanelWidth)
    })),
  setBotSettingsPage: (workspaceId, page) => {
    if (!workspaceId || workspaceId === '__proto__' || !isBotSettingsPage(page)) return
    mutate('setBotSettingsPage', (state) => ({
      botSettingsPageByProject: {
        ...state.botSettingsPageByProject,
        [workspaceId]: page
      }
    }))
  },
  clearBotSettingsPage: (workspaceId) => {
    if (!workspaceId || workspaceId === '__proto__') return
    if (!(workspaceId in get().botSettingsPageByProject)) return
    mutate('clearBotSettingsPage', (state) => ({
      botSettingsPageByProject: withoutKey(state.botSettingsPageByProject, workspaceId)
    }))
  },
  setSshSectionVisible: (visible) => {
    if (typeof visible !== 'boolean') return
    mutate('setSshSectionVisible', () => ({ sshSectionVisible: visible }))
  },
  setSshSectionHeight: (height) =>
    mutate('setSshSectionHeight', () => ({
      sshSectionHeight: clampToBounds(height, SHELL_LAYOUT_BOUNDS.sshSectionHeight)
    })),
  setGitHistoryDetailWidth: (width) =>
    mutate('setGitHistoryDetailWidth', () => ({
      gitHistoryDetailWidth: clampToBounds(width, SHELL_LAYOUT_BOUNDS.gitHistoryDetailWidth)
    })),
  setChatColumnWidth: (width) =>
    mutate('setChatColumnWidth', () => ({
      chatColumnWidth: clampToBounds(width, SHELL_LAYOUT_BOUNDS.chatColumnWidth)
    })),
  setLastColumnTab: (projectId, tab) => {
    // SSH is a mode, never a last tab: anything else is ignored, and a view
    // the workspace does not have (project vs bot) falls back instead of
    // being remembered.
    if (!projectId || projectId === '__proto__' || !isShellLastColumnTab(tab)) return
    if (!isColumnTabAllowed(tab, projectId)) return
    mutate('setLastColumnTab', (state) => ({
      lastColumnTabByProject: { ...state.lastColumnTabByProject, [projectId]: tab }
    }))
  },
  setWorktreePick: (projectId, path) => {
    if (!projectId || projectId === '__proto__') return
    if (path === null) {
      mutate('setWorktreePick', (state) => ({
        worktreePickByProject: withoutKey(state.worktreePickByProject, projectId)
      }))
      return
    }
    const key = typeof path === 'string' ? normalizePath(path) : ''
    if (key === '') return
    mutate('setWorktreePick', (state) => ({
      worktreePickByProject: { ...state.worktreePickByProject, [projectId]: key }
    }))
  },
  setProjectChatsHidden: (projectId, hidden) => {
    if (!projectId || projectId === '__proto__') return
    mutate('setProjectChatsHidden', (state) => ({
      chatsHiddenByProject: hidden
        ? { ...state.chatsHiddenByProject, [projectId]: true }
        : withoutKey(state.chatsHiddenByProject, projectId)
    }))
  },

  removeProject: async (projectId) => {
    if (!projectId || projectId === '__proto__') return

    // Map entries follow the mutation gate; the rest is plain cleanup and
    // runs whatever the status, each step on its own so one failure cannot
    // stop the others.
    const state = get()
    if (state.status === 'idle' || state.status === 'hydrating') {
      pendingRemovedProjects.add(projectId)
    } else if (
      projectId in state.lastColumnTabByProject ||
      projectId in state.sidePanelVisibleByProject ||
      projectId in state.botSettingsPageByProject ||
      projectId in state.worktreePickByProject ||
      projectId in state.chatsHiddenByProject
    ) {
      mutate('removeProject', (current) => ({
        lastColumnTabByProject: withoutKey(current.lastColumnTabByProject, projectId),
        sidePanelVisibleByProject: withoutKey(current.sidePanelVisibleByProject, projectId),
        botSettingsPageByProject: withoutKey(current.botSettingsPageByProject, projectId),
        worktreePickByProject: withoutKey(current.worktreePickByProject, projectId),
        chatsHiddenByProject: withoutKey(current.chatsHiddenByProject, projectId)
      }))
    }

    try {
      useAgentChatLifetimeStore.getState().forgetProject(projectId)
    } catch {
      log('warn', '[shell] forgetting retained chats failed')
    }

    try {
      const result = await persistenceApi.delete(editorStateKey(projectId))
      if (!result.success && result.code !== 'KEY_NOT_FOUND') {
        log('warn', `[shell] workspace record cleanup failed: ${result.code ?? 'UNKNOWN'}`)
      }
    } catch {
      log('warn', '[shell] workspace record cleanup failed: UNKNOWN')
    }
  }
}))

/** @internal Test-only: back to the pre-hydration state. */
export function resetShellLayoutStoreForTests(): void {
  hydration = null
  pendingRemovedProjects.clear()
  useShellLayoutStore.setState({ ...defaultShellLayoutRecord(), status: 'idle' })
}

export const useShellLayoutStatus = (): ShellLayoutStatus =>
  useShellLayoutStore((state) => state.status)
export const useRailExpanded = (): boolean => useShellLayoutStore((state) => state.railExpanded)
export const useRailWidth = (): number => useShellLayoutStore((state) => state.railWidth)
/** Whether the right panel is open for `workspaceId` (its choice, else the default). */
export function sidePanelVisibleForWorkspace(
  state: Pick<ShellLayoutRecord, 'sidePanelVisible' | 'sidePanelVisibleByProject'>,
  workspaceId: string
): boolean {
  if (!workspaceId) return state.sidePanelVisible
  return state.sidePanelVisibleByProject[workspaceId] ?? state.sidePanelVisible
}

export const useSidePanelVisible = (workspaceId?: string): boolean =>
  useShellLayoutStore((state) => sidePanelVisibleForWorkspace(state, workspaceId ?? ''))
export const useSidePanelWidth = (): number => useShellLayoutStore((state) => state.sidePanelWidth)
export const useSshSectionVisible = (): boolean =>
  useShellLayoutStore((state) => state.sshSectionVisible)
export const useSshSectionHeight = (): number =>
  useShellLayoutStore((state) => state.sshSectionHeight)
export const useGitHistoryDetailWidth = (): number =>
  useShellLayoutStore((state) => state.gitHistoryDetailWidth)
export const useChatColumnWidth = (): number =>
  useShellLayoutStore((state) => state.chatColumnWidth)
export const useLastColumnTab = (projectId: string): ShellLastColumnTab | undefined =>
  useShellLayoutStore((state) => state.lastColumnTabByProject[projectId])
/** The right-panel view a workspace actually shows (invalid/foreign views fall back to Explorer). */
export const useColumnTab = (workspaceId: string): ShellLastColumnTab =>
  useShellLayoutStore((state) =>
    resolveColumnTab(workspaceId, state.lastColumnTabByProject[workspaceId])
  )
/** The Bot Settings subpage last shown in this workspace (defaults to General). */
export const useBotSettingsPage = (workspaceId: string): BotSettingsPage =>
  useShellLayoutStore((state) => state.botSettingsPageByProject[workspaceId] ?? 'general')
export const useWorktreePick = (projectId: string): string | undefined =>
  useShellLayoutStore((state) => state.worktreePickByProject[projectId])
export const useProjectChatsHidden = (projectId: string): boolean =>
  useShellLayoutStore((state) => state.chatsHiddenByProject[projectId] === true)
