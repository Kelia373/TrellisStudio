import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useVisibilityState } from '@/hooks/use-visibility-state'
import type * as connectionStatusStoreModule from '@/stores/connection-status-store'
import WorkspaceLayout from './WorkspaceLayout'

const {
  activeProject,
  mockProjectActions,
  mockTerminalActions,
  mockEditorStoreState,
  mockTerminalStoreState,
  mockWorkspaceStoreState,
  mockFileExplorerStoreState,
  mockCloseRequested,
  mockRespondToClose,
  mockFlushPendingWrites,
  mockWatchDirectory,
  mockUnwatchDirectory,
  mockKeyboardOnShortcut,
  mockUpdatePanelVisibility,
  mockWaitForPendingSessionIndexWrite,
  mockFlushSessionHistory,
  mockToastError,
  mockListen,
  mockWireConnectionStatusTracking,
  mockReportAgentPresence,
  mockSetVisibilityState,
  mockVisibleSessionId
} = vi.hoisted(() => ({
  mockWireConnectionStatusTracking: vi.fn(),
  mockReportAgentPresence: vi.fn(async () => undefined),
  mockSetVisibilityState: vi.fn(async () => ({ success: true })),
  mockVisibleSessionId: { current: null as string | null },
  activeProject: {
    id: 'project-1',
    name: 'Project 1',
    color: 'blue',
    path: '/test/project',
    gitBranch: 'main',
    isActive: true
  },
  mockProjectActions: {
    selectProject: vi.fn(),
    addProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    archiveProject: vi.fn(),
    restoreProject: vi.fn(),
    reorderProjects: vi.fn()
  },
  mockTerminalActions: {
    addTerminal: vi.fn(),
    closeTerminal: vi.fn(),
    renameTerminal: vi.fn()
  },
  mockEditorStoreState: {
    activeFilePath: null,
    openFiles: new Map(),
    getDirtyFileCount: vi.fn(() => 0),
    saveAllDirty: vi.fn(async () => undefined),
    saveFile: vi.fn(async () => true),
    closeFile: vi.fn(),
    setActiveFilePath: vi.fn()
  },
  mockTerminalStoreState: {
    terminals: [],
    activeTerminalId: '',
    selectTerminal: vi.fn(),
    setTerminalPtyId: vi.fn(),
    setAppHidden: vi.fn(),
    truncateHiddenTerminalBuffers: vi.fn()
  },
  mockWorkspaceStoreState: {
    activePaneId: 'pane-root',
    activeProjectId: '',
    parkedTrees: {},
    agentLauncherPaneId: null,
    root: { type: 'leaf', id: 'pane-root', tabs: [], activeTabId: null },
    syncTerminalTabs: vi.fn(),
    getNextTabId: vi.fn(() => null),
    addTabToPane: vi.fn(),
    closeTab: vi.fn(),
    removeTab: vi.fn()
  },
  mockFileExplorerStoreState: {
    expandedDirs: new Set<string>(),
    setRootPath: vi.fn(),
    setWorktreeRoot: vi.fn(),
    setRootLoadError: vi.fn(),
    toggleVisibility: vi.fn()
  },
  mockCloseRequested: vi.fn(() => vi.fn()),
  mockRespondToClose: vi.fn(),
  mockFlushPendingWrites: vi.fn(async () => ({ success: true, data: undefined })),
  mockWatchDirectory: vi.fn(async () => ({ success: true })),
  mockUnwatchDirectory: vi.fn(async () => ({ success: true })),
  mockKeyboardOnShortcut: vi.fn(() => vi.fn()),
  mockUpdatePanelVisibility: vi.fn(async () => undefined),
  mockWaitForPendingSessionIndexWrite: vi.fn(async () => undefined),
  mockFlushSessionHistory: vi.fn(async () => undefined),
  mockToastError: vi.fn(),
  mockListen: vi.fn(async () => vi.fn())
}))

// Story 10: spy on the connection-health wiring WorkspaceLayout must invoke
// once on mount (the store stays real — only the wiring entry point is spied).
vi.mock('@/stores/connection-status-store', async (importOriginal) => {
  const actual = await importOriginal<typeof connectionStatusStoreModule>()
  return { ...actual, wireConnectionStatusTracking: mockWireConnectionStatusTracking }
})

// The shell resolves its working copy through the (heavily mocked) stores;
// these suites exercise layout behaviour, so resolve to the project folder.
vi.mock('@/hooks/use-active-working-copy', () => ({ useActiveWorkingCopy: () => null }))

