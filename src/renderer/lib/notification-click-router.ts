/**
 * Renderer-side router for Windows desktop notification clicks.
 *
 * A notification only carries stable ids. On click we re-resolve ownership and
 * liveness from the live stores, switch projects through the single coordinator
 * when needed, and ignore stale/unknown targets instead of falling back to the
 * currently visible project. Late async work is guarded by a per-router epoch.
 */

import { leaveBotWorkspace } from '@/lib/bot-workspace-exit'
import { logFrontendError } from '@/lib/log-api'
import { leaveQuickChatView, noProjectChatKind, showNoProjectChat } from '@/lib/no-project-chat'
import {
  type NotificationTarget,
  notificationTargetKey,
  parseNotificationTarget
} from '@/lib/notification-target'
import { openProjectThen } from '@/lib/open-agent-chat'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import type { SwitchOutcome } from '@/lib/project-switch/types'
import { isTauriContext } from '@/lib/tauri-runtime'
import { getCurrentWindow } from '@/lib/tauri-window'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { sessionProjectId, useAcpStore } from '@/stores/acp-store'
import { useAgentChatLifetimeStore } from '@/stores/agent-chat-lifetime-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const SOURCE = 'useNotificationClickRouter'

export type NotificationRouteOutcome =
  | 'opened'
  | 'activated'
  | 'switched-project'
  | 'ignored'
  | 'stale'
  | 'failed'

interface RouteContext {
  isCurrent: () => boolean
  setCancel: (cancel: () => void) => void
}

export interface NotificationClickRouter {
  /** Handle one raw target payload. Never rejects. */
  handle: (rawTarget: unknown) => Promise<NotificationRouteOutcome>
  /** Invalidate in-flight work and cancel any pending project switch. */
  dispose: () => void
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logRouteError(error: unknown): void {
  void logFrontendError({
    level: 'warn',
    source: SOURCE,
    message: `Failed to route a notification click: ${describeError(error)}`
  })
}

async function focusNotificationWindow(isCurrent: () => boolean): Promise<void> {
  try {
    if (!isCurrent()) return
    if (isTauriContext()) {
      const win = getCurrentWindow()
      await win.unminimize()
      if (!isCurrent()) return
      await win.setFocus()
      return
    }
    if (isCurrent()) window.focus()
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: `${SOURCE}:focus`,
      message: describeError(error)
    })
  }
}

function isSelectableProject(projectId: string): boolean {
  const project = useProjectStore
    .getState()
    .projects.find((candidate) => candidate.id === projectId)
  return Boolean(project && !project.isArchived)
}

interface ChatRecord {
  archivedAt?: number
  botSlug?: string
  botSessionKind?: string
  refId?: string
  kind?: string
}

function readChatRecord(
  state: ReturnType<typeof useAcpStore.getState>,
  sessionId: string
): ChatRecord | null {
  const live = state.sessions[sessionId]
  const entry = state.sessionIndex.find((item) => item.id === sessionId)
  if (!live && !entry) return null
  return {
    archivedAt: live?.archivedAt ?? entry?.archivedAt,
    botSlug: live?.botSlug ?? entry?.botSlug,
    botSessionKind: live?.botSessionKind ?? entry?.botSessionKind,
    refId: live?.refId ?? entry?.refId,
    kind: live?.kind ?? entry?.kind
  }
}

function isOrdinaryChat(record: ChatRecord): boolean {
  if (record.archivedAt !== undefined) return false
  if (record.botSessionKind !== undefined && record.botSessionKind !== 'chat') return false
  return true
}

function captureViewSnapshot(): {
  workspaceActiveProjectId: string
  workspaceRoot: unknown
  activePaneId: string
  projectActiveProjectId: string
  quickView: ReturnType<typeof useQuickChatStore.getState>['view']
} {
  const workspace = useWorkspaceStore.getState()
  return {
    workspaceActiveProjectId: workspace.activeProjectId,
    workspaceRoot: workspace.root,
    activePaneId: workspace.activePaneId,
    projectActiveProjectId: useProjectStore.getState().activeProjectId,
    quickView: useQuickChatStore.getState().view
  }
}

function viewStillUnchanged(snapshot: ReturnType<typeof captureViewSnapshot>): boolean {
  const workspace = useWorkspaceStore.getState()
  const currentView = useQuickChatStore.getState().view
  const quickEqual =
    currentView.mode === snapshot.quickView.mode &&
    (currentView.mode === 'closed' ||
      (currentView.mode === 'launcher' && snapshot.quickView.mode === 'launcher'
        ? currentView.id === snapshot.quickView.id
        : currentView.mode === 'chat' &&
          snapshot.quickView.mode === 'chat' &&
          currentView.sessionId === snapshot.quickView.sessionId))
  return (
    workspace.activeProjectId === snapshot.workspaceActiveProjectId &&
    workspace.root === snapshot.workspaceRoot &&
    workspace.activePaneId === snapshot.activePaneId &&
    useProjectStore.getState().activeProjectId === snapshot.projectActiveProjectId &&
    quickEqual
  )
}

