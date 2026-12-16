import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as appSettingsHooks from '@/hooks/use-app-settings'
import type { TopRowPlatform, TopRowRoles } from '@/lib/top-row'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import type { Project } from '@/types/project'
import { SidePanelColumn } from './SidePanelColumn'
import { TopRowProvider } from './top-row-context'

vi.mock('@/components/file-explorer/FileExplorer', () => ({
  FileExplorer: () => <div data-testid="file-explorer" />
}))

vi.mock('@/components/github/GithubPanel', () => ({
  GithubPanel: ({ cwd, projectId }: { cwd: string; projectId: string }) => (
    <div data-testid="github-panel" data-cwd={cwd} data-project={projectId} />
  )
}))

// The Changes view draws its own header (ChangesPanel.test covers it).
vi.mock('./ChangesPanel', () => ({
  ChangesPanel: ({ cwd }: { cwd: string }) => <div data-testid="changes-panel" data-cwd={cwd} />
}))

vi.mock('@/components/bots/BotHomePanel', () => ({
  BotHomePanel: ({ botSlug }: { botSlug: string }) => (
    <div data-testid="bot-home-panel" data-bot={botSlug} />
  )
}))

vi.mock('@/components/bots/GroupHomePanel', () => ({
  GroupHomePanel: ({ groupId }: { groupId: string }) => (
    <div data-testid="group-home-panel" data-group={groupId} />
  )
}))

vi.mock('@/components/bots/BotConnectorsPanel', () => ({
  BotConnectorsPanel: ({ botSlug }: { botSlug: string }) => (
    <div data-testid="bot-connectors-panel" data-bot={botSlug} />
  )
}))

vi.mock('@/components/bots/BotChatsPanel', () => ({
  BotChatsPanel: ({ botSlug }: { botSlug: string }) => (
    <div data-testid="bot-chats-panel" data-bot={botSlug} />
  )
}))

const updatePanelVisibility = vi.fn(() => Promise.resolve())