vi.mock('@/stores/project-store', () => ({
  useProjectsLoaded: () => true,
  useProjects: () => [activeProject],
  useActiveProject: () => activeProject,
  useActiveProjectId: () => activeProject.id,
  useProjectActions: () => mockProjectActions,
  useProjectStore: Object.assign(
    (selector?: any) =>
      selector
        ? selector({
            projects: [activeProject],
            activeProjectId: activeProject.id,
            isLoaded: true,
            isWorktreeOperationLocked: false
          })
        : {
            projects: [activeProject],
            activeProjectId: activeProject.id,
            isLoaded: true,
            isWorktreeOperationLocked: false
          },
    {
      getState: () => ({
        projects: [activeProject],
        activeProjectId: activeProject.id,
        isLoaded: true,
        isWorktreeOperationLocked: false
      })
    }
  )
}))

vi.mock('@/stores/terminal-store', () => {
  const useTerminalStore = (selector?: (snapshot: typeof mockTerminalStoreState) => unknown) =>
    selector ? selector(mockTerminalStoreState) : mockTerminalStoreState
  useTerminalStore.getState = () => mockTerminalStoreState
  return {
    HIDDEN_BUFFER_TRUNCATION_DELAY: 15 * 60 * 1000,
    useTerminalStore,
    useTerminals: () => [],
    useActiveTerminal: () => null,
    useActiveTerminalId: () => '',
    useTerminalActions: () => mockTerminalActions
  }
})

vi.mock('@/stores/file-explorer-store', () => ({
  useFileExplorerVisible: () => false,
  useFileExplorerStore: {
    getState: () => mockFileExplorerStoreState
  }
}))

vi.mock('@/stores/sidebar-store', () => ({
  useSidebarVisible: () => false
}))

vi.mock('@/stores/editor-store', () => ({
  useEditorStore: {
    getState: () => mockEditorStoreState
  }
}))

// The shell unread tracker reads the real pane tree and acp store; this suite
// mocks the workspace store wholesale and does not exercise it.
vi.mock('@/hooks/use-shell-unread-tracker', () => ({ useShellUnreadTracker: () => {} }))

vi.mock('@/stores/workspace-store', () => {
  const useWorkspaceStore = (selector?: (s: typeof mockWorkspaceStoreState) => unknown) =>
    selector ? selector(mockWorkspaceStoreState) : mockWorkspaceStoreState
  useWorkspaceStore.getState = () => mockWorkspaceStoreState
  useWorkspaceStore.subscribe = () => vi.fn()
  return {
    useWorkspaceStore,
    selectVisibleActiveChatSessionId: () => mockVisibleSessionId.current,
    useActiveTab: () => undefined,
    useFullscreenPaneId: () => null,
    useLeafCount: () => 1,
    usePaneRoot: () => ({ type: 'leaf', id: 'pane-root', tabs: [], activeTabId: null }),
    editorTabId: (filePath: string) => `editor:${filePath}`,
    findPaneById: () => null,
    getAllLeafPanes: () => [],
    getActiveTerminalIdFromTree: () => null,
    getActiveFilePathFromTree: () => null,
    findPaneContainingTab: () => null
  }
})

vi.mock('@/stores/keyboard-shortcuts-store', () => ({
  useKeyboardShortcutsStore: () => ({
    shortcuts: {
      commandPalette: { customKey: 'Ctrl+K', defaultKey: 'Ctrl+K' },
      commandPaletteAlt: { customKey: 'Ctrl+Shift+P', defaultKey: 'Ctrl+Shift+P' },
      terminalSearch: { customKey: 'Ctrl+F', defaultKey: 'Ctrl+F' },
      commandHistory: { customKey: 'Ctrl+R', defaultKey: 'Ctrl+R' },
      newProject: { customKey: 'Ctrl+N', defaultKey: 'Ctrl+N' },
      newTerminal: { customKey: 'Ctrl+T', defaultKey: 'Ctrl+T' },
      nextTerminal: { customKey: 'Ctrl+PageDown', defaultKey: 'Ctrl+PageDown' },
      prevTerminal: { customKey: 'Ctrl+PageUp', defaultKey: 'Ctrl+PageUp' },
      zoomIn: { customKey: 'Ctrl+=', defaultKey: 'Ctrl+=' },
      zoomOut: { customKey: 'Ctrl+-', defaultKey: 'Ctrl+-' },
      zoomReset: { customKey: 'Ctrl+0', defaultKey: 'Ctrl+0' },
      colorThemePicker: { customKey: 'Ctrl+Alt+T', defaultKey: 'Ctrl+Alt+T' }
    }
  }),
  matchesShortcut: () => false
}))

vi.mock('@/components/onboarding/onboarding-gate', () => ({
  useOnboardingGate: () => ({ state: 'skip', close: () => {} })
}))

