/**
 * Store-bound binding for the pure workspace project-context resolver (#106).
 * Every Explorer / Changes / Git entrypoint reads its context here so the
 * same rules (Bot session ownership, explicit group selection, no virtual ids
 * in Git/FS calls, no cross-project fallback) apply everywhere.
 */

import { useMemo } from 'react'
import { tabPath } from '@/lib/working-copy'
import {
  resolveWorkspaceContext,
  type WorkspaceContext,
  type WorkspaceSessionContext
} from '@/lib/workspace-context'
import {
  parseWorkspaceTarget,
  type WorkspaceTarget,
  workspaceTargetId
} from '@/lib/workspace-target'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { useTerminalStore } from '@/stores/terminal-store'
import {
  findPaneById,
  getAllLeafPanes,
  type ProjectWorkspace,
  useWorkspaceStore,
  type WorkspaceTab
} from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import type { PaneNode } from '@/types/workspace.types'

const EMPTY_SESSIONS: Record<string, never> = {}
const EMPTY_SESSION_INDEX: readonly never[] = []
const EMPTY_PROJECTS: readonly Project[] = []
const EMPTY_TERMINALS: readonly { id: string; cwd?: string }[] = []
const EMPTY_PICKS: Record<string, string | undefined> = {}
const EMPTY_BOTS: readonly never[] = []
const EMPTY_GROUPS: readonly never[] = []

/** Read a store snapshot, tolerating partial test mocks without `getState`. */
function safeGetState<T extends object>(store: unknown): Partial<T> {
  const candidate = store as { getState?: () => T } | null
  if (!candidate || typeof candidate.getState !== 'function') return {}
  try {
    return candidate.getState() ?? {}
  } catch {
    return {}
  }
}

function targetFromStores(wsActiveProjectId: string, selectedProjectId: string): WorkspaceTarget {
  const wsTarget = parseWorkspaceTarget(wsActiveProjectId)
  if (wsTarget.kind !== 'project') return wsTarget
  return { kind: 'project', projectId: selectedProjectId }
}

interface TreeSnapshot {
  root: PaneNode
  activePaneId: string
}

function treeForTarget(
  activeProjectId: string,
  root: PaneNode | undefined,
  activePaneId: string,
  parkedTrees: Record<string, ProjectWorkspace> | undefined,
  target: WorkspaceTarget
): TreeSnapshot | null {
  const targetId = workspaceTargetId(target)
  if (!root) {
    const parked = parkedTrees?.[targetId]
    return parked ? { root: parked.root, activePaneId: parked.activePaneId } : null
  }
  if (activeProjectId === targetId) {
    return { root, activePaneId }
  }
  if (activeProjectId === '' && target.kind === 'project') {
    return { root, activePaneId }
  }
  const parked = parkedTrees?.[targetId]
  return parked ? { root: parked.root, activePaneId: parked.activePaneId } : null
}

function activeTabOf(tree: TreeSnapshot | null): WorkspaceTab | null {
  if (!tree) return null
  const pane = findPaneById(tree.root, tree.activePaneId)
  if (pane?.type !== 'leaf') return null
  return pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? null
}

function sessionForTab(
  tab: WorkspaceTab | null,
  sessions: Record<string, unknown>,
  sessionIndex: readonly unknown[]
): WorkspaceSessionContext | null {
  if (tab?.type !== 'agent-chat') return null
  const live = sessions[tab.sessionId] as
    | {
        id?: string
        botSlug?: string
        projectId?: string
        cwd?: string
        worktreePath?: string
        worktreeBranch?: string
        botHome?: boolean
      }
    | undefined
  if (live) return live
  const indexed = sessionIndex.find(
    (entry) => (entry as { id?: string } | null)?.id === tab.sessionId
  ) as
    | {
        id?: string
        botSlug?: string
        projectId?: string
        cwd?: string
        worktreePath?: string
        worktreeBranch?: string
        botHome?: boolean
      }
    | undefined
  return indexed ?? null
}

function chatSessionsOfTree(
  tree: TreeSnapshot | null,
  sessions: Record<string, unknown>,
  sessionIndex: readonly unknown[]
): WorkspaceSessionContext[] {
  if (!tree) return []
  const out: WorkspaceSessionContext[] = []
  const seen = new Set<string>()
  for (const pane of getAllLeafPanes(tree.root)) {
    for (const tab of pane.tabs) {
      if (tab.type !== 'agent-chat' || seen.has(tab.sessionId)) continue
      seen.add(tab.sessionId)
      const session = sessionForTab(tab, sessions, sessionIndex)
      if (session) out.push(session)
    }
  }
  return out
}