function projectChatStillOwnedBy(sessionId: string, owner: string): boolean {
  const acp = useAcpStore.getState()
  const record = readChatRecord(acp, sessionId)
  if (!record || !isOrdinaryChat(record)) return false
  if (record.botSlug || noProjectChatKind(acp, sessionId)) return false
  return sessionProjectId(acp, sessionId) === owner && isSelectableProject(owner)
}

async function routeBotChatTarget(
  sessionId: string,
  botSlug: string,
  context: RouteContext
): Promise<NotificationRouteOutcome> {
  const botsState = useBotWorkspaceStore.getState()
  let bot = botsState.bots.find((item) => item.slug === botSlug)
  if (!bot) {
    if (botsState.loaded) return 'ignored'
    const snapshot = captureViewSnapshot()
    let list = botsState.bots
    try {
      list = await botsState.refreshBots()
    } catch (error) {
      logRouteError(error)
      return 'failed'
    }
    if (!context.isCurrent() || !viewStillUnchanged(snapshot)) return 'stale'
    const record = readChatRecord(useAcpStore.getState(), sessionId)
    if (!record || record.archivedAt !== undefined || record.botSlug !== botSlug) {
      return 'ignored'
    }
    if (record.botSessionKind !== undefined && record.botSessionKind !== 'chat') {
      return 'ignored'
    }
    bot =
      list.find((item) => item.slug === botSlug) ??
      useBotWorkspaceStore.getState().bots.find((item) => item.slug === botSlug)
    if (!bot) return 'ignored'
  }
  if (!context.isCurrent()) return 'stale'
  const record = readChatRecord(useAcpStore.getState(), sessionId)
  if (
    !record ||
    record.archivedAt !== undefined ||
    record.botSlug !== botSlug ||
    (record.botSessionKind !== undefined && record.botSessionKind !== 'chat')
  ) {
    return 'ignored'
  }
  useBotWorkspaceStore.getState().openBotChat(bot, sessionId)
  return 'opened'
}

async function routeChatTarget(
  sessionId: string,
  context: RouteContext
): Promise<NotificationRouteOutcome> {
  const acp = useAcpStore.getState()
  const record = readChatRecord(acp, sessionId)
  if (!record || record.archivedAt !== undefined) return 'ignored'

  if (record.botSessionKind === 'group') {
    const refId = record.refId ?? ''
    const groupId = refId.startsWith('group:') ? refId.slice('group:'.length) : ''
    if (!groupId) return 'ignored'
    const groups = useBotGroupsStore.getState()
    const group =
      groups.groups.find((item) => item.id === groupId) ?? groups.homesByGroup[groupId]?.group
    if (!group || group.id !== groupId) return 'ignored'
    groups.enterGroupWorkspace(group)
    return 'opened'
  }
  if (record.botSessionKind !== undefined && record.botSessionKind !== 'chat') return 'ignored'
  if (record.botSlug) {
    return routeBotChatTarget(sessionId, record.botSlug, context)
  }

  const noProject = noProjectChatKind(acp, sessionId)
  if (noProject) {
    if (!context.isCurrent()) return 'stale'
    showNoProjectChat(sessionId, noProject, SOURCE)
    return 'opened'
  }

  const owner = sessionProjectId(acp, sessionId)
  if (!owner || !isSelectableProject(owner)) return 'ignored'

  const workspace = useWorkspaceStore.getState()
  const committed = parseWorkspaceTarget(workspace.activeProjectId)
  const inPlace =
    committed.kind === 'project' &&
    committed.projectId === owner &&
    useProjectStore.getState().activeProjectId === owner
  if (inPlace) {
    if (!context.isCurrent()) return 'stale'
    leaveQuickChatView(SOURCE)
    leaveBotWorkspace()
    useWorkspaceStore.getState().addAgentChatTab(sessionId)
    return 'opened'
  }

  if (!context.isCurrent()) return 'stale'
  const lifetime = useAgentChatLifetimeStore.getState()
  const previousFocus = lifetime.focusSessionByProject[owner] ?? null
  const alreadyRetained = lifetime.retainedByProject[owner]?.includes(sessionId) ?? false
  const focusChanged = previousFocus !== sessionId
  if (!alreadyRetained) lifetime.retainProjectChats(owner, [sessionId])
  if (focusChanged) lifetime.requestFocus(owner, sessionId)
  context.setCancel(() => {
    projectSwitch.cancelPending(owner)
  })
  let opened = false
  try {
    const outcome: SwitchOutcome = await openProjectThen(
      owner,
      () => {
        if (!context.isCurrent() || !projectChatStillOwnedBy(sessionId, owner)) return
        opened = true
        useWorkspaceStore.getState().addAgentChatTab(sessionId)
      },
      {
        isValid: () => context.isCurrent() && projectChatStillOwnedBy(sessionId, owner)
      }
    )
    if (!context.isCurrent()) return 'stale'
    if (opened) return 'switched-project'
    if (outcome === 'superseded' || outcome === 'cancelled') return 'stale'
    return 'ignored'
  } finally {
    if (!opened) {
      const currentLifetime = useAgentChatLifetimeStore.getState()
      if (focusChanged) {
        currentLifetime.cancelFocusRequest(owner, sessionId, previousFocus)
      }
      if (!alreadyRetained) {
        currentLifetime.unretainProjectChat(owner, sessionId)
      }
    }
  }
}

