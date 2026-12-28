import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '@/types/project'

const { paletteProps, historyProps, snapshotProps } = vi.hoisted(() => ({
  paletteProps: { current: null as Record<string, unknown> | null },
  historyProps: { current: null as Record<string, unknown> | null },
  snapshotProps: { current: null as Record<string, unknown> | null }
}))

vi.mock('@/components/chat/new-chat/open-new-chat', () => ({
  openNewChat: vi.fn(),
  openNewQuickChat: vi.fn()
}))
vi.mock('@/components/CreateSnapshotModal', () => ({
  CreateSnapshotModal: (props: Record<string, unknown>) => {
    snapshotProps.current = props
    return props.isOpen ? <div data-testid="create-snapshot-modal" /> : null
  }
}))
vi.mock('@/components/NewProjectModal', () => ({ NewProjectModal: () => null }))
vi.mock('@/components/ProjectBusyDialog', () => ({ ProjectBusyDialog: () => null }))
vi.mock('@/layouts/workspace-layout/WorktreeCreateModalHost', () => ({
  WorktreeCreateModalHost: () => null
}))
vi.mock('@/layouts/workspace-layout/WorkspaceCloseDialogs', () => ({
  WorkspaceCloseDialogs: () => null
}))
vi.mock('@/components/CommandPalette', () => ({
  CommandPalette: (props: Record<string, unknown>) => {
    paletteProps.current = props
    return <div data-testid="command-palette" />
  }
}))
vi.mock('@/components/CommandHistoryModal', () => ({
  CommandHistoryModal: (props: Record<string, unknown>) => {
    historyProps.current = props
    return <div data-testid="command-history-modal" />
  }
}))
vi.mock('@/components/ThemePicker', () => ({ ThemePicker: () => null }))
vi.mock('@/pages/ProjectSettings', () => ({
  ProjectSettingsModal: () => <div data-testid="project-settings-modal" />
}))
vi.mock('@/pages/AppPreferences', () => ({ AppPreferencesModal: () => null }))
vi.mock('@/pages/BotSettings', () => ({ BotSettingsModal: () => null }))
vi.mock('@/components/bug-report/ReportBugDialog', () => ({ ReportBugDialog: () => null }))
vi.mock('@/stores/app-settings-store', () => ({
  useAppSettingsStore: (selector: (state: { settings: { terminalProfiles: [] } }) => unknown) =>
    selector({ settings: { terminalProfiles: [] } }),
  useColorTheme: () => 'default',
  useAppearanceMode: () => 'dark'
}))
vi.mock('@/stores/report-bug-store', () => ({
  useReportBugOpen: () => false,
  useReportBugStore: { getState: () => ({ openReport: vi.fn() }) }
}))
vi.mock('@/stores/theme-picker-store', () => ({ useThemePickerOpen: () => false }))

import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useOverlayActions } from './use-overlay-actions'
import { WorkspaceModals } from './WorkspaceModals'

const projects: Project[] = [
  { id: 'p1', name: 'Alpha', color: 'blue', path: '/work/alpha' },
  { id: 'p2', name: 'Beta', color: 'green', path: '/work/beta' }
]

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    isMobileWebShell: false,
    projects,
    activeProjectId: 'p1',
    addProject: vi.fn(),
    selectProject: vi.fn(),
    switchProjectFromPalette: vi.fn(),
    isNewProjectModalOpen: false,
    setIsNewProjectModalOpen: vi.fn(),
    isCommandPaletteOpen: true,
    setIsCommandPaletteOpen: vi.fn(),
    isCreateSnapshotModalOpen: false,
    setIsCreateSnapshotModalOpen: vi.fn(),
    isCommandHistoryOpen: false,
    setIsCommandHistoryOpen: vi.fn(),
    ssh: {
      sshProfiles: [],
      handleSSHConnect: vi.fn(),
      activeSSHProfileId: null,
      selectSSHProfile: vi.fn()
    },
    overlayActions: {
      handleOpenSnapshotModal: vi.fn(),
      handleOpenProjectSettings: vi.fn(),
      handleOpenAppPreferences: vi.fn(),
      handleOpenCommandHistory: vi.fn(),
      handleOpenShortcutMenu: vi.fn(),
      handleOpenThemePicker: vi.fn(),
      handleToggleThemePicker: vi.fn()
    },
    paletteData: {
      commandHistory: [],
      allCommandHistory: [],
      handleCreateSnapshot: vi.fn(),
      handleInsertCommand: vi.fn(),
      handleClearCommandHistory: vi.fn()
    },
    shortcutLabels: {
      getShortcutLabel: vi.fn(),
      getProjectShortcutLabel: vi.fn(),
      getActiveKey: vi.fn()
    },
    handleAddTerminal: vi.fn(),
    handleOpenTerminalProfile: vi.fn(),
    handleLaunchAgent: vi.fn(async () => undefined),
    handleNewBrowserTab: vi.fn(),
    handleOpenCanvas: vi.fn(),
    terminals: [],
    terminalClose: {},
    editorTabClose: {},
    appClose: {},
    bulkTabClose: {},
    ...overrides
  } as unknown as React.ComponentProps<typeof WorkspaceModals>
}

