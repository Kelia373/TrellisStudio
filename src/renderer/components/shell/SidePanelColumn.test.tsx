import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as appSettingsHooks from '@/hooks/use-app-settings'
import { mockAcpSession } from '@/lib/test-utils/acp'
import type { TopRowPlatform, TopRowRoles } from '@/lib/top-row'
import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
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

vi.mock('@/components/bots/BotChatsPanel', () => ({
  BotChatsPanel: ({ botSlug }: { botSlug: string }) => (
    <div data-testid="bot-chats-panel" data-bot={botSlug} />
  )
}))

vi.mock('@/components/bots/BotSettingsPanel', () => ({
  BotSettingsPanel: ({ botSlug, workspaceId }: { botSlug: string; workspaceId: string }) => (
    <div data-testid="bot-settings-panel" data-bot={botSlug} data-workspace={workspaceId} />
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
  useAppSettingsStore.getState().updateSetting('language', 'en')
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

  it('falls back to Explorer for a non-Git project when Changes was remembered', async () => {
    useShellLayoutStore.setState({ status: 'ready', lastColumnTabByProject: { p1: 'changes' } })
    render(<SidePanelColumn activeProject={makeProject({ isGitRepo: false })} />)
    expect(await screen.findByTestId('file-explorer')).toBeInTheDocument()
    expect(screen.queryByTestId('changes-panel')).toBeNull()
  })

  it('shows the removed-worktree notice and falls back Changes to the owning main project', () => {
    useProjectStore.setState({ projects: [makeProject()], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          projectId: '',
          cwd: '/repo/.termul/worktrees/gone/src',
          worktreePath: '/repo/.termul/worktrees/gone',
          worktreeBranch: 'feat/gone'
        })
      },
      sessionIndex: []
    })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:dev',
      root: {
        type: 'leaf',
        id: 'pane-bot',
        tabs: [{ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }],
        activeTabId: 'chat-s1'
      },
      activePaneId: 'pane-bot'
    })
    useShellLayoutStore.setState({
      status: 'ready',
      lastColumnTabByProject: { 'bot:dev': 'changes' },
      sidePanelVisible: true
    })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'bot:dev',
          name: 'Dev',
          path: 'C:/data/bots/dev',
          isGitRepo: false
        })}
      />
    )
    expect(screen.getByTestId('worktree-fallback-notice')).toHaveTextContent(
      'Worktree removed · showing main project'
    )
    act(() => useAppSettingsStore.getState().updateSetting('language', 'zh-CN'))
    expect(screen.getByTestId('worktree-fallback-notice')).toHaveTextContent(
      '原工作区已清理 · 已切回主项目'
    )
    act(() => useAppSettingsStore.getState().updateSetting('language', 'en'))
    expect(screen.getByTestId('worktree-fallback-notice')).toHaveTextContent(
      'Worktree removed · showing main project'
    )
    expect(screen.getByTestId('changes-panel')).toHaveAttribute('data-cwd', '/repo')
    expect(screen.queryByTestId('workspace-context-empty')).toBeNull()
    cleanup()
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotWorkspaceStore.setState({ bots: [] })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('renders the bot views (Home, Chats, Settings) for a bot workspace', async () => {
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
      lastColumnTabByProject: { 'bot:arch': 'chats' }
    })
    render(<SidePanelColumn activeProject={botProject} />)
    expect(await screen.findByTestId('bot-chats-panel')).toHaveAttribute('data-bot', 'arch')
    cleanup()

    useShellLayoutStore.setState({
      lastColumnTabByProject: { 'bot:arch': 'settings' }
    })
    render(<SidePanelColumn activeProject={botProject} />)
    expect(await screen.findByTestId('bot-settings-panel')).toHaveAttribute('data-bot', 'arch')
    expect(screen.getByTestId('bot-settings-panel')).toHaveAttribute('data-workspace', 'bot:arch')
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
      homesByGroup: { g1: { group, items: [], messages: [] } },
      selectedProjectByGroup: { g1: 'p1' }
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
    useBotGroupsStore.setState({ groups: [], homesByGroup: {}, selectedProjectByGroup: {} })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('shows a clear fallback-free state for a group with no explicit mounted project selection', async () => {
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Review crew',
      description: '',
      projectIds: ['p1', 'p2'],
      createdAt: 1,
      updatedAt: 2,
      members: []
    }
    const p2 = makeProject({ id: 'p2', name: 'Two', path: '/repo-b' })
    useProjectStore.setState({ projects: [makeProject(), p2], activeProjectId: 'p1' })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: { group, items: [], messages: [] } },
      selectedProjectByGroup: {}
    })
    useShellLayoutStore.setState({ lastColumnTabByProject: { 'group:g1': 'changes' } })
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
    expect(screen.getByTestId('group-project-switcher')).toBeInTheDocument()
    expect(screen.getByLabelText('Mounted project repository')).toHaveValue('')
    expect(screen.getByTestId('workspace-context-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('file-explorer')).toBeNull()
    expect(screen.queryByTestId('changes-panel')).toBeNull()
    fireEvent.change(screen.getByLabelText('Mounted project repository'), {
      target: { value: 'p2' }
    })
    expect(useBotGroupsStore.getState().selectedProjectByGroup.g1).toBe('p2')
    cleanup()
    useBotGroupsStore.setState({ groups: [], homesByGroup: {}, selectedProjectByGroup: {} })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('renders the selected group project worktree directory and branch, never the first project', () => {
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Review crew',
      description: '',
      projectIds: ['p1', 'p2'],
      createdAt: 1,
      updatedAt: 2,
      members: []
    }
    const p2 = makeProject({
      id: 'p2',
      name: 'Two',
      path: '/repo-b',
      worktrees: [
        {
          id: 'w2',
          name: 'feature-b',
          branch: 'feat/selected',
          path: '/repo-b/.termul/worktrees/feature-b',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      ]
    })
    useProjectStore.setState({ projects: [makeProject(), p2], activeProjectId: 'p1' })
    useBotGroupsStore.setState({
      groups: [group],
      selectedProjectByGroup: { g1: 'p2' }
    })
    useShellLayoutStore.setState({
      lastColumnTabByProject: { 'group:g1': 'changes' },
      worktreePickByProject: { p2: '/repo-b/.termul/worktrees/feature-b' }
    })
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
    expect(screen.getByTestId('changes-panel')).toHaveAttribute(
      'data-cwd',
      '/repo-b/.termul/worktrees/feature-b'
    )
    expect(screen.queryByTestId('workspace-context-bar')).toBeNull()
    cleanup()
    useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('resolves a bot-owned active session worktree for Changes and displays its directory and branch', () => {
    const project = makeProject()
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({
      bots: [
        {
          slug: 'dev',
          name: 'Dev',
          folderPath: 'C:/data/bots/dev'
        } as never
      ]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          cwd: '/repo/.termul/worktrees/feature/src',
          worktreePath: '/repo/.termul/worktrees/feature',
          worktreeBranch: 'feat/x'
        })
      },
      sessionIndex: []
    })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:dev',
      root: {
        type: 'leaf',
        id: 'pane-bot',
        tabs: [{ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }],
        activeTabId: 'chat-s1'
      },
      activePaneId: 'pane-bot'
    })
    useShellLayoutStore.setState({ lastColumnTabByProject: { 'bot:dev': 'changes' } })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'bot:dev',
          name: 'Dev',
          path: 'C:/data/bots/dev',
          isGitRepo: false
        })}
      />
    )
    expect(screen.getByTestId('changes-panel')).toHaveAttribute(
      'data-cwd',
      '/repo/.termul/worktrees/feature'
    )
    expect(screen.queryByTestId('workspace-context-bar')).toBeNull()
    cleanup()
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotWorkspaceStore.setState({ bots: [] })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it.each<[string, Record<string, unknown>]>([
    [
      'a Git tab activated from the chat worktree',
      { type: 'git', id: 'git-wt', cwd: '/repo/.termul/worktrees/feature' }
    ],
    ['a Git History tab at the repo root', { type: 'git-history', id: 'hist-root', cwd: '/repo' }],
    [
      'an associated editor file',
      { type: 'editor', id: 'ed-wt', filePath: '/repo/.termul/worktrees/feature/src/a.ts' }
    ]
  ])('keeps the Bot chat project/worktree for Changes and Explorer after activating %s', (_label, activeTab) => {
    const project = makeProject()
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          cwd: '/repo/.termul/worktrees/feature/src',
          worktreePath: '/repo/.termul/worktrees/feature',
          worktreeBranch: 'feat/x'
        })
      },
      sessionIndex: []
    })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:dev',
      root: {
        type: 'leaf',
        id: 'pane-bot',
        tabs: [{ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }, activeTab],
        activeTabId: String(activeTab.id)
      },
      activePaneId: 'pane-bot'
    })
    useShellLayoutStore.setState({ lastColumnTabByProject: { 'bot:dev': 'changes' } })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'bot:dev',
          name: 'Dev',
          path: 'C:/data/bots/dev',
          isGitRepo: false
        })}
      />
    )
    expect(screen.getByTestId('changes-panel')).toHaveAttribute(
      'data-cwd',
      '/repo/.termul/worktrees/feature'
    )
    expect(screen.queryByTestId('workspace-context-bar')).toBeNull()
    cleanup()
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotWorkspaceStore.setState({ bots: [] })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
    useProjectStore.setState({ projects: [], activeProjectId: '' })
  })

  it('shows a clear state for a bot active session owned by another bot (no project fallback)', () => {
    useProjectStore.setState({ projects: [makeProject()], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'other-bot',
          cwd: '/repo/.termul/worktrees/feature/src',
          worktreePath: '/repo/.termul/worktrees/feature'
        })
      },
      sessionIndex: []
    })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:dev',
      root: {
        type: 'leaf',
        id: 'pane-bot',
        tabs: [{ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }],
        activeTabId: 'chat-s1'
      },
      activePaneId: 'pane-bot'
    })
    useShellLayoutStore.setState({ lastColumnTabByProject: { 'bot:dev': 'explorer' } })
    render(
      <SidePanelColumn
        activeProject={makeProject({
          id: 'bot:dev',
          name: 'Dev',
          path: 'C:/data/bots/dev',
          isGitRepo: false
        })}
      />
    )
    expect(screen.getByTestId('workspace-context-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('file-explorer')).toBeNull()
    expect(screen.queryByTestId('workspace-context-bar')).toBeNull()
    cleanup()
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotWorkspaceStore.setState({ bots: [] })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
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
    useWorkspaceStore.setState({ activeProjectId: 'p1' })
    useShellLayoutStore.setState({ lastColumnTabByProject: { p1: 'github' } })
    render(<SidePanelColumn activeProject={makeProject()} />)
    const close = screen.getByRole('button', { name: 'Close panel' })
    expect(close.getAttribute('title')).toMatch(/^Close panel \(.*B\)$/)
    fireEvent.click(close)
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject.p1).toBe(false)
    expect(useShellLayoutStore.getState().sidePanelVisible).toBe(true)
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

    it('renders SidePanelHeader with WindowControlsInset above Bot Explorer empty state', () => {
      useShellLayoutStore.setState({ lastColumnTabByProject: { 'bot:dev': 'explorer' } })
      useProjectStore.setState({ projects: [makeProject()], activeProjectId: 'p1' })
      useBotWorkspaceStore.setState({
        bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
      })
      useAcpStore.setState({
        sessions: {
          s1: mockAcpSession({
            id: 's1',
            botSlug: 'other-bot',
            cwd: '/repo/.termul/worktrees/feature/src',
            worktreePath: '/repo/.termul/worktrees/feature'
          })
        },
        sessionIndex: []
      })
      useWorkspaceStore.setState({
        activeProjectId: 'bot:dev',
        root: {
          type: 'leaf',
          id: 'pane-bot',
          tabs: [{ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }],
          activeTabId: 'chat-s1'
        },
        activePaneId: 'pane-bot'
      })
      render(
        <TopRowProvider
          roles={{ ...roles, controlsOwner: 'right-panel' }}
          platform={{ dragRegions: true, windowControls: true, trafficLights: false }}
        >
          <SidePanelColumn
            activeProject={makeProject({
              id: 'bot:dev',
              name: 'Dev',
              path: 'C:/data/bots/dev',
              isGitRepo: false
            })}
          />
        </TopRowProvider>
      )
      const header = screen.getByTestId('side-panel-header')
      const empty = screen.getByTestId('workspace-context-empty')
      expect(within(header).getByTestId('window-controls-inset')).toBeInTheDocument()
      expect(header.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      cleanup()
      useAcpStore.setState({ sessions: {}, sessionIndex: [] })
      useBotWorkspaceStore.setState({ bots: [] })
      useWorkspaceStore.setState({
        activeProjectId: '',
        root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
        activePaneId: 'pane-1'
      })
      useProjectStore.setState({ projects: [], activeProjectId: '' })
    })

    it('keeps group mounted-repo switcher below FileExplorer so it never overlaps the top row', async () => {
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
        homesByGroup: { g1: { group, items: [], messages: [] } },
        selectedProjectByGroup: { g1: 'p1' }
      })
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
      const explorer = await screen.findByTestId('file-explorer')
      const switcher = screen.getByTestId('group-project-switcher')
      expect(
        explorer.compareDocumentPosition(switcher) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      cleanup()
      useBotGroupsStore.setState({ groups: [], homesByGroup: {}, selectedProjectByGroup: {} })
      useProjectStore.setState({ projects: [], activeProjectId: '' })
    })
  })
})
