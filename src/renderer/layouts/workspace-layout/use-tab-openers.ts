import type { ShellInfo } from '@shared/types/ipc.types'
import { useCallback, useEffect } from 'react'
import type { NavigateFunction } from 'react-router-dom'
import { toast } from 'sonner'
import { openNewChatOnWorkspace } from '@/components/shell/use-new-chat'
import { WORKTREE_EVENTS } from '@/hooks/use-worktree-shortcuts'
import { getActiveWorkingCopy, reportUnresolvedWorkingCopy } from '@/lib/active-working-copy'
import { launchAgentInPane } from '@/lib/agent-launch'
import { BUILT_IN_AGENTS } from '@/lib/agents/agent-registry'
import { newUserBrowserTabId } from '@/lib/browser-api'
import { t } from '@/lib/i18n/translator'
import { logFrontendError } from '@/lib/log-api'
import { leaveQuickChatView } from '@/lib/no-project-chat'
import { openProjectCanvas } from '@/lib/open-project-canvas'
import { committedPaneProject } from '@/lib/pane-target'
import { openTerminalFromProfile, spawnTerminalInPane } from '@/lib/terminal-spawn'
import { workspaceContextKey } from '@/lib/workspace-context'
import { useWorkspaceContext } from '@/lib/workspace-context-store'
import {
  parseWorkspaceTarget,
  projectTargetId,
  resolveWorkspaceCapabilities,
  workspaceTargetId
} from '@/lib/workspace-target'
import { getDefaultCwdForProject } from '@/lib/worktree-context'
import { useDefaultShell } from '@/stores/app-settings-store'
import { useBrowserSessionStore } from '@/stores/browser-session-store'
import { useGitSheetStore } from '@/stores/git-sheet-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import type { TerminalProfile } from '@/types/settings'

/** Log source: a project tab opener closed the quick chat view. */
const SOURCE = 'tab-openers'

interface UseTabOpenersOptions {
  activeProject: Project | undefined
  activeProjectId: string
  pathname: string
  navigate: NavigateFunction
  setIsCommandPaletteOpen: (open: boolean) => void
  gitSheetOpen: boolean
  gitSheetProjectId: string | null
  closeGitSheet: () => void
}

/**
 * The cwd a new terminal / git tab opens at: the active working copy (active
 * tab, else the switcher pick, else the project folder), or `null` after a
 * toast when it is unresolved (a worktree no longer listed). Unresolved never
 * falls back to the project folder; it triggers one worktree reconcile.
 */
function resolveWorkingCopyCwd(projectId: string, action: string): string | null {
  const wc = getActiveWorkingCopy(projectId)
  if (wc?.state === 'unresolved') {
    reportUnresolvedWorkingCopy(projectId, wc)
    toast.error('This worktree is no longer available', {
      description: `${action} is blocked while Trellis refreshes the worktree list.`
    })
    return null
  }
  return wc?.path ?? getDefaultCwdForProject(projectId)
}