vi.mock('@/stores/app-settings-store', () => ({
  useAppSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ settings: { shellLayout: 'classic' }, isLoaded: true }),
  useTerminalFontSize: () => 14,
  useUiZoomLevel: () => 1,
  useDefaultShell: () => 'bash',
  useConfirmTerminalClose: () => true,
  useColorTheme: () => 'termul',
  useAppearanceMode: () => 'dark'
}))

vi.mock('@/hooks/use-snapshots', () => ({
  useCreateSnapshot: () => vi.fn(),
  useSnapshotLoader: () => undefined
}))

vi.mock('@/hooks/use-recent-commands', () => ({
  useRecentCommandsLoader: () => undefined
}))

vi.mock('@/hooks/use-pinned-commands', () => ({
  usePinnedCommandsLoader: () => undefined
}))

vi.mock('@/hooks/use-command-history', () => ({
  useCommandHistoryLoader: () => undefined,
  useAddCommand: () => vi.fn(),
  useCommandHistory: () => [],
  useAllCommandHistory: () => []
}))

vi.mock('@/hooks/use-app-settings', () => ({
  useUpdateAppSetting: () => vi.fn(),
  useUpdateAppSettings: () => vi.fn(),
  useUpdatePanelVisibility: () => mockUpdatePanelVisibility
}))

vi.mock('@/lib/acp-history-persistence', () => ({
  flushSessionHistory: mockFlushSessionHistory,
  waitForPendingSessionIndexWrite: mockWaitForPendingSessionIndexWrite
}))

vi.mock('@/lib/tauri-event', () => ({
  listen: mockListen
}))

vi.mock('@/hooks/use-file-watcher', () => ({
  useFileWatcher: () => undefined
}))

vi.mock('@/hooks/use-editor-persistence', () => ({
  useEditorPersistence: () => undefined
}))

// P17: shared canonical mock shape for the Story 6 sync hook + banner —
// identical inline factories across the three WorkspaceLayout suites.

// The desktop frame is stubbed to its two slots: these suites exercise the
// close flows wired in WorkspaceLayout, not the Rail / Side panel chrome.
vi.mock('@/components/shell/ShellFrame', () => ({
  ShellFrame: ({
    workspaceMain,
    appModals
  }: {
    workspaceMain: React.ReactNode
    appModals: React.ReactNode
  }) => (
    <div data-testid="shell-frame">
      {workspaceMain}
      {appModals}
    </div>
  )
}))

vi.mock('@/components/workspace/PaneRenderer', () => ({
  PaneRenderer: () => <div data-testid="pane-renderer" />
}))

vi.mock('@/components/NewProjectModal', () => ({
  NewProjectModal: () => null
}))

vi.mock('@/components/CreateSnapshotModal', () => ({
  CreateSnapshotModal: () => null
}))

vi.mock('@/components/CommandPalette', () => ({
  CommandPalette: () => null
}))

vi.mock('@/lib/agents/custom-agents', () => ({
  loadCustomAgents: vi.fn(async () => [])
}))

vi.mock('@/components/CommandHistoryModal', () => ({
  CommandHistoryModal: () => null
}))

vi.mock('@/components/ConfirmDialog', () => ({
  ConfirmDialog: ({
    isOpen,
    title,
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    secondaryAction,
    onConfirm,
    onCancel
  }: {
    isOpen: boolean
    title: string
    confirmLabel?: string
    cancelLabel?: string
    secondaryAction?: { label: string; onClick: () => void }
    onConfirm: () => void
    onCancel: () => void
  }) =>
    isOpen ? (
      <div>
        <div>{title}</div>
        <button type="button" onClick={onCancel}>
          {cancelLabel}
        </button>
        {secondaryAction ? (
          <button type="button" onClick={secondaryAction.onClick}>
            {secondaryAction.label}
          </button>
        ) : null}
        <button type="button" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    ) : null
}))

vi.mock('@/lib/api', () => {
  const powerResumeCallbacks = new Set<() => void>()
  return {
    systemApi: {
      onPowerResume: vi.fn((callback: () => void) => {
        powerResumeCallbacks.add(callback)
        return () => {
          powerResumeCallbacks.delete(callback)
        }
      })
    },
    filesystemApi: {
      watchDirectory: mockWatchDirectory,
      unwatchDirectory: mockUnwatchDirectory,
      onFileChanged: vi.fn(() => vi.fn()),
      onFileCreated: vi.fn(() => vi.fn()),
      onFileDeleted: vi.fn(() => vi.fn())
    },
    windowApi: {
      onCloseRequested: mockCloseRequested,
      respondToClose: mockRespondToClose
    },
    keyboardApi: {
      onShortcut: mockKeyboardOnShortcut
    },
    terminalApi: {
      spawn: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(() => vi.fn())
    },
    persistenceApi: {
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: vi.fn(async () => ({ success: true })),
      flushPendingWrites: mockFlushPendingWrites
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
    },
    sshApi: {
      onConnectionStatusChanged: vi.fn(() => vi.fn())
    }
  }
})