const makeProject = (overrides: Partial<Project> = {}): Project =>
  ({
    id: 'p1',
    name: 'One',
    path: '/repo',
    color: 'blue',
    isGitRepo: true,
    worktrees: [
      {
        id: 'w1',
        name: 'feature',
        branch: 'feat/x',
        path: '/repo/.termul/worktrees/feature',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    ],
    ...overrides
  }) as Project

beforeEach(() => {
  vi.clearAllMocks()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({ status: 'ready', sidePanelVisible: true })
  vi.spyOn(appSettingsHooks, 'useUpdatePanelVisibility').mockReturnValue(updatePanelVisibility)
})

describe('SidePanelColumn', () => {
  it('shows Explorer by default, with no tab track and no Workspace switcher', async () => {
    render(<SidePanelColumn activeProject={makeProject()} />)
    expect(await screen.findByTestId('file-explorer')).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull()
  })

  it('renders the view the strip picked, under its 44px Paper header', async () => {
    useShellLayoutStore.setState({ lastColumnTabByProject: { p1: 'github' } })
    render(<SidePanelColumn activeProject={makeProject()} />)
    const header = screen.getByTestId('side-panel-header')
    expect(header).toHaveClass('h-11', 'border-b-[0.5px]', 'border-border', 'pl-3', 'pr-2')
    expect(within(header).getByRole('heading', { name: 'GitHub' })).toHaveClass(
      'text-2xs',
      'font-medium',
      'text-foreground'
    )
    expect(await screen.findByTestId('github-panel')).toHaveAttribute('data-cwd', '/repo')
  })

  it('renders the Changes panel for the picked working copy', () => {
    useShellLayoutStore.setState({
      lastColumnTabByProject: { p1: 'changes' },
      worktreePickByProject: { p1: '/repo/.termul/worktrees/feature' }
    })
    render(<SidePanelColumn activeProject={makeProject()} />)
    expect(screen.queryByTestId('side-panel-header')).toBeNull()
    expect(screen.getByTestId('changes-panel')).toHaveAttribute(
      'data-cwd',
      '/repo/.termul/worktrees/feature'
    )
  })

  it('renders the bot views (Home, Connectors, Chats) for a bot workspace', async () => {
    const botProject = makeProject({
      id: 'bot:arch',
      name: '架构Bot',
      path: 'C:/data/bots/arch',
      isGitRepo: false
    })
    useShellLayoutStore.setState({
      lastColumnTabByProject: { 'bot:arch': 'home' }
    })
    render(<SidePanelColumn activeProject={botProject} />)
    expect(await screen.findByTestId('bot-home-panel')).toHaveAttribute('data-bot', 'arch')
    cleanup()

    useShellLayoutStore.setState({
      lastColumnTabByProject: { 'bot:arch': 'connectors' }
    })
    render(<SidePanelColumn activeProject={botProject} />)
    expect(await screen.findByTestId('bot-connectors-panel')).toHaveAttribute('data-bot', 'arch')
    cleanup()

    useShellLayoutStore.setState({
      lastColumnTabByProject: { 'bot:arch': 'chats' }
    })
    render(<SidePanelColumn activeProject={botProject} />)
    expect(await screen.findByTestId('bot-chats-panel')).toHaveAttribute('data-bot', 'arch')
  })

  it('renders group Home and a mounted project repo switcher in Explorer', async () => {
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Review crew',
      description: '',
      projectIds: ['p1'],
      createdAt: 1,
      updatedAt: 2,
      members: []
    }
    useProjectStore.setState({ projects: [makeProject()], activeProjectId: 'p1' })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: { group, items: [], messages: [] } }
    })
    useShellLayoutStore.setState({ lastColumnTabByProject: { 'group:g1': 'home' } })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'group:g1',
          name: 'Review crew',
          path: '/repo',
          isGitRepo: true
        })}
      />
    )
    expect(await screen.findByTestId('group-home-panel')).toHaveAttribute('data-group', 'g1')
    cleanup()

    useShellLayoutStore.setState({ lastColumnTabByProject: { 'group:g1': 'explorer' } })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'group:g1',
          name: 'Review crew',
          path: '/repo',
          isGitRepo: true
        })}
      />
    )
    expect(await screen.findByTestId('group-project-switcher')).toBeInTheDocument()
    expect(screen.getByLabelText('Mounted project repository')).toHaveValue('p1')
    expect(screen.getByTestId('file-explorer')).toBeInTheDocument()
    useBotGroupsStore.setState({ groups: [], homesByGroup: {} })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('falls back to Explorer when a remembered view is not visible in the workspace', async () => {
    // Project row carrying a bot-only view.
    useShellLayoutStore.setState({ lastColumnTabByProject: { p1: 'chats' } })
    render(<SidePanelColumn activeProject={makeProject()} />)
    expect(await screen.findByTestId('file-explorer')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-chats-panel')).toBeNull()
    cleanup()

    // Bot row carrying a project-only view (Git).
    useShellLayoutStore.setState({ lastColumnTabByProject: { 'bot:arch': 'changes' } })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'bot:arch',
          name: '架构Bot',
          path: 'C:/data/bots/arch',
          isGitRepo: false
        })}
      />
    )
    expect(await screen.findByTestId('file-explorer')).toBeInTheDocument()
    expect(screen.queryByTestId('changes-panel')).toBeNull()
  })

  it('closes the panel from the header Close button', () => {
    useShellLayoutStore.setState({ lastColumnTabByProject: { p1: 'github' } })
    render(<SidePanelColumn activeProject={makeProject()} />)
    const close = screen.getByRole('button', { name: 'Close panel' })
    expect(close.getAttribute('title')).toMatch(/^Close panel \(.*B\)$/)
    fireEvent.click(close)
    expect(updatePanelVisibility).toHaveBeenCalledWith('fileExplorerVisible', false)
  })

  describe('top row', () => {
    const roles: TopRowRoles = {
      topEdgeLeafIds: new Set(),
      rightmostLeafId: null,
      leftmostLeafId: null,
      controlsOwner: 'pane',
      showPanelOwner: 'pane'
    }
    const renderWith = (platform: TopRowPlatform, owner: TopRowRoles['controlsOwner'] = 'pane') => {
      useShellLayoutStore.setState({ lastColumnTabByProject: { p1: 'github' } })
      render(
        <TopRowProvider roles={{ ...roles, controlsOwner: owner }} platform={platform}>
          <SidePanelColumn activeProject={makeProject()} />
        </TopRowProvider>
      )
      return screen.getByTestId('side-panel-header')
    }

    it('marks the header as a drag region on desktop, never the Close button', () => {
      const header = renderWith({ dragRegions: true, windowControls: false, trafficLights: true })
      expect(header).toHaveAttribute('data-tauri-drag-region')
      expect(screen.getByRole('button', { name: 'Close panel' })).not.toHaveAttribute(
        'data-tauri-drag-region'
      )
    })

    it('has no drag region on web', () => {
      const header = renderWith({ dragRegions: false, windowControls: false, trafficLights: false })
      expect(header).not.toHaveAttribute('data-tauri-drag-region')
    })

    it('ends with the window controls spacer on Windows/Linux while it owns them', () => {
      const windows = { dragRegions: true, windowControls: true, trafficLights: false }
      const header = renderWith(windows, 'right-panel')
      const spacer = screen.getByTestId('window-controls-inset')
      expect(header.lastElementChild).toBe(spacer)
      expect(screen.queryByTestId('window-controls')).toBeNull()
    })

    it('has no spacer while the main area owns the controls, or on macOS', () => {
      renderWith({ dragRegions: true, windowControls: true, trafficLights: false }, 'pane')
      expect(screen.queryByTestId('window-controls-inset')).toBeNull()
    })
  })
})
