import type { ShellInfo } from '@shared/types/ipc.types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { CanvasMountLayer } from '@/components/canvas/CanvasMountLayer'
import { Onboarding } from '@/components/onboarding/Onboarding'
import { useOnboardingGate } from '@/components/onboarding/onboarding-gate'
import { ShellFrame } from '@/components/shell/ShellFrame'
import { WebTokenGateScreen } from '@/components/WebTokenGateScreen'
import { type NewTabActions, NewTabActionsProvider } from '@/components/workspace/new-tab-actions'
import { useEditorPersistence } from '@/hooks/use-editor-persistence'
import { useFileWatcher } from '@/hooks/use-file-watcher'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { useProjectSwitch } from '@/hooks/use-project-switch'
import { useQuickChatRouteSync } from '@/hooks/use-quick-chat-route-sync'
import { useShellUnreadTracker } from '@/hooks/use-shell-unread-tracker'
import { useWorktreeShortcuts } from '@/hooks/use-worktree-shortcuts'
import { useWorkspaceOverlayBackStack } from '@/layouts/use-workspace-overlay-back-stack'
import { MobileWorkspaceShell } from '@/layouts/workspace-layout/MobileWorkspaceShell'
import { useAppClose } from '@/layouts/workspace-layout/use-app-close'
import { useBulkTabClose } from '@/layouts/workspace-layout/use-bulk-tab-close'
import { useCloseActiveTab } from '@/layouts/workspace-layout/use-close-active-tab'
import { useCommandPaletteData } from '@/layouts/workspace-layout/use-command-palette-data'
import { useEditorTabClose } from '@/layouts/workspace-layout/use-editor-tab-close'
import { useOverlayActions } from '@/layouts/workspace-layout/use-overlay-actions'
import { useProjectRootWatch } from '@/layouts/workspace-layout/use-project-root-watch'
import { useShortcutLabels } from '@/layouts/workspace-layout/use-shortcut-labels'
import { useSSHWorkspace } from '@/layouts/workspace-layout/use-ssh-workspace'
import { useTabOpeners } from '@/layouts/workspace-layout/use-tab-openers'
import { useTerminalClose } from '@/layouts/workspace-layout/use-terminal-close'
import { useTerminalTabSync } from '@/layouts/workspace-layout/use-terminal-tab-sync'
import { useWorkspaceBoot } from '@/layouts/workspace-layout/use-workspace-boot'
import { useWorkspaceKeyboard } from '@/layouts/workspace-layout/use-workspace-keyboard'
import { WorkspaceLoadingScreen } from '@/layouts/workspace-layout/WorkspaceLoadingScreen'
import { WorkspaceMain } from '@/layouts/workspace-layout/WorkspaceMain'
import { WorkspaceModals } from '@/layouts/workspace-layout/WorkspaceModals'
import { acpApi } from '@/lib/acp-api'
import { leaveBotWorkspace } from '@/lib/bot-workspace-exit'
import { startCanvasGateway } from '@/lib/canvas-gateway'
import { useWebAuthGate } from '@/lib/web-auth-gate'
import { useWorkspaceContext } from '@/lib/workspace-context-store'
import { isWorkspaceRoutePath } from '@/lib/workspace-route'
import {
  botToVirtualProject,
  groupToVirtualProject,
  groupWorkspaceId,
  projectTargetId,
  workspaceTargetId
} from '@/lib/workspace-target'
import { isLaunchPlaceholderSessionId } from '@/stores/acp-store/live-turn'
import { useActiveGroupId, useBotGroupsStore } from '@/stores/bot-groups-store'
import { useActiveBot, useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useGitSheetStore } from '@/stores/git-sheet-store'
import {
  useActiveProject,
  useActiveProjectId,
  useProjectActions,
  useProjects,
  useProjectsLoaded
} from '@/stores/project-store'
import { useSettingsModalStore, useSettingsModalView } from '@/stores/settings-modal-store'
import { useTerminals } from '@/stores/terminal-store'
import { useActiveTab, useWorkspaceStore } from '@/stores/workspace-store'