function buildContext(input: {
  target: WorkspaceTarget
  projects: readonly Project[]
  bot: ReturnType<typeof useBotWorkspaceStore.getState>['bots'][number] | null
  group: ReturnType<typeof useBotGroupsStore.getState>['groups'][number] | null
  selectedGroupProjectId: string | null
  activeTab: WorkspaceTab | null
  session: WorkspaceSessionContext | null
  treeChatSessions: WorkspaceSessionContext[]
  sessionCwdLookup: (sessionId: string) => string | null | undefined
  terminalCwdLookup: (terminalId: string) => string | null | undefined
  worktreePicks: Record<string, string | undefined>
  virtualProject: Project | null
}): WorkspaceContext {
  const activeTabPath = input.activeTab
    ? tabPath(input.activeTab, {
        sessionCwd: input.sessionCwdLookup,
        terminalCwd: input.terminalCwdLookup
      })
    : null
  return resolveWorkspaceContext({
    target: input.target,
    projects: input.projects,
    bot: input.bot,
    group: input.group,
    selectedGroupProjectId: input.selectedGroupProjectId,
    activeTab: input.activeTab,
    activeSession: input.session,
    treeChatSessions: input.treeChatSessions,
    activeTabPath,
    worktreePicks: input.worktreePicks,
    virtualProject: input.virtualProject
  })
}

/** The workspace target currently on screen (virtual bot/group or selected project). */
export function currentWorkspaceTarget(): WorkspaceTarget {
  const ws = safeGetState<{ activeProjectId?: string }>(useWorkspaceStore)
  const project = safeGetState<{ activeProjectId?: string }>(useProjectStore)
  return targetFromStores(ws.activeProjectId ?? '', project.activeProjectId ?? '')
}

/**
 * Resolve the current (or explicitly targeted) associated project context from
 * the live stores. Non-react callers (tab openers, Git sheet, column focus)
 * use this; React components use {@link useWorkspaceContext}.
 */
export function getWorkspaceContext(
  targetOverride?: WorkspaceTarget,
  virtualProject?: Project | null
): WorkspaceContext {
  const target = targetOverride ?? currentWorkspaceTarget()
  const ws = safeGetState<{
    activeProjectId?: string
    root?: PaneNode
    activePaneId?: string
    parkedTrees?: Record<string, ProjectWorkspace>
  }>(useWorkspaceStore)
  const projectsState = safeGetState<{ projects?: readonly Project[] }>(useProjectStore)
  const botsState = safeGetState<{ bots?: readonly never[] }>(useBotWorkspaceStore)
  const groupsState = safeGetState<{
    groups?: readonly never[]
    homesByGroup?: Record<string, { group?: never }>
    selectedProjectByGroup?: Record<string, string>
  }>(useBotGroupsStore)
  const acp = safeGetState<{
    sessions?: Record<string, unknown>
    sessionIndex?: readonly unknown[]
  }>(useAcpStore)
  const terminalState = safeGetState<{ terminals?: readonly { id: string; cwd?: string }[] }>(
    useTerminalStore
  )
  const shellLayout = safeGetState<{ worktreePickByProject?: Record<string, string | undefined> }>(
    useShellLayoutStore
  )
  const terminals = terminalState.terminals ?? EMPTY_TERMINALS
  const picks = shellLayout.worktreePickByProject ?? EMPTY_PICKS

  const bot =
    target.kind === 'bot'
      ? ((botsState.bots ?? EMPTY_BOTS).find(
          (entry) => (entry as { slug?: string } | null)?.slug === target.slug
        ) ?? null)
      : null
  const group =
    target.kind === 'group'
      ? ((groupsState.groups ?? EMPTY_GROUPS).find(
          (entry) => (entry as { id?: string } | null)?.id === target.groupId
        ) ??
        groupsState.homesByGroup?.[target.groupId]?.group ??
        null)
      : null
  const selectedGroupProjectId =
    target.kind === 'group' ? (groupsState.selectedProjectByGroup?.[target.groupId] ?? null) : null

  const tree = treeForTarget(
    ws.activeProjectId ?? '',
    ws.root,
    ws.activePaneId ?? '',
    ws.parkedTrees,
    target
  )
  const activeTab = activeTabOf(tree)
  const sessions = acp.sessions ?? EMPTY_SESSIONS
  const sessionIndex = acp.sessionIndex ?? EMPTY_SESSION_INDEX
  const session = sessionForTab(activeTab, sessions, sessionIndex)
  const treeChatSessions = chatSessionsOfTree(tree, sessions, sessionIndex)
  const sessionCwdLookup = (sessionId: string): string | null | undefined => {
    const live = sessions[sessionId] as { cwd?: string } | undefined
    if (live) return live.cwd
    const indexed = sessionIndex.find(
      (entry) => (entry as { id?: string } | null)?.id === sessionId
    ) as { cwd?: string } | undefined
    return indexed?.cwd
  }
  const terminalCwdLookup = (terminalId: string): string | null | undefined =>
    terminals.find((t) => t.id === terminalId)?.cwd

  return buildContext({
    target,
    projects: projectsState.projects ?? EMPTY_PROJECTS,
    bot: bot as never,
    group: group as never,
    selectedGroupProjectId,
    activeTab,
    session,
    treeChatSessions,
    sessionCwdLookup,
    terminalCwdLookup,
    worktreePicks: picks,
    virtualProject: virtualProject ?? null
  })
}

