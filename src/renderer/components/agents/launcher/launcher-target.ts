import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import { useEffect, useMemo, useRef } from 'react'
import {
  type BotPlacement,
  type BotPlacementSession,
  type BotProjectChoice,
  resolveBotPlacement
} from '@/lib/bot-placement'
import { botWorkspaceId } from '@/lib/bot-workspace'
import type { EngineBinding, PermissionBias } from '@/lib/bots-api'
import type { InitialRouteDecision } from '@/lib/model-pools-api'
import { leaveQuickChatView } from '@/lib/no-project-chat'
import { normalizePath } from '@/lib/working-copy'
import { getDefaultCwdForProject, getProjectRootPath } from '@/lib/worktree-context'
import { QUICK_CHAT_AGENT_CWD } from '@/stores/acp-reuse-keys'
import { useAcpStore } from '@/stores/acp-store'
import { useBotProjectMemoryStore } from '@/stores/bot-project-memory-store'
import {
  invalidateAllPathAvailability,
  probePathAvailability,
  usePathAvailabilityStore
} from '@/stores/project-path-availability-store'
import { useActiveProject, useProjectStore } from '@/stores/project-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { findPaneById, useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import type { LaunchSurface } from './launch-chat'

/** The bot whose workspace hosts the launcher, with its persisted binding. */
export interface LauncherTargetBot {
  slug: string
  name: string
  folderPath: string
  /** The Bot's configured default project folder path (single `defaultWorkingDir`). */
  defaultWorkingDir?: string | null
  /** Real session working copy a new Bot draft was opened from. */
  seedSession?: BotPlacementSession | null
  /** True when the bot has no home chat yet, so this first send becomes it. */
  home: boolean
  /** Pending home launch transaction id (placeholder/real correlation). */
  homeTxn?: string
  binding: EngineBinding
  permissionBias: PermissionBias
}

/**
 * Where an agent launcher sits and what its chat belongs to: a pane of the
 * active project (empty pane or the New chat overlay), the quick chat view
 * (a quick chat has no project; the host owns its folder), or a Bot workspace
 * pane (the chat runs as that bot, in its resolved project/worktree or the
 * Bot's own folder).
 */
export type LauncherTarget =
  | { kind: 'pane'; paneId: string }
  | { kind: 'quick' }
  | ({ kind: 'bot'; paneId: string } & LauncherTargetBot)

export const QUICK_LAUNCHER_TARGET: LauncherTarget = { kind: 'quick' }

/** Route fields a custom-pool bot's warm prepare must use (same decision as launch). */
export interface LauncherWarmRoute {
  accountKey?: string | null
  initialRoute?: InitialRouteDecision
}

/** Everything the launcher reads from its target, resolved in one place. */
export interface LauncherPlace {
  /** Stable key of this launcher (the model selector's draft key). */
  key: string
  /** The pane the launcher sits in; absent for a quick chat. */
  paneId: string | undefined
  /** The project the chat belongs to: the active one (`''` when none), `__unassigned__` for a quick chat. */
  projectId: string
  /** The project shown for the workspace chip and the hero; `null` for a quick chat. */
  project: Project | null
  /** The project folder: mentions, the warm pool. Absent for a quick chat. */
  projectRoot: string | undefined
  /** Where project skills live; absent for a quick chat (global skills only). */
  skillsRoot: string | undefined
  /**
   * The cwd the chat starts with; `null` when it cannot start (no active
   * project). Empty for a quick chat: the host picks its folder.
   */
  launchCwd: string | null
  /** A quick chat: no project, no workspace chip, the hero names no folder. */
  quick: boolean
  /** Present when the launcher is the welcome surface of a Bot workspace. */
  bot?: LauncherTargetBot
  /** The Bot placement decision (project/worktree/Bot root + its source). */
  botPlacement?: BotPlacement
  /**
   * The cwd and project the agent process runs under (its reuse key): sign-in
   * reads the live agent's auth methods there.
   */
  agentScope: { cwd: string | undefined; projectId: string | null }
  /** Where `launchChat` opens the chat. */
  surface: LaunchSurface
  /** Where the launch morph looks for the new chat's composer. */
  chatHostSelector: string
  /** Close the launcher with no launch (Escape). */
  dismiss: () => void
  /**
   * Warm the picked agent so Send pays less: a pane retargets the warm pool
   * (a prepared session), a quick chat prepares its quick draft session so the
   * real model list is available before Send.
   * `null` when nothing can be warmed (no active project for a pane).
   */
  warm: ((configId: string, route?: LauncherWarmRoute) => void) | null
}