describe('WorkspaceModals project-scoped commands', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    paletteProps.current = null
    historyProps.current = null
    snapshotProps.current = null
    useSettingsModalStore.setState({ view: null, projectId: null })
  })

  it('keeps project commands for a real project workspace', async () => {
    render(<WorkspaceModals {...makeProps({ activeProjectId: 'p1' })} />)

    await waitFor(() => expect(paletteProps.current).not.toBeNull())
    const palette = paletteProps.current!
    expect(palette.chatsProject).toBe(projects[0])
    expect(palette.onSaveSnapshot).toEqual(expect.any(Function))
    expect(palette.onOpenProjectSettings).toEqual(expect.any(Function))
    expect(palette.onOpenCommandHistory).toEqual(expect.any(Function))
    expect(palette.projects).toBe(projects)
  })

  it('keeps the palette Chats group off the mobile web shell even for a real project', async () => {
    render(<WorkspaceModals {...makeProps({ isMobileWebShell: true, activeProjectId: 'p1' })} />)

    await waitFor(() => expect(paletteProps.current).not.toBeNull())
    expect(paletteProps.current!.chatsProject).toBeUndefined()
  })

  it('drops project-scoped commands in bot/group while keeping history global search reachable', async () => {
    for (const target of ['bot:dev', 'group:g1', '', null]) {
      paletteProps.current = null
      const view = render(<WorkspaceModals {...makeProps({ activeProjectId: target })} />)
      await waitFor(() => expect(paletteProps.current).not.toBeNull())
      const palette = paletteProps.current!
      expect(palette.chatsProject).toBeUndefined()
      expect(palette.onSaveSnapshot).toBeUndefined()
      expect(palette.onOpenProjectSettings).toBeUndefined()
      if (target) {
        expect(palette.onOpenCommandHistory).toEqual(expect.any(Function))
      } else {
        expect(palette.onOpenCommandHistory).toBeUndefined()
      }
      expect(palette.projects).toBe(projects)
      view.unmount()
    }
  })

  it('keeps already-open project modals from targeting the old project after switching to a virtual workspace', async () => {
    const p1Entry = {
      id: 'e1',
      command: 'bun test',
      terminalName: 'Terminal 1',
      terminalId: 't1',
      projectId: 'p1',
      timestamp: 1
    }
    const allEntries = [
      p1Entry,
      {
        id: 'e2',
        command: 'git status',
        terminalName: 'Terminal 2',
        terminalId: 't2',
        projectId: 'p2',
        timestamp: 2
      }
    ]
    useSettingsModalStore.setState({ view: 'project', projectId: null })
    const first = makeProps({
      activeProjectId: 'p1',
      isCreateSnapshotModalOpen: true,
      isCommandHistoryOpen: true,
      paletteData: {
        ...makeProps().paletteData,
        commandHistory: [p1Entry],
        allCommandHistory: allEntries
      }
    })
    const view = render(<WorkspaceModals {...first} />)
    expect(await screen.findByTestId('command-history-modal')).toBeInTheDocument()
    expect(screen.getByTestId('create-snapshot-modal')).toBeInTheDocument()
    expect(screen.getByTestId('project-settings-modal')).toBeInTheDocument()
    expect(historyProps.current?.entries).toEqual([p1Entry])

    const bot = makeProps({
      activeProjectId: 'bot:dev',
      isCreateSnapshotModalOpen: true,
      isCommandHistoryOpen: true,
      paletteData: {
        ...makeProps().paletteData,
        commandHistory: [],
        allCommandHistory: allEntries
      }
    })
    await act(async () => {
      view.rerender(<WorkspaceModals {...bot} />)
    })

    expect(snapshotProps.current?.isOpen).toBe(false)
    expect(screen.queryByTestId('project-settings-modal')).not.toBeInTheDocument()
    // The already-open history modal keeps explicit global search available,
    // with no project-scoped entries left over from p1.
    expect(screen.getByTestId('command-history-modal')).toBeInTheDocument()
    expect(historyProps.current?.entries).toEqual([])
    expect(historyProps.current?.allEntries).toEqual(allEntries)
  })
})

describe('useOverlayActions project settings target', () => {
  beforeEach(() => {
    useSettingsModalStore.setState({ view: null, projectId: null })
  })

  it('does not open project settings for bot, group, or empty workspace targets', () => {
    for (const projectId of ['bot:dev', 'group:g1', '', null]) {
      const { result, unmount } = renderHook(() =>
        useOverlayActions({
          setIsCommandPaletteOpen: vi.fn(),
          setIsShortcutMenuOpen: vi.fn(),
          setIsCreateSnapshotModalOpen: vi.fn(),
          setIsCommandHistoryOpen: vi.fn(),
          projectId
        })
      )
      act(() => result.current.handleOpenProjectSettings())
      expect(useSettingsModalStore.getState().view).toBeNull()
      unmount()
    }
  })

  it('opens project settings for a real project workspace', () => {
    const { result } = renderHook(() =>
      useOverlayActions({
        setIsCommandPaletteOpen: vi.fn(),
        setIsShortcutMenuOpen: vi.fn(),
        setIsCreateSnapshotModalOpen: vi.fn(),
        setIsCommandHistoryOpen: vi.fn(),
        projectId: 'p1'
      })
    )
    act(() => result.current.handleOpenProjectSettings())
    expect(useSettingsModalStore.getState().view).toBe('project')
    expect(useSettingsModalStore.getState().projectId).toBeNull()
  })
})
