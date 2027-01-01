import { render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TauriApp from './TauriApp'

const {
  mockPersistenceRead,
  mockUseWindowState,
  mockGetCurrentWindow,
  mockLogFrontendError,
  mockUseNotificationClickRouter,
  mockUsePreventDevToolsShortcuts,
  mockInitNotificationPermissions,
  mockUsePreventAltMenu,
  mockUseRuneFallbackNotice
} = vi.hoisted(() => ({
  mockPersistenceRead: vi.fn(),
  mockUseWindowState: vi.fn(() => true),
  mockGetCurrentWindow: { show: vi.fn(async () => {}) },
  mockLogFrontendError: vi.fn(async () => {}),
  mockUseNotificationClickRouter: vi.fn(() => undefined),
  mockUsePreventDevToolsShortcuts: vi.fn(() => undefined),
  mockInitNotificationPermissions: vi.fn(() => Promise.resolve()),
  mockUsePreventAltMenu: vi.fn(() => undefined),
  mockUseRuneFallbackNotice: vi.fn(() => undefined)
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    read: mockPersistenceRead
  },
  terminalApi: {
    onData: vi.fn(() => vi.fn())
  },
  sessionApi: {
    hasSession: vi.fn(async () => ({ success: true, data: false })),
    restore: vi.fn(async () => ({
      success: false,
      error: 'No session',
      code: 'SESSION_NOT_FOUND'
    })),
    save: vi.fn(),
    clear: vi.fn(),
    flush: vi.fn()
  }
}))

vi.mock('@/hooks/use-window-state', () => ({
  useWindowState: () => mockUseWindowState()
}))

vi.mock('@/lib/tauri-window', () => ({
  getCurrentWindow: () => mockGetCurrentWindow
}))

vi.mock('@/lib/log-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/log-api')>()
  return { ...actual, logFrontendError: mockLogFrontendError }
})

// Background Update Check is a root-level side effect (fires registry checks
// on mount); stub it so root tests don't open real transports.
vi.mock('@/hooks/use-acp-update-checks', () => ({
  useAcpUpdateChecks: () => undefined
}))

vi.mock('./layouts/WorkspaceLayout', () => ({
  default: () => <div>Workspace Layout</div>
}))

vi.mock('./pages/WorkspaceDashboard', () => ({
  default: () => null
}))

vi.mock('./pages/ProjectSettings', () => ({
  default: () => null
}))

vi.mock('./pages/AppPreferences', () => ({
  default: () => null
}))

vi.mock('./pages/WorkspaceSnapshots', () => ({
  default: () => null
}))

vi.mock('./pages/NotFound', () => ({
  default: () => null
}))

vi.mock('./hooks/useTerminalAutoSave', () => ({
  useTerminalAutoSave: () => undefined
}))

vi.mock('./hooks/use-terminal-restore', () => ({
  useTerminalRestore: () => undefined
}))

vi.mock('./hooks/use-terminal-detached-output', () => ({
  useTerminalDetachedOutput: () => undefined
}))

vi.mock('./hooks/use-cwd', () => ({
  useCwd: () => undefined
}))

vi.mock('./hooks/use-git-branch', () => ({
  useGitBranch: () => undefined
}))

vi.mock('./hooks/use-git-status', () => ({
  useGitStatus: () => undefined
}))

vi.mock('./hooks/use-git-status-refresh', () => ({
  useGitStatusRefresh: () => undefined
}))

vi.mock('./hooks/use-exit-code', () => ({
  useExitCode: () => undefined
}))

vi.mock('./hooks/use-app-settings', () => ({
  useAppSettingsLoader: () => undefined
}))

vi.mock('./hooks/use-keyboard-shortcuts', () => ({
  useKeyboardShortcutsLoader: () => undefined
}))

vi.mock('./hooks/use-project-registry', () => ({
  useProjectRegistry: () => undefined
}))

vi.mock('./hooks/use-menu-updater-listener', () => ({
  useMenuUpdaterListener: () => undefined
}))

vi.mock('./hooks/use-updater', () => ({
  useUpdateCheck: () => undefined
}))

vi.mock('./components/UpdateAvailableToast', () => ({
  useUpdateToast: () => undefined
}))

const { mockUseVisibilityState } = vi.hoisted(() => ({
  mockUseVisibilityState: vi.fn(() => undefined)
}))