/** Handlers that open terminals, agents, browser/git/canvas tabs, plus the git-sheet close effects. */
export function useTabOpeners({
  activeProject,
  activeProjectId,
  pathname,
  navigate,
  setIsCommandPaletteOpen,
  gitSheetOpen,
  gitSheetProjectId,
  closeGitSheet
}: UseTabOpenersOptions) {
  const appDefaultShell = useDefaultShell()
  const workspaceTarget = parseWorkspaceTarget(activeProjectId)
  const capabilities = resolveWorkspaceCapabilities(workspaceTarget, {
    project: activeProject
  })
  const context = useWorkspaceContext(workspaceTarget, activeProject ?? null)
  const contextKey = workspaceContextKey(context)
  const workspaceTargetKey = workspaceTargetId(workspaceTarget)

  // The palette command resolves the project's `.figcraft` document (first
  // one in the project root, via the pure pickCanvasDoc helper) and opens it
  // as the singleton canvas tab. The palette hides the command on the mobile
  // shell; the canvas facade gates direct calls with a typed
  // UNSUPPORTED_SURFACE failure.
  const handleOpenCanvas = useCallback(() => {
    setIsCommandPaletteOpen(false)
    if (!activeProjectId) return
    const projectId = projectTargetId(activeProjectId)
    if (!projectId) {
      // Bot/group virtual workspaces have no registered project canvas root.
      toast.error(t('Open a project first'))
      return
    }
    leaveQuickChatView(SOURCE)
    const projectPath = activeProject?.path
    if (!projectPath) {
      toast.error('The active project has no root folder to search for a .figcraft document.')
      return
    }
    void openProjectCanvas(projectId, projectPath)
  }, [activeProjectId, activeProject?.path, setIsCommandPaletteOpen])

  // Terminal creation callbacks - defined before keyboard shortcut useEffect
  const handleCreateTerminalInPane = useCallback(
    async (paneId: string, shellName?: string, explicitCwd?: string) => {
      const cwd =
        explicitCwd ??
        (capabilities.persistEditorState
          ? resolveWorkingCopyCwd(activeProjectId, 'Opening a terminal')
          : capabilities.cwd)
      if (!cwd) return

      const result = await spawnTerminalInPane(paneId, activeProjectId, cwd, {
        shell: shellName || activeProject?.defaultShell || appDefaultShell || undefined,
        envVars: activeProject?.envVars
      })
      if (!result.success) {
        toast.error(result.error || 'Failed to create terminal')
      }
    },
    [
      activeProject?.defaultShell,
      activeProject?.envVars,
      activeProjectId,
      appDefaultShell,
      capabilities.cwd,
      capabilities.persistEditorState
    ]
  )

  // ADR-004.5: command-bar "Launch Agent" entry. Launches the default agent's
  // TUI in the active pane with no seed prompt so the user composes inside the
  // agent UI; the empty-pane launcher offers the full prompt+picker flow.
  const handleLaunchAgent = useCallback(async () => {
    const paneId = useWorkspaceStore.getState().activePaneId
    if (!paneId || !activeProjectId) return
    // During a slow project switch the visible pane still belongs to the
    // previous project: spawning an agent for the selected project would land
    // in a pane that no longer shows it. Wait for the committed workspace.
    if (committedPaneProject(paneId) !== workspaceTargetKey) {
      void logFrontendError({
        level: 'info',
        source: SOURCE,
        message: `Launch Agent skipped in pane ${paneId}: project ${activeProjectId} is not on screen yet`
      })
      toast.info('The project is still opening. Try again in a moment.')
      return
    }
    leaveQuickChatView(SOURCE)
    const cwd = capabilities.persistEditorState
      ? resolveWorkingCopyCwd(activeProjectId, 'Launching an agent')
      : capabilities.cwd
    if (!cwd) return
    const result = await launchAgentInPane(
      paneId,
      activeProjectId,
      cwd,
      BUILT_IN_AGENTS[0],
      undefined,
      {
        envVars: activeProject?.envVars
      }
    )
    if (!result.success) {
      toast.error(result.error || 'Failed to launch agent')
    }
  }, [
    activeProjectId,
    activeProject?.envVars,
    capabilities.cwd,
    capabilities.persistEditorState,
    workspaceTargetKey
  ])

  const handleAddTerminal = useCallback(
    (paneId: string | undefined, shell?: ShellInfo) => {
      const targetPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (!targetPaneId) return
      // During a slow project switch the visible pane still belongs to the
      // previous project: a terminal spawned for the selected project would
      // land in a pane that filters it out. Wait for the switch instead.
      if (committedPaneProject(targetPaneId) !== workspaceTargetKey) {
        void logFrontendError({
          level: 'info',
          source: SOURCE,
          message: `New terminal skipped in pane ${targetPaneId}: project ${activeProjectId} is not on screen yet`
        })
        toast.info('The project is still opening. Try again in a moment.')
        return
      }
      leaveQuickChatView(SOURCE)
      if (shell) {
        handleCreateTerminalInPane(targetPaneId, shell.path)
      } else {
        handleCreateTerminalInPane(targetPaneId)
      }
    },
    [handleCreateTerminalInPane, workspaceTargetKey, activeProjectId]
  )

  const handleOpenTerminalProfile = useCallback(
    async (profile: TerminalProfile) => {
      if (!activeProjectId) return
      leaveQuickChatView(SOURCE)
      const cwd =
        profile.cwd ||
        (capabilities.persistEditorState
          ? resolveWorkingCopyCwd(activeProjectId, 'Opening a terminal')
          : capabilities.cwd)
      if (!cwd) return
      const outcome = await openTerminalFromProfile(activeProjectId, profile, {
        cwd,
        shell: activeProject?.defaultShell || appDefaultShell || undefined
      })
      if (outcome.status === 'no-pane') {
        toast.error('No active pane', {
          description: 'Cannot open terminal without an active workspace pane.'
        })
      } else if (outcome.status === 'spawn-failed') {
        toast.error(`Could not open ${profile.name}`, { description: outcome.error })
      }
    },
    [
      activeProjectId,
      activeProject?.defaultShell,
      appDefaultShell,
      capabilities.cwd,
      capabilities.persistEditorState
    ]
  )

  const handleNewBrowserTab = useCallback((paneId?: string) => {
    const resolvedPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
    if (resolvedPaneId) {
      leaveQuickChatView(SOURCE)
      const browserTabId = newUserBrowserTabId()
      useBrowserSessionStore.getState().createTab(browserTabId)
      useWorkspaceStore.getState().addBrowserTab(browserTabId, resolvedPaneId)
    }
  }, [])

  // New chat (menus, the phone header and drawer). No project opens a quick chat.
  const handleOpenAgentChat = useCallback(
    () => openNewChatOnWorkspace(pathname, navigate, 'menu'),
    [pathname, navigate]
  )

  const handleAddGitTab = useCallback(
    (paneId?: string) => {
      const resolvedPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (!resolvedPaneId) return
      // During a slow switch the visible pane still belongs to the previous
      // workspace: never open a Git tab against its cwd in the old tree.
      if (committedPaneProject(resolvedPaneId) !== workspaceTargetKey) {
        void logFrontendError({
          level: 'info',
          source: SOURCE,
          message: `Git tab skipped in pane ${resolvedPaneId}: project ${activeProjectId} is not on screen yet`
        })
        return
      }
      if (context.state === 'unresolved') {
        reportUnresolvedWorkingCopy(context.projectId ?? '', context.workingCopy)
        toast.error('This worktree is no longer available', {
          description: 'Opening Git is blocked while Trellis refreshes the worktree list.'
        })
        return
      }
      if (context.state !== 'resolved' || !context.canViewChanges || !context.directory) {
        return
      }
      leaveQuickChatView(SOURCE)
      // Reuse-by-(type, cwd): activating the existing tab instead of
      // minting `git-${randomUUID()}` per click (QA: 4 clicks → 4 tabs).
      useWorkspaceStore.getState().addGitTab(context.directory, resolvedPaneId)
    },
    [
      activeProjectId,
      context.canViewChanges,
      context.directory,
      context.state,
      context.projectId,
      context.workingCopy,
      workspaceTargetKey
    ]
  )

  // Ctrl+Shift+Alt+T: open a default-shell terminal in the active pane at the
  // active working copy. It never writes the switcher pick.
  useEffect(() => {
    if (!activeProjectId) return
    const onOpenTerminal = (event: Event): void => {
      const detail = (event as CustomEvent<{ projectId?: string } | undefined>).detail
      if (detail?.projectId && detail.projectId !== activeProjectId) return
      const cwd = resolveWorkingCopyCwd(activeProjectId, 'Opening a terminal')
      if (!cwd) return
      const paneId = useWorkspaceStore.getState().activePaneId
      if (!paneId) {
        toast.error('No active pane', {
          description: 'Cannot open terminal without an active workspace pane.'
        })
        return
      }
      // Same path as the New terminal action: project/app default shell + env.
      leaveQuickChatView(SOURCE)
      void handleCreateTerminalInPane(paneId, undefined, cwd)
    }
    window.addEventListener(WORKTREE_EVENTS.OPEN_TERMINAL, onOpenTerminal)
    return () => window.removeEventListener(WORKTREE_EVENTS.OPEN_TERMINAL, onOpenTerminal)
  }, [activeProjectId, handleCreateTerminalInPane])

  // Close the mobile Git Changes sheet if the resolved workspace context
  // changes from the one it opened on (its cwd is a snapshot), loses its
  // associated project/worktree, or the component unmounts; a remount starts
  // cold like the old local state did.
  useEffect(() => {
    if (!gitSheetOpen) return
    const sheet = useGitSheetStore.getState()
    const moved = Boolean(gitSheetProjectId && context.projectId !== gitSheetProjectId)
    const contextMoved = Boolean(sheet.contextKey && sheet.contextKey !== contextKey)
    const lostContext = !context.canViewChanges || !context.directory
    if (moved || contextMoved || lostContext) closeGitSheet()
  }, [
    gitSheetOpen,
    gitSheetProjectId,
    contextKey,
    context.projectId,
    context.canViewChanges,
    context.directory,
    closeGitSheet
  ])
  useEffect(() => () => closeGitSheet(), [closeGitSheet])

  const handleAddGitHistoryTab = useCallback(
    (paneId?: string) => {
      const resolvedPaneId = paneId ?? useWorkspaceStore.getState().activePaneId
      if (!resolvedPaneId) return
      if (committedPaneProject(resolvedPaneId) !== workspaceTargetKey) {
        void logFrontendError({
          level: 'info',
          source: SOURCE,
          message: `Git History tab skipped in pane ${resolvedPaneId}: project ${activeProjectId} is not on screen yet`
        })
        return
      }
      if (context.state === 'unresolved' && workspaceTarget.kind !== 'project') {
        // A Bot/group History tab is only allowed while its associated
        // project/worktree context still resolves. Ordinary project targets
        // keep the legacy project-root History behavior below.
        reportUnresolvedWorkingCopy(context.projectId ?? '', context.workingCopy)
        toast.error('This worktree is no longer available', {
          description: 'Opening History is blocked while Trellis refreshes the worktree list.'
        })
        return
      }
      if (context.project?.isGitRepo === false) return
      // History follows the current job working copy (the active worktree for
      // a worktree session), never a hardcoded project root. Only an
      // unresolved ordinary project target keeps the legacy project folder.
      const root =
        context.state === 'resolved'
          ? (context.directory ?? '').trim()
          : workspaceTarget.kind === 'project'
            ? (context.project?.path?.trim() ?? '')
            : ''
      if (!root) return
      leaveQuickChatView(SOURCE)
      // Reuse-by-(type, cwd): repeated opens activate the existing
      // git-history tab for this working copy instead of stacking duplicates.
      useWorkspaceStore.getState().addGitHistoryTab(root, resolvedPaneId)
    },
    [
      activeProjectId,
      context.directory,
      context.project?.isGitRepo,
      context.project?.path,
      context.projectId,
      context.state,
      context.workingCopy,
      workspaceTarget.kind,
      workspaceTargetKey
    ]
  )

  return {
    handleOpenCanvas,
    handleCreateTerminalInPane,
    handleLaunchAgent,
    handleAddTerminal,
    handleOpenTerminalProfile,
    handleNewBrowserTab,
    handleOpenAgentChat,
    handleAddGitTab,
    handleAddGitHistoryTab
  }
}