export default function WorkspaceLayout(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  const [isNewProjectModalOpen, setIsNewProjectModalOpen] = useState(false)

  // Agent chat entry point (moved from the pane tab bar to the Activity Rail).
  // The dialogs are owned here so the rail button can open them globally; the

  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false)
  const [isShortcutMenuOpen, setIsShortcutMenuOpen] = useState(false)
  const [isCreateSnapshotModalOpen, setIsCreateSnapshotModalOpen] = useState(false)
  const [isCommandHistoryOpen, setIsCommandHistoryOpen] = useState(false)
  // Mobile-only full-width Sheet rendering GitPanel (single-column mobile
  // branch). Open state + snapshotted cwd live in a store so the chat
  // status pill can open it too.
  const { open: gitSheetOpen, cwd: gitSheetCwd, projectId: gitSheetProjectId } = useGitSheetStore()
  const { openGitSheet, closeGitSheet } = useGitSheetStore.getState()

  const isLoaded = useProjectsLoaded()

  const webAuthGate = useWebAuthGate()
  const onboarding = useOnboardingGate()

  const projects = useProjects()
  const activeProject = useActiveProject()
  const activeProjectId = useActiveProjectId()
  const activeBot = useActiveBot()
  const activeGroupId = useActiveGroupId()
  const activeGroup = useBotGroupsStore((state) =>
    activeGroupId ? state.groups.find((group) => group.id === activeGroupId) : undefined
  )
  const selectedGroupProjectId = useBotGroupsStore((state) =>
    activeGroupId ? state.selectedProjectByGroup[activeGroupId] : undefined
  )
  const selectedGroupProject = useMemo(() => {
    if (!activeGroup) return undefined
    if (!selectedGroupProjectId || !activeGroup.projectIds.includes(selectedGroupProjectId)) {
      return undefined
    }
    return projects.find((project) => project.id === selectedGroupProjectId)
  }, [activeGroup, projects, selectedGroupProjectId])
  const { selectProject, addProject } = useProjectActions()

  const workspaceTarget = useMemo(
    () =>
      activeBot
        ? ({ kind: 'bot', slug: activeBot.slug } as const)
        : activeGroupId
          ? ({ kind: 'group', groupId: activeGroupId } as const)
          : ({ kind: 'project', projectId: activeProjectId } as const),
    [activeBot, activeGroupId, activeProjectId]
  )
  const effectiveProject = useMemo(() => {
    if (activeBot) return botToVirtualProject(activeBot)
    if (activeGroupId) {
      if (activeGroup) return groupToVirtualProject(activeGroup, selectedGroupProject)
      return {
        id: groupWorkspaceId(activeGroupId),
        name: 'Group',
        color: 'blue' as const,
        path: selectedGroupProject?.path ?? '',
        isGitRepo: selectedGroupProject?.isGitRepo ?? false
      }
    }
    return activeProject
  }, [activeBot, activeGroup, activeGroupId, activeProject, selectedGroupProject])
  const effectiveProjectId = workspaceTargetId(workspaceTarget)
  // One project-scoped command target: real project id only; bot/group/empty
  // workspaces never fall back to the previously selected project.
  const projectCommandTargetId = projectTargetId(effectiveProjectId)
  const settingsModalView = useSettingsModalView()
  const settingsModalProjectId = useSettingsModalStore((state) => state.projectId)
  const workspaceContext = useWorkspaceContext(workspaceTarget, effectiveProject ?? null)
  const canOpenMobileGitChanges =
    workspaceContext.state === 'resolved' &&
    workspaceContext.canViewChanges &&
    Boolean(workspaceContext.directory)

  useWorkspaceBoot({ navigate, activeProjectId })

  const terminals = useTerminals()

  const isMobileWebShell = useMobileWebShell()
  // The one agent-chat "Done" tracker for this renderer (AD-12).
  useShellUnreadTracker()
  // This renderer's canvases answer agent canvas calls (spine AD-21).
  useEffect(() => startCanvasGateway(), [])
  const { switchTo: switchProjectFromPalette } = useProjectSwitch('CommandPalette')

  const ssh = useSSHWorkspace()
  const activeBotSlug = activeBot?.slug ?? null
  const activeVirtualSlug = activeBotSlug ?? (activeGroupId ? `group:${activeGroupId}` : null)

  useEffect(() => {
    if (ssh.activeSSHProfileId) {
      useBotWorkspaceStore.getState().exitBotWorkspace()
    }
  }, [ssh.activeSSHProfileId])

  useEffect(() => {
    if (activeVirtualSlug) {
      ssh.selectSSHProfile(null)
    }
  }, [activeVirtualSlug, ssh.selectSSHProfile])

  // The Git sheet's open state lives in `useGitSheetStore` (so the chat
  // status pill can open it); the back stack only ever closes it.
  const setGitSheetOpen = useCallback(
    (open: boolean) => {
      if (!open) closeGitSheet()
    },
    [closeGitSheet]
  )

  // Story 6 + mobile overlay back stack: overlay registrations, the mobile
  // shell flag and the app-root popstate handler live in one hook.
  useWorkspaceOverlayBackStack({
    isMobileWebShell,
    gitSheetOpen,
    setGitSheetOpen,
    isCommandPaletteOpen,
    setIsCommandPaletteOpen,
    isCommandHistoryOpen,
    setIsCommandHistoryOpen,
    locationKey: location.key
  })

  const handleSelectProject = useCallback(
    (id: string) => {
      // Leaving a bot workspace restores the project tree it was entered from.
      const leftBot = leaveBotWorkspace()
      selectProject(id)
      // Clicking back to the project that was active before entering a Bot
      // keeps `activeProjectId` unchanged, so restore its parked tree directly.
      if (
        leftBot &&
        id === activeProjectId &&
        useWorkspaceStore.getState().activeProjectId !== id
      ) {
        useWorkspaceStore.getState().activateProject(id)
      }
      ssh.selectSSHProfile(null) // Leave the SSH workspace when switching to a project
    },
    [activeProjectId, selectProject, ssh.selectSSHProfile]
  )
  const activeTab = useActiveTab()
  const isAgentLauncherOpen = useWorkspaceStore((s) => s.agentLauncherPaneId !== null)

  const editorTabClose = useEditorTabClose()
  const { closeActiveTab, handleCloseTerminalRef } = useCloseActiveTab({
    activeTab,
    isAgentLauncherOpen,
    closeEditorTab: editorTabClose.handleCloseEditorTab
  })

  // File watcher hook
  useFileWatcher()

  // Worktree shortcut handlers
  useWorktreeShortcuts()

  useProjectRootWatch({
    activeProject: effectiveProject,
    activeProjectId: effectiveProjectId
  })

  // Editor state persistence
  useEditorPersistence(activeProjectId)

  useTerminalTabSync({ terminals, activeProjectId })

  const appClose = useAppClose()

  const paletteData = useCommandPaletteData({ activeProjectId: projectCommandTargetId })

  const overlayActions = useOverlayActions({
    setIsCommandPaletteOpen,
    setIsShortcutMenuOpen,
    setIsCreateSnapshotModalOpen,
    setIsCommandHistoryOpen,
    projectId: projectCommandTargetId
  })
  const { handleOpenThemePicker, handleToggleThemePicker } = overlayActions

  const shortcutLabels = useShortcutLabels()

  const tabOpeners = useTabOpeners({
    activeProject: effectiveProject,
    activeProjectId: effectiveProjectId,
    pathname: location.pathname,
    navigate,
    setIsCommandPaletteOpen,
    gitSheetOpen,
    gitSheetProjectId,
    closeGitSheet
  })
  const { handleNewBrowserTab, handleAddTerminal } = tabOpeners
  // Tool strip: a new terminal tab in the active pane.
  const handleNewTerminal = useCallback(
    (shell?: ShellInfo) => handleAddTerminal(undefined, shell),
    [handleAddTerminal]
  )
  // Tab bar `+` menu: a new terminal or browser tab in that bar's pane.
  const newTabActions = useMemo<NewTabActions>(
    () => ({ addTerminal: handleAddTerminal, addBrowserTab: handleNewBrowserTab }),
    [handleAddTerminal, handleNewBrowserTab]
  )

  // Determine if we should show the terminal area (only on workspace dashboard)
  const isWorkspaceRoute = isWorkspaceRoutePath(location.pathname)
  // Back/Forward, a typed URL or a routed page (Snapshots) while a quick
  // chat is open: the quick view follows the route.
  useQuickChatRouteSync(location.pathname)

  // Report the focused main-canvas chat to the host idle reaper: the focused
  // session's agent is never reaped, the previous focused agent keeps 2 hours,
  // and every other idle agent keeps the default window. No live chat => null.
  const focusedSessionId = useMemo(() => {
    if (!isWorkspaceRoute || ssh.workspaceOpen || isAgentLauncherOpen) return null
    if (activeTab?.type !== 'agent-chat') return null
    if (isLaunchPlaceholderSessionId(activeTab.sessionId)) return null
    return activeTab.sessionId
  }, [isWorkspaceRoute, ssh.workspaceOpen, isAgentLauncherOpen, activeTab])
  useEffect(() => {
    const report = acpApi.setFocusedSession?.(focusedSessionId)
    if (report) void report.catch(() => undefined)
  }, [focusedSessionId])

  useWorkspaceKeyboard({
    activeTab,
    activeProjectId: effectiveProjectId,
    projects,
    selectProject: handleSelectProject,
    isWorkspaceRoute,
    isAgentLauncherOpen,
    closeActiveTab,
    getActiveKey: shortcutLabels.getActiveKey,
    handleNewBrowserTab,
    handleOpenThemePicker,
    handleOpenAppPreferences: overlayActions.handleOpenAppPreferences,
    setIsCommandPaletteOpen,
    setIsCommandHistoryOpen,
    setIsNewProjectModalOpen
  })

  const terminalClose = useTerminalClose({ activeProjectId, handleCloseTerminalRef })
  const bulkTabClose = useBulkTabClose({
    activeProjectId,
    closingTerminalIds: terminalClose.closingTerminalIds,
    closeTerminalTabByTabId: terminalClose.closeTerminalTabByTabId
  })

  // A project-scoped modal that was open when the workspace became a Bot/Group
  // (or otherwise lost its project) must not keep editing the old project.
  useEffect(() => {
    if (projectCommandTargetId === null) {
      setIsCreateSnapshotModalOpen(false)
    }
    if (
      projectCommandTargetId === null &&
      settingsModalView === 'project' &&
      !settingsModalProjectId
    ) {
      useSettingsModalStore.getState().close()
    }
  }, [projectCommandTargetId, settingsModalView, settingsModalProjectId])

  // Show loading state while projects are loading.
  if (!isLoaded) {
    // #854: a token-gated server refusing our (absent/rotated) token shows
    // the token-entry screen INSTEAD of the Loading state — the missing UX
    // that made the web client hang forever on an installed PWA.
    if (webAuthGate.status === 'unauthorized') {
      return <WebTokenGateScreen />
    }
    return <WorkspaceLoadingScreen isMobileWebShell={isMobileWebShell} />
  }

  const workspaceMain = (
    <NewTabActionsProvider value={newTabActions}>
      <WorkspaceMain
        isMobileWebShell={isMobileWebShell}
        isWorkspaceRoute={isWorkspaceRoute}
        projects={projects}
        hasBotWorkspace={Boolean(activeBot || activeGroupId)}
        groupWorkspaceId={activeGroupId}
        ssh={ssh}
        setIsNewProjectModalOpen={setIsNewProjectModalOpen}
        handleCloseTerminal={terminalClose.handleCloseTerminal}
        handleCloseEditorTab={editorTabClose.handleCloseEditorTab}
        handleCloseTabs={bulkTabClose.handleCloseTabs}
        closingTerminalIds={terminalClose.closingTerminalIds}
      />
    </NewTabActionsProvider>
  )

  const appModals = (
    <WorkspaceModals
      isMobileWebShell={isMobileWebShell}
      projects={projects}
      activeProjectId={effectiveProjectId}
      addProject={addProject}
      selectProject={handleSelectProject}
      switchProjectFromPalette={switchProjectFromPalette}
      isNewProjectModalOpen={isNewProjectModalOpen}
      setIsNewProjectModalOpen={setIsNewProjectModalOpen}
      isCommandPaletteOpen={isCommandPaletteOpen}
      setIsCommandPaletteOpen={setIsCommandPaletteOpen}
      isCreateSnapshotModalOpen={isCreateSnapshotModalOpen}
      setIsCreateSnapshotModalOpen={setIsCreateSnapshotModalOpen}
      isCommandHistoryOpen={isCommandHistoryOpen}
      setIsCommandHistoryOpen={setIsCommandHistoryOpen}
      ssh={ssh}
      overlayActions={overlayActions}
      paletteData={paletteData}
      shortcutLabels={shortcutLabels}
      handleAddTerminal={tabOpeners.handleAddTerminal}
      handleOpenTerminalProfile={tabOpeners.handleOpenTerminalProfile}
      handleLaunchAgent={tabOpeners.handleLaunchAgent}
      handleNewBrowserTab={handleNewBrowserTab}
      handleOpenCanvas={tabOpeners.handleOpenCanvas}
      terminals={terminals}
      terminalClose={terminalClose}
      editorTabClose={editorTabClose}
      appClose={appClose}
      bulkTabClose={bulkTabClose}
    />
  )

  // #907 (F3): the WS transport flagged the web auth gate `unauthorized`
  // MID-SESSION (token revoked/rotated server-side). The token-entry screen
  // must re-surface even though projects are already loaded — the
  // `!isLoaded` branch above only covers boot. Preserves #854: the gate
  // screen stays the only interactive surface until a valid token is
  // submitted. The swap unmounts the workspace, so state remounts cold
  // after re-entry — the accepted trade for a dead token. The canvas mount
  // layer stays: its iframes hold the editors' documents (AD-19), and a
  // fresh iframe under a session the store still calls ready would show an
  // empty document that autosave could write over the file. Sits BEFORE the
  // mobile branch so web/PWA users get the same re-surface.
  if (webAuthGate.status === 'unauthorized') {
    return (
      <>
        <WebTokenGateScreen />
        <CanvasMountLayer key="canvas-mount-layer" />
      </>
    )
  }

  // First run replaces the shell on every surface, after the token screen and
  // before the phone branch. It mounts no canvas layer: with no projects
  // there is no canvas to keep alive.
  if (onboarding.state === 'pending') {
    return <WorkspaceLoadingScreen isMobileWebShell={isMobileWebShell} />
  }
  if (onboarding.state === 'show') {
    return <Onboarding onClose={onboarding.close} />
  }

  if (isMobileWebShell) {
    return (
      <>
        <MobileWorkspaceShell
          activeProjectId={activeProjectId}
          workspaceTargetId={effectiveProjectId}
          gitSheetOpen={gitSheetOpen}
          gitSheetCwd={gitSheetCwd}
          canOpenGitChanges={canOpenMobileGitChanges}
          openGitSheet={openGitSheet}
          closeGitSheet={closeGitSheet}
          handleOpenAgentChat={tabOpeners.handleOpenAgentChat}
          handleAddGitHistoryTab={tabOpeners.handleAddGitHistoryTab}
          handleAddTerminal={tabOpeners.handleAddTerminal}
          handleCloseTerminal={terminalClose.handleCloseTerminal}
          handleCloseEditorTab={editorTabClose.handleCloseEditorTab}
          handleOpenProjectSettings={overlayActions.handleOpenProjectSettings}
          handleOpenCommandHistory={overlayActions.handleOpenCommandHistory}
          handleCreateTerminalInPane={tabOpeners.handleCreateTerminalInPane}
          setIsCommandPaletteOpen={setIsCommandPaletteOpen}
          setIsNewProjectModalOpen={setIsNewProjectModalOpen}
          workspaceMain={workspaceMain}
          appModals={appModals}
        />
        <CanvasMountLayer key="canvas-mount-layer" />
      </>
    )
  }

  return (
    <>
      <ShellFrame
        projects={projects}
        activeProject={effectiveProject}
        activeProjectId={effectiveProjectId}
        ssh={ssh}
        isShortcutMenuOpen={isShortcutMenuOpen}
        setIsShortcutMenuOpen={setIsShortcutMenuOpen}
        setIsCommandPaletteOpen={setIsCommandPaletteOpen}
        setIsNewProjectModalOpen={setIsNewProjectModalOpen}
        onSelectProject={handleSelectProject}
        handleAddGitTab={tabOpeners.handleAddGitTab}
        handleAddGitHistoryTab={tabOpeners.handleAddGitHistoryTab}
        handleToggleThemePicker={handleToggleThemePicker}
        handleOpenCanvas={tabOpeners.handleOpenCanvas}
        handleNewTerminal={handleNewTerminal}
        handleNewBrowserTab={handleNewBrowserTab}
        workspaceMain={workspaceMain}
        appModals={appModals}
      />
      <CanvasMountLayer key="canvas-mount-layer" />
    </>
  )
}