vi.mock('./hooks/use-visibility-state', () => {
  const snapshot = {
    state: 'focused',
    appVisible: true,
    terminalVisible: true,
    inactive: false,
    ready: true
  }
  return {
    useVisibilityState: mockUseVisibilityState,
    useWindowLifecycleState: () => 'focused',
    useWindowLifecycleSnapshot: () => snapshot,
    getWindowLifecycleSnapshot: () => snapshot,
    subscribeWindowLifecycle: () => () => {}
  }
})

const { mockUseSmoothWheelScroll } = vi.hoisted(() => ({
  mockUseSmoothWheelScroll: vi.fn(() => undefined)
}))

const { mockUsePersistenceErrorToasts } = vi.hoisted(() => ({
  mockUsePersistenceErrorToasts: vi.fn(() => undefined)
}))

vi.mock('./hooks/use-persistence-error-toasts', () => ({
  usePersistenceErrorToasts: mockUsePersistenceErrorToasts
}))

vi.mock('./hooks/use-smooth-wheel-scroll', () => ({
  useSmoothWheelScroll: mockUseSmoothWheelScroll
}))

vi.mock('./hooks/use-agent-chat-notification', () => ({
  useAgentChatNotification: () => undefined
}))

vi.mock('./hooks/use-acp-agents', () => ({ useAcpAgents: () => undefined }))
vi.mock('./hooks/use-acp-history', () => ({ useAcpHistory: () => undefined }))
vi.mock('./hooks/use-acp-listeners', () => ({ useAcpListeners: () => undefined }))
vi.mock('./hooks/use-acp-mcp', () => ({ useAcpMcp: () => undefined }))
vi.mock('./hooks/use-acp-session-resume', () => ({ useAcpSessionResume: () => undefined }))
vi.mock('./hooks/use-agent-overlay', () => ({ useAgentOverlayLoader: () => undefined }))
vi.mock('./hooks/use-language', () => ({ useAppliedLanguageSync: () => undefined }))
vi.mock('./hooks/use-ui-zoom', () => ({ useAppliedUiZoomSync: () => undefined }))
vi.mock('./hooks/use-color-theme', () => ({ useAppliedColorThemeSync: () => undefined }))
vi.mock('./hooks/use-translucent-rail', () => ({ useTranslucentRailSync: () => undefined }))
vi.mock('./hooks/use-crash-recovery', () => ({ useCrashRecovery: () => undefined }))
vi.mock('./hooks/use-project-git-branch', () => ({ useProjectGitBranch: () => undefined }))
vi.mock('./hooks/use-project-icon', () => ({ useProjectIcon: () => undefined }))
vi.mock('./hooks/use-rename-notice', () => ({ useRenameNotice: () => undefined }))
vi.mock('./hooks/use-notification-click-router', () => ({
  useNotificationClickRouter: mockUseNotificationClickRouter
}))
vi.mock('./hooks/use-remote-projects', () => ({ useRemoteProjects: () => undefined }))
vi.mock('./hooks/use-worktree-branch-renamed', () => ({
  useWorktreeBranchRenamed: () => undefined
}))
vi.mock('./hooks/use-chat-notifications', () => ({ useChatNotifications: () => undefined }))
vi.mock('./hooks/use-shell-layout-hydration', () => ({
  useShellLayoutHydration: () => undefined
}))
vi.mock('./hooks/use-ssh-session-events', () => ({ useSSHSessionEvents: () => undefined }))
vi.mock('./hooks/use-prevent-file-drop-navigation', () => ({
  usePreventFileDropNavigation: () => undefined
}))
vi.mock('./hooks/use-prevent-native-context-menu', () => ({
  usePreventNativeContextMenu: () => undefined
}))
vi.mock('./hooks/use-prevent-devtools-shortcuts', () => ({
  usePreventDevToolsShortcuts: mockUsePreventDevToolsShortcuts
}))
vi.mock('./hooks/use-automation-proposals', () => ({
  useAutomationProposals: () => undefined
}))
vi.mock('@/components/chat/antigravity-account/limit-actions', () => ({
  useAntigravityLimitActions: () => undefined
}))
vi.mock('@/components/chat/antigravity-account/limit-probe', () => ({
  useAntigravityLimitProbe: () => undefined
}))
vi.mock('@/components/chat/claude-account/limit-actions', () => ({
  useClaudeLimitActions: () => undefined
}))
vi.mock('@/components/chat/codex-account/limit-actions', () => ({
  useCodexLimitActions: () => undefined
}))
vi.mock('@/components/chat/codex-account/limit-probe', () => ({
  useCodexLimitProbe: () => undefined
}))
vi.mock('./hooks/use-terminal-exit-notification', () => ({
  useTerminalExitNotification: () => undefined
}))