/** Reactive {@link getWorkspaceContext} for renderer components. */
export function useWorkspaceContext(
  targetOverride?: WorkspaceTarget,
  virtualProject?: Project | null
): WorkspaceContext {
  const wsActiveProjectId = useWorkspaceStore((s) => s.activeProjectId)
  const selectedProjectId = useProjectStore((s) => s.activeProjectId)
  const target = targetOverride ?? targetFromStores(wsActiveProjectId, selectedProjectId)
  const projects = useProjectStore((s) => s.projects)
  const bot = useBotWorkspaceStore((s) =>
    target.kind === 'bot' ? (s?.bots?.find((b) => b.slug === target.slug) ?? null) : null
  )
  const group = useBotGroupsStore((s) =>
    target.kind === 'group'
      ? (s?.groups?.find((g) => g.id === target.groupId) ??
        s?.homesByGroup?.[target.groupId]?.group ??
        null)
      : null
  )
  const selectedGroupProjectId = useBotGroupsStore((s) =>
    target.kind === 'group' ? (s?.selectedProjectByGroup?.[target.groupId] ?? null) : null
  )
  const wsRoot = useWorkspaceStore((s) => s.root)
  const wsActivePaneId = useWorkspaceStore((s) => s.activePaneId)
  const parkedTrees = useWorkspaceStore((s) => s.parkedTrees)
  const tree = useMemo(
    () => treeForTarget(wsActiveProjectId, wsRoot, wsActivePaneId, parkedTrees, target),
    [wsActiveProjectId, wsRoot, wsActivePaneId, parkedTrees, target]
  )
  const activeTab = useMemo(() => activeTabOf(tree), [tree])
  const sessions = useAcpStore((s) => s?.sessions ?? EMPTY_SESSIONS)
  const sessionIndex = useAcpStore((s) => s?.sessionIndex ?? EMPTY_SESSION_INDEX)
  const session = useMemo(
    () => sessionForTab(activeTab, sessions, sessionIndex),
    [activeTab, sessions, sessionIndex]
  )
  const treeChatSessions = useMemo(
    () => chatSessionsOfTree(tree, sessions, sessionIndex),
    [tree, sessions, sessionIndex]
  )
  const terminalCwd = useTerminalStore((s) =>
    activeTab?.type === 'terminal'
      ? (s?.terminals?.find((t) => t.id === activeTab.terminalId)?.cwd ?? null)
      : null
  )
  const worktreePicks = useShellLayoutStore((s) => s.worktreePickByProject ?? EMPTY_PICKS)

  return useMemo(() => {
    const sessionCwd =
      activeTab?.type === 'agent-chat'
        ? ((sessions[activeTab.sessionId] as { cwd?: string } | undefined)?.cwd ?? null)
        : null
    const indexedCwd = (sessionId: string): string | null | undefined => {
      if (activeTab?.type === 'agent-chat' && activeTab.sessionId === sessionId) return sessionCwd
      const entry = sessionIndex.find(
        (item) => (item as { id?: string } | null)?.id === sessionId
      ) as { cwd?: string } | undefined
      return entry?.cwd
    }
    return buildContext({
      target,
      projects: projects ?? EMPTY_PROJECTS,
      bot,
      group,
      selectedGroupProjectId,
      activeTab,
      session,
      treeChatSessions,
      sessionCwdLookup: (id) => {
        const live = sessions[id] as { cwd?: string } | undefined
        if (live) return live.cwd
        return indexedCwd(id)
      },
      terminalCwdLookup: (id) =>
        activeTab?.type === 'terminal' && activeTab.terminalId === id
          ? (terminalCwd ?? undefined)
          : undefined,
      worktreePicks,
      virtualProject: virtualProject ?? null
    })
    // target is the target identity; projects/session lookups are the inputs.
  }, [
    target,
    projects,
    bot,
    group,
    selectedGroupProjectId,
    activeTab,
    session,
    treeChatSessions,
    sessions,
    terminalCwd,
    worktreePicks,
    virtualProject,
    sessionIndex
  ])
}