/** The {@link LauncherPlace} of `target`. */
export function useLauncherPlace(
  target: LauncherTarget,
  botChoice?: BotProjectChoice | null
): LauncherPlace {
  const bot = target.kind === 'bot' ? target : null
  const botSlug = bot?.slug
  const botName = bot?.name
  const botFolderPath = bot?.folderPath
  const botDefaultWorkingDir = bot?.defaultWorkingDir
  const botSeedSession = bot?.seedSession ?? null
  const botHome = bot?.home
  const botHomeTxn = bot?.homeTxn
  const botBinding = bot?.binding
  const botPermissionBias = bot?.permissionBias
  const paneId = target.kind === 'pane' || target.kind === 'bot' ? target.paneId : undefined

  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const activeProject = useActiveProject() ?? null
  const projects = useProjectStore((s) => s.projects)
  const worktreePicks = useShellLayoutStore((s) => s.worktreePickByProject)
  const lastProject = useBotProjectMemoryStore((s) =>
    botSlug ? s.lastProjectByBot[botSlug] : undefined
  )
  const pathStatuses = usePathAvailabilityStore((s) => s.statusByPath)

  // The active chat tab of this pane, when it belongs to the same Bot, is the
  // session's real working copy: it outranks the configured default and the
  // remembered last project.
  const activeSessionId = useWorkspaceStore((s) => {
    if (!botSlug || paneId === undefined) return null
    const node = findPaneById(s.root, paneId)
    if (node?.type !== 'leaf') return null
    const tab = node.tabs.find((candidate) => candidate.id === node.activeTabId)
    return tab?.type === 'agent-chat' ? tab.sessionId : null
  })
  const activeBotSession = useAcpStore((s) => {
    if (!activeSessionId) return null
    return (
      s.sessions[activeSessionId] ??
      s.sessionIndex.find((entry) => entry.id === activeSessionId) ??
      null
    )
  })

  const sessionForPlacement = useMemo((): BotPlacementSession | null => {
    if (activeBotSession && activeBotSession.botSlug === botSlug) return activeBotSession
    if (botSeedSession && botSlug) return { ...botSeedSession, botSlug }
    return activeBotSession ?? null
  }, [activeBotSession, botSeedSession, botSlug])

  const botPlacement = useMemo((): BotPlacement | null => {
    if (
      !botSlug ||
      !botName ||
      botFolderPath === undefined ||
      !botBinding ||
      paneId === undefined
    ) {
      return null
    }
    return resolveBotPlacement({
      bot: {
        slug: botSlug,
        name: botName,
        folderPath: botFolderPath,
        defaultWorkingDir: botDefaultWorkingDir ?? null
      },
      projects,
      worktreePicks,
      lastProject: lastProject ?? null,
      session: sessionForPlacement,
      explicit: botChoice ?? null,
      isPathAvailable: (path) => pathStatuses[normalizePath(path)] !== 'missing'
    })
  }, [
    botSlug,
    botName,
    botFolderPath,
    botDefaultWorkingDir,
    botBinding,
    paneId,
    projects,
    worktreePicks,
    lastProject,
    sessionForPlacement,
    botChoice,
    pathStatuses
  ])

  // Re-probe every candidate whenever the launcher opens for a (new) pane/bot
  // so a cached available/missing verdict never hides a folder that was later
  // deleted, recreated, or whose permission was restored.
  const launcherOpenKey = `${botSlug ?? ''}\u0000${paneId ?? ''}`
  useEffect(() => {
    if (!launcherOpenKey || !botSlug) return
    invalidateAllPathAvailability()
  }, [launcherOpenKey, botSlug])

  // A project/worktree directory change invalidates cached verdicts for the
  // original candidates and lets the resolver re-evaluate the full priority.
  const candidateSignature = useMemo(() => {
    const projectParts = projects
      .map((project) => {
        const worktrees = (project.worktrees ?? [])
          .map((worktree) => `${worktree.id}:${worktree.path}`)
          .join(',')
        return `${project.id}:${project.path ?? ''}:[${worktrees}]`
      })
      .sort()
      .join('|')
    const picks = Object.entries(worktreePicks ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([projectId, path]) => `${projectId}:${path ?? ''}`)
      .join(',')
    return [
      botDefaultWorkingDir ?? '',
      lastProject?.projectId ?? '',
      lastProject?.path ?? '',
      projectParts,
      picks
    ].join('\n')
  }, [projects, worktreePicks, botDefaultWorkingDir, lastProject])
  const candidateSignatureRef = useRef<string | null>(null)
  useEffect(() => {
    if (candidateSignatureRef.current === null) {
      candidateSignatureRef.current = candidateSignature
      return
    }
    if (candidateSignatureRef.current === candidateSignature) return
    candidateSignatureRef.current = candidateSignature
    invalidateAllPathAvailability()
  }, [candidateSignature])

  // An explicit project selection always re-checks that folder first.
  const explicitProjectPath =
    botChoice?.kind === 'project'
      ? (projects.find((project) => project.id === botChoice.projectId)?.path?.trim() ?? '')
      : ''
  const explicitChoiceRef = useRef<string | null>(null)
  useEffect(() => {
    if (botChoice?.kind !== 'project') {
      explicitChoiceRef.current = null
      return
    }
    const key = `${botChoice.projectId}\u0000${explicitProjectPath}`
    if (explicitChoiceRef.current === key) return
    explicitChoiceRef.current = key
    if (explicitProjectPath) probePathAvailability(explicitProjectPath, { force: true })
  }, [botChoice, explicitProjectPath])

  // Confirm the chosen directory still exists. A missing path is remembered in
  // the availability store and the resolver re-runs to the next priority; a
  // permission/transient failure stays retryable.
  useEffect(() => {
    if (!botPlacement || !botSlug || !botFolderPath) return
    const botRootKey = normalizePath(botFolderPath)
    for (const path of [botPlacement.launchCwd, botPlacement.projectRoot]) {
      const key = normalizePath(path)
      if (!key || key === botRootKey) continue
      if (pathStatuses[key]) continue
      probePathAvailability(path)
    }
  }, [botPlacement, botSlug, botFolderPath, pathStatuses])

  // The folders are read per render: a project's path can change while the
  // launcher is shown, and a project picked before it is listed has none yet.
  // The rest (and the callbacks effects depend on) stays stable while the
  // pane, the project and its folders do.
  const projectRoot =
    paneId !== undefined && !bot && activeProjectId
      ? getDefaultCwdForProject(activeProjectId)
      : undefined
  const skillsRoot =
    paneId !== undefined && !bot && activeProjectId
      ? getProjectRootPath(activeProjectId)
      : undefined
  const placementProjectId = botPlacement?.projectId ?? ''
  const placementProjectRoot = botPlacement?.projectRoot ?? ''
  const placementLaunchCwd = botPlacement?.launchCwd || botFolderPath || ''
  const place = useMemo((): Omit<LauncherPlace, 'project'> => {
    if (paneId === undefined) {
      return {
        key: 'quick',
        paneId: undefined,
        projectId: UNASSIGNED_PROJECT_ID,
        projectRoot: undefined,
        skillsRoot: undefined,
        launchCwd: '',
        quick: true,
        agentScope: { cwd: QUICK_CHAT_AGENT_CWD, projectId: null },
        surface: { kind: 'quick' },
        chatHostSelector: '[data-testid="quick-chat-main"]',
        dismiss: () => leaveQuickChatView('agentLauncher.dismiss'),
        warm: (configId) => {
          const store = useAcpStore.getState()
          store.setSelectedAgentConfigId(configId)
          // A quick chat's draft is a real host quick session (no project) so
          // the selector shows the model list the agent reports before Send.
          store.prepareChat(configId, QUICK_CHAT_AGENT_CWD, undefined, '', {
            silent: true,
            quick: true
          })
        }
      }
    }
    if (
      botSlug &&
      botName !== undefined &&
      botFolderPath !== undefined &&
      botBinding &&
      botPlacement
    ) {
      // A bot chat runs as the bot in its resolved placement: the session's
      // real working copy, the Bot's default project, its last used project or
      // the Bot's own folder. Its warm-pool key still carries the bot slug so
      // it can never be claimed by another bot or a plain project chat.
      return {
        key: `bot:${botSlug}:${paneId}`,
        paneId,
        projectId: placementProjectId,
        projectRoot: placementProjectRoot,
        skillsRoot: placementProjectRoot,
        launchCwd: placementLaunchCwd,
        quick: false,
        bot: {
          slug: botSlug,
          name: botName,
          folderPath: botFolderPath,
          defaultWorkingDir: botDefaultWorkingDir ?? null,
          home: botHome === true,
          ...(botHome === true && botHomeTxn ? { homeTxn: botHomeTxn } : {}),
          binding: botBinding,
          permissionBias: botPermissionBias ?? 'same-as-chat'
        },
        botPlacement,
        agentScope: {
          cwd: placementLaunchCwd || undefined,
          projectId: placementProjectId || null
        },
        surface: { kind: 'pane', paneId },
        chatHostSelector: '[data-pane-content]',
        dismiss: () => useWorkspaceStore.getState().hideAgentLauncher(),
        warm: (configId, route) => {
          // A bot chat runs as the bot in its own managed folder with its own
          // warm-pool key (`::bot:<slug>`), so a prepared session can never be
          // claimed by another bot or a plain project chat. The bot's explicit
          // permission policy is part of the prepared launch identity.
          const store = useAcpStore.getState()
          const explicitBias =
            botPermissionBias && botPermissionBias !== 'same-as-chat'
              ? botPermissionBias
              : undefined
          store.prepareChat(configId, placementProjectRoot, undefined, placementProjectId, {
            silent: true,
            botSlug,
            botHome: botHome === true,
            ...(botHomeTxn ? { botHomeTxn } : {}),
            ...(route?.accountKey ? { accountKey: route.accountKey } : {}),
            ...(route?.initialRoute ? { initialRoute: route.initialRoute } : {}),
            ...(explicitBias ? { botPermissionBias: explicitBias } : {})
          })
        }
      }
    }
    return {
      key: paneId,
      paneId,
      projectId: activeProjectId,
      projectRoot,
      skillsRoot,
      launchCwd: activeProjectId && projectRoot ? projectRoot : null,
      quick: false,
      agentScope: { cwd: projectRoot, projectId: activeProjectId || null },
      surface: { kind: 'pane', paneId },
      chatHostSelector: '[data-pane-content]',
      dismiss: () => useWorkspaceStore.getState().hideAgentLauncher(),
      warm:
        activeProjectId && projectRoot
          ? (configId) => {
              // Retarget the app-level warm pool to this agent+cwd: drains
              // stale pooled sessions for other agents (same cwd) and seeds a
              // warm session for this one. The pool owns the session
              // lifecycle, so a warm session stays ready for the next chat.
              const store = useAcpStore.getState()
              store.setSelectedAgentConfigId(configId)
              store.retargetWarmPool(configId, projectRoot, activeProjectId)
            }
          : null
    }
  }, [
    paneId,
    activeProjectId,
    projectRoot,
    skillsRoot,
    botSlug,
    botName,
    botFolderPath,
    botDefaultWorkingDir,
    botHome,
    botHomeTxn,
    botBinding,
    botPermissionBias,
    botPlacement,
    placementProjectId,
    placementProjectRoot,
    placementLaunchCwd
  ])
  const botVirtualProject = useMemo((): Project | null => {
    if (!botSlug || botName === undefined || botFolderPath === undefined) return null
    return {
      id: botWorkspaceId(botSlug),
      name: botName,
      path: botFolderPath,
      color: 'blue',
      isGitRepo: false
    }
  }, [botSlug, botName, botFolderPath])
  const placementProject = botPlacement?.project ?? null
  return {
    ...place,
    project:
      paneId === undefined
        ? null
        : ((bot ? (placementProject ?? botVirtualProject) : activeProject) ?? null)
  }
}