vi.mock('./hooks/use-terminal-idle-notification', () => ({
  useTerminalIdleNotification: () => undefined
}))

vi.mock('./hooks/use-agent-chat-notification', () => ({
  useAgentChatNotification: () => undefined
}))

vi.mock('@/lib/tauri-notification-api', () => ({
  initNotificationPermissions: mockInitNotificationPermissions,
  sendDesktopNotification: () => Promise.resolve()
}))

// Web-only host effects: mocked to assert the desktop root never mounts them.
vi.mock('./hooks/use-prevent-alt-menu', () => ({
  usePreventAltMenu: mockUsePreventAltMenu
}))

vi.mock('./pages/app-preferences/rune-fallback-notice', () => ({
  useRuneFallbackNotice: mockUseRuneFallbackNotice
}))

beforeEach(() => {
  vi.clearAllMocks()
  mockUseWindowState.mockReturnValue(true)
  mockGetCurrentWindow.show.mockResolvedValue(undefined)
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  mockPersistenceRead.mockResolvedValue({
    success: false,
    error: 'Key not found',
    code: 'KEY_NOT_FOUND'
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

describe('TauriApp', () => {
  it('wires app visibility tracking at app scope', async () => {
    render(<TauriApp />)
    await waitFor(() => expect(mockUseVisibilityState).toHaveBeenCalledTimes(1))
  })

  it('mounts useSmoothWheelScroll in AppEffects', async () => {
    render(<TauriApp />)
    await waitFor(() => expect(mockUseSmoothWheelScroll).toHaveBeenCalledTimes(1))
  })

  it('mounts the store write error toasts in AppEffects (parity with App.tsx)', async () => {
    render(<TauriApp />)
    await waitFor(() => expect(mockUsePersistenceErrorToasts).toHaveBeenCalledTimes(1))
  })

  it('defers AppEffects until the window state is ready and show() resolves', async () => {
    mockUseWindowState.mockReturnValue(false)
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    render(<TauriApp />)
    expect(mockUsePersistenceErrorToasts).not.toHaveBeenCalled()
    expect(mockGetCurrentWindow.show).not.toHaveBeenCalled()
    expect(mockUseNotificationClickRouter).not.toHaveBeenCalled()
    expect(mockUsePreventDevToolsShortcuts).not.toHaveBeenCalled()

    mockUseWindowState.mockReturnValue(true)
    let releaseShow: () => void = () => {}
    mockGetCurrentWindow.show.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseShow = resolve
      })
    )
    // The deferred mount only happens once the show promise settles.
    const { rerender } = render(<TauriApp />)
    rerender(<TauriApp />)
    await waitFor(() => expect(mockGetCurrentWindow.show).toHaveBeenCalled())
    expect(mockUsePersistenceErrorToasts).not.toHaveBeenCalled()
    expect(mockUseNotificationClickRouter).not.toHaveBeenCalled()
    releaseShow()
    await waitFor(() => expect(mockUsePersistenceErrorToasts).toHaveBeenCalledTimes(1))
    expect(mockUseNotificationClickRouter).toHaveBeenCalledTimes(1)
    expect(mockUsePreventDevToolsShortcuts).toHaveBeenCalledTimes(1)
    expect(mockInitNotificationPermissions).toHaveBeenCalledTimes(1)
  })

  it('injects only desktop host effects and never the web-only ones', async () => {
    render(<TauriApp />)
    await waitFor(() => expect(mockUsePersistenceErrorToasts).toHaveBeenCalledTimes(1))

    expect(mockUseNotificationClickRouter).toHaveBeenCalledTimes(1)
    expect(mockUsePreventDevToolsShortcuts).toHaveBeenCalledTimes(1)
    expect(mockInitNotificationPermissions).toHaveBeenCalledTimes(1)
    expect(mockUsePreventAltMenu).not.toHaveBeenCalled()
    expect(mockUseRuneFallbackNotice).not.toHaveBeenCalled()
  })

  it('logs a show() failure through logFrontendError and still mounts AppEffects', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    mockGetCurrentWindow.show.mockRejectedValueOnce(new Error('show denied'))
    render(<TauriApp />)
    await waitFor(() =>
      expect(mockLogFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'TauriApp.showWindow',
          message: expect.stringContaining('show denied')
        })
      )
    )
    await waitFor(() => expect(mockUsePersistenceErrorToasts).toHaveBeenCalledTimes(1))
  })
})