vi.mock('sonner', () => ({
  toast: {
    error: mockToastError
  }
}))

vi.mock('@/lib/acp-api', () => ({
  acpApi: {
    reportAgentPresence: mockReportAgentPresence
  }
}))

vi.mock('@/lib/visibility-api', () => ({
  visibilityApi: {
    setVisibilityState: mockSetVisibilityState
  }
}))

function VisibilityDriver(): null {
  useVisibilityState()
  return null
}

function renderLayout() {
  return render(
    <TooltipProvider>
      <MemoryRouter>
        <WorkspaceLayout />
      </MemoryRouter>
    </TooltipProvider>
  )
}

describe('WorkspaceLayout agent presence reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockVisibleSessionId.current = 'session-1'
    mockReportAgentPresence.mockResolvedValue(undefined)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reports focused session + visible app and marks real user input', async () => {
    renderLayout()

    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: false
      })
    })

    fireEvent.pointerDown(window)
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: true
      })
    })
  })

  it('reports app background on window blur and restores visibility on focus', async () => {
    renderLayout()
    await waitFor(() => expect(mockReportAgentPresence).toHaveBeenCalled())

    fireEvent.blur(window)
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: false,
        userActive: false
      })
    })

    fireEvent.focus(window)
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: false
      })
    })
  })

  it('reports app hidden on visibilitychange and sends no focused session when none is visible', async () => {
    const view = renderLayout()
    await waitFor(() =>
      expect(mockReportAgentPresence).toHaveBeenCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: false
      })
    )

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden'
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: false,
        userActive: false
      })
    })

    mockVisibleSessionId.current = null
    view.rerender(
      <TooltipProvider>
        <MemoryRouter>
          <WorkspaceLayout />
        </MemoryRouter>
      </TooltipProvider>
    )
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: null,
        appVisible: false,
        userActive: false
      })
    })
  })

  it('shares one window listener set with useVisibilityState and drives presence + terminal contracts', async () => {
    const registrations: Array<{ target: string; type: string; stack: string }> = []
    const originalDocAdd = document.addEventListener.bind(document)
    const originalWinAdd = window.addEventListener.bind(window)
    vi.spyOn(document, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      registrations.push({
        target: 'document',
        type,
        stack: new Error().stack ?? ''
      })
      return originalDocAdd(type, listener, options)
    }) as typeof document.addEventListener)
    vi.spyOn(window, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions
    ) => {
      registrations.push({ target: 'window', type, stack: new Error().stack ?? '' })
      return originalWinAdd(type, listener, options)
    }) as typeof window.addEventListener)

    const view = render(
      <TooltipProvider>
        <MemoryRouter>
          <VisibilityDriver />
          <WorkspaceLayout />
        </MemoryRouter>
      </TooltipProvider>
    )

    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: false
      })
      expect(mockSetVisibilityState).toHaveBeenLastCalledWith(true)
    })

    // WorkspaceLayout.tsx must not register its own window focus/blur/
    // visibilitychange listeners: the single lifecycle monitor owns them.
    const windowLifecycleRegs = registrations.filter(
      (reg) =>
        (reg.type === 'visibilitychange' || reg.type === 'focus' || reg.type === 'blur') &&
        reg.stack.includes('use-visibility-state.ts')
    )
    expect(windowLifecycleRegs.map((reg) => `${reg.target}:${reg.type}`).sort()).toEqual([
      'document:visibilitychange',
      'window:blur',
      'window:focus'
    ])
    const workspaceLayoutRegs = registrations.filter(
      (reg) =>
        (reg.type === 'visibilitychange' || reg.type === 'focus' || reg.type === 'blur') &&
        reg.stack.includes('WorkspaceLayout.tsx')
    )
    expect(workspaceLayoutRegs).toEqual([])

    fireEvent.blur(window)
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: false,
        userActive: false
      })
    })
    expect(document.documentElement.dataset.windowState).toBe('blurred')
    expect(mockSetVisibilityState).not.toHaveBeenCalledWith(false)

    fireEvent.focus(window)
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: false
      })
    })

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden'
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: false,
        userActive: false
      })
      expect(mockSetVisibilityState).toHaveBeenLastCalledWith(false)
    })
    expect(document.documentElement.dataset.windowState).toBe('hidden')

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => {
      expect(mockReportAgentPresence).toHaveBeenLastCalledWith({
        focusedSessionId: 'session-1',
        appVisible: true,
        userActive: false
      })
      expect(mockSetVisibilityState).toHaveBeenLastCalledWith(true)
    })
    view.unmount()
  })
})