function terminalStillOwnedBy(terminalId: string, owner: string): boolean {
  const terminal = useTerminalStore.getState().terminals.find((item) => item.id === terminalId)
  return Boolean(
    terminal && terminal.projectId === owner && isSelectableProject(terminal.projectId)
  )
}

function activateTerminalNow(terminalId: string, owner: string, context: RouteContext): boolean {
  if (!context.isCurrent()) return false
  const terminal = useTerminalStore.getState().terminals.find((item) => item.id === terminalId)
  if (!terminal || !terminalStillOwnedBy(terminalId, owner)) {
    return false
  }
  const committed = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)
  if (committed.kind !== 'project' || committed.projectId !== owner) return false
  useTerminalStore.getState().selectTerminal(terminal.id)
  useTerminalStore.getState().setTerminalNeedsAttention(terminal.id, false)
  void focusNotificationWindow(context.isCurrent)
  return true
}

async function routeTerminalTarget(
  terminalId: string,
  context: RouteContext
): Promise<NotificationRouteOutcome> {
  const terminal = useTerminalStore.getState().terminals.find((item) => item.id === terminalId)
  if (!terminal) return 'ignored'
  const owner = terminal.projectId
  if (!isSelectableProject(owner)) return 'ignored'

  const committed = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)
  const inPlace =
    committed.kind === 'project' &&
    committed.projectId === owner &&
    useProjectStore.getState().activeProjectId === owner
  if (inPlace) {
    if (!context.isCurrent()) return 'stale'
    leaveQuickChatView(SOURCE)
    return activateTerminalNow(terminalId, owner, context) ? 'activated' : 'ignored'
  }

  if (!context.isCurrent()) return 'stale'
  context.setCancel(() => {
    projectSwitch.cancelPending(owner)
  })
  let activated = false
  const outcome: SwitchOutcome = await openProjectThen(
    owner,
    () => {
      activated = activateTerminalNow(terminalId, owner, context)
    },
    {
      isValid: () => context.isCurrent() && terminalStillOwnedBy(terminalId, owner)
    }
  )
  if (!context.isCurrent()) return 'stale'
  if (activated) return 'activated'
  if (outcome === 'superseded' || outcome === 'cancelled') return 'stale'
  return 'ignored'
}

/**
 * Create an isolated router instance. One instance owns one newest-click epoch
 * and dedupes repeats of the same target while that target is still in flight.
 */
export function createNotificationClickRouter(): NotificationClickRouter {
  let disposed = false
  let epoch = 0
  let pending: {
    key: string
    cancel: () => void
    promise: Promise<NotificationRouteOutcome>
  } | null = null

  const handle = (rawTarget: unknown): Promise<NotificationRouteOutcome> => {
    if (disposed) return Promise.resolve('ignored')
    const target: NotificationTarget | null = parseNotificationTarget(rawTarget)
    if (!target) return Promise.resolve('ignored')
    const key = notificationTargetKey(target)
    if (pending?.key === key) return pending.promise

    if (pending) {
      const previous = pending
      pending = null
      epoch += 1
      try {
        previous.cancel()
      } catch (error) {
        logRouteError(error)
      }
    }
    const token = ++epoch
    const isCurrent = (): boolean => !disposed && token === epoch
    let cancel: () => void = () => {}
    const context: RouteContext = {
      isCurrent,
      setCancel: (nextCancel) => {
        cancel = nextCancel
      }
    }
    let promise: Promise<NotificationRouteOutcome>
    try {
      promise =
        target.kind === 'chat'
          ? routeChatTarget(target.sessionId, context)
          : routeTerminalTarget(target.terminalId, context)
    } catch (error) {
      logRouteError(error)
      promise = Promise.resolve('failed')
    }
    promise = promise.catch((error: unknown) => {
      logRouteError(error)
      return 'failed' as const
    })
    const entry = {
      key,
      cancel: () => cancel(),
      promise
    }
    pending = entry
    void promise.finally(() => {
      if (pending === entry) pending = null
    })
    return promise
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    epoch += 1
    const current = pending
    pending = null
    if (!current) return
    try {
      current.cancel()
    } catch (error) {
      logRouteError(error)
    }
  }

  return { handle, dispose }
}
