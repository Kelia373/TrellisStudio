import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as appSettingsHooks from '@/hooks/use-app-settings'
import { mockAcpSession } from '@/lib/test-utils/acp'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import {
  emptyBotSettingsDraftScope,
  resetBotSettingsDraftsForTests,
  useBotSettingsDraftStore
} from '@/stores/bot-settings-draft-store'
import {
  resetBotSettingsDrillForTests,
  useBotSettingsDrillStore
} from '@/stores/bot-settings-drill-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useGitStatusStore } from '@/stores/git-status-store'
import { useProjectStore } from '@/stores/project-store'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import { ShellToolStrip } from './ShellToolStrip'

const { tauriRef, macRef, mockLog, refreshWorkingCopy } = vi.hoisted(() => ({
  tauriRef: { current: true },
  macRef: { current: false },
  mockLog: vi.fn(() => Promise.resolve()),
  refreshWorkingCopy: vi.fn(() => Promise.resolve())
}))

vi.mock('@/lib/tauri-runtime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isTauriContext: () => tauriRef.current
}))
vi.mock('@/lib/platform', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get isMac() {
    return macRef.current
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: mockLog }))
vi.mock('@/components/RemoteAccessPopover', () => ({
  RemoteAccessPopover: () => <button type="button">Remote terminal access</button>
}))
vi.mock('@/components/ServerQrPopover', () => ({
  ServerQrPopover: () => <button type="button">Show server QR code</button>
}))
vi.mock('@/components/ConnectionStatusIndicator', () => ({
  ConnectionStatusIndicator: () => <span role="status" aria-label="Connected" />
}))

const updatePanelVisibility = vi.fn((panel: string, visible: boolean) => {
  if (panel === 'fileExplorerVisible') useShellLayoutStore.setState({ sidePanelVisible: visible })
  return Promise.resolve()
})

const project = { id: 'p1', name: 'One', path: '/repo', isGitRepo: true } as Project

function renderStrip(overrides: Partial<React.ComponentProps<typeof ShellToolStrip>> = {}): {
  onNewTerminal: ReturnType<typeof vi.fn>
  onNewBrowserTab: ReturnType<typeof vi.fn>
} {
  const onNewTerminal = vi.fn()
  const onNewBrowserTab = vi.fn()
  render(
    <ShellToolStrip
      activeProject={project}
      sshOpen={false}
      onNewTerminal={onNewTerminal}
      onNewBrowserTab={onNewBrowserTab}
      {...overrides}
    />
  )
  return { onNewTerminal, onNewBrowserTab }
}

const strip = () => screen.getByRole('toolbar', { name: 'Tools' })
const button = (name: string) => within(strip()).getByRole('button', { name })
const layout = () => useShellLayoutStore.getState()

beforeEach(() => {
  vi.clearAllMocks()
  tauriRef.current = true
  macRef.current = false
  resetShellLayoutStoreForTests()
  resetBotSettingsDrillForTests()
  resetBotSettingsDraftsForTests()
  useShellLayoutStore.setState({ status: 'ready' })
  useGitStatusStore.setState({ statuses: {}, refreshWorkingCopy } as never)
  useAcpStore.setState({ sessions: {}, sessionIndex: [] })
  useBotWorkspaceStore.setState({ bots: [] })
  useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
  useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
  useWorkspaceStore.setState({
    activeProjectId: '',
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1'
  })
  vi.spyOn(appSettingsHooks, 'useUpdatePanelVisibility').mockReturnValue(updatePanelVisibility)
})

describe('ShellToolStrip', () => {
  it('hides the project views while a quick chat is open and keeps the tab buttons', () => {
    useQuickChatStore.setState({ view: { mode: 'chat', sessionId: 'quick-1' } })
    const { onNewTerminal } = renderStrip()
    for (const name of ['Explorer', 'Changes', 'GitHub']) {
      expect(within(strip()).queryByRole('button', { name })).not.toBeInTheDocument()
    }
    fireEvent.click(within(strip()).getByRole('button', { name: /New terminal/ }))
    expect(onNewTerminal).toHaveBeenCalled()
    useQuickChatStore.setState({ view: { mode: 'closed' } })
    cleanup()
    renderStrip()
    expect(within(strip()).getByRole('button', { name: /Explorer/ })).toBeInTheDocument()
  })

  it('starts below the window controls on Windows/Linux desktop only', () => {
    renderStrip()
    expect(strip()).toHaveClass('pt-[50px]')
    cleanup()

    macRef.current = true
    renderStrip()
    expect(strip()).not.toHaveClass('pt-[50px]')
    cleanup()

    macRef.current = false
    tauriRef.current = false
    renderStrip()
    expect(strip()).not.toHaveClass('pt-[50px]')
  })

  it('shows Explorer, Notes, Changes, GitHub on top and Terminal, Browser, Remote access pinned', () => {
    renderStrip()
    const [top, bottom] = within(strip()).getAllByRole('group')
    expect(
      within(top)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label'))
    ).toEqual(['Explorer', 'Notes', 'Changes', 'GitHub'])
    expect(
      within(bottom)
        .getAllByRole('button')
        .map((b) => b.textContent || b.getAttribute('aria-label'))
    ).toEqual(['New terminal', 'New browser tab', 'Remote terminal access'])
  })

  it('hides Changes for a non-Git project without a status refresh and reveals it for a Git tree', () => {
    const nonGit = {
      ...project,
      id: 'plain',
      name: 'Plain',
      path: '/plain',
      isGitRepo: false
    } as Project
    useProjectStore.setState({ projects: [nonGit], activeProjectId: 'plain' })
    refreshWorkingCopy.mockClear()
    renderStrip({ activeProject: nonGit })
    expect(within(strip()).queryByRole('button', { name: 'Changes' })).toBeNull()
    expect(refreshWorkingCopy).not.toHaveBeenCalled()
    cleanup()

    const gitProject = { ...nonGit, isGitRepo: true } as Project
    useProjectStore.setState({ projects: [gitProject], activeProjectId: 'plain' })
    renderStrip({ activeProject: gitProject })
    expect(button('Changes')).toBeEnabled()
    expect(refreshWorkingCopy).toHaveBeenCalledWith('/plain')
  })

  it('shows the Bot views in order, hides Git and GitHub, and remembers the bot view', () => {
    const botProject = {
      id: 'bot:arch',
      name: '架构Bot',
      path: 'C:/data/bots/arch',
      isGitRepo: false
    } as Project
    useShellLayoutStore.setState({ sidePanelVisible: true })
    renderStrip({ activeProject: botProject })
    const [top] = within(strip()).getAllByRole('group')
    expect(
      within(top)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label'))
    ).toEqual(['Explorer', 'Notes', 'Items', 'Chats', 'Settings'])
    expect(within(strip()).queryByRole('button', { name: 'Tools' })).toBeNull()
    expect(within(strip()).queryByRole('button', { name: 'Changes' })).toBeNull()
    expect(within(strip()).queryByRole('button', { name: 'GitHub' })).toBeNull()
    expect(button('Explorer')).toHaveClass('keycap')

    fireEvent.click(button('Chats'))
    expect(layout().lastColumnTabByProject).toEqual({ 'bot:arch': 'chats' })
    expect(button('Chats')).toHaveClass('keycap')
    expect(button('Explorer')).not.toHaveClass('keycap')
  })

  it('falls back to Explorer when a remembered view is not in the active workspace', () => {
    const botProject = {
      id: 'bot:arch',
      name: '架构Bot',
      path: 'C:/data/bots/arch',
      isGitRepo: false
    } as Project
    useShellLayoutStore.setState({
      sidePanelVisible: true,
      lastColumnTabByProject: { 'bot:arch': 'github' }
    })
    renderStrip({ activeProject: botProject })
    expect(button('Explorer')).toHaveClass('keycap')
    expect(within(strip()).queryByRole('button', { name: 'GitHub' })).toBeNull()
  })

  it('opens the right panel on a view for this workspace and the same click closes it', () => {
    renderStrip()
    expect(button('Changes')).not.toHaveClass('keycap')

    fireEvent.click(button('Changes'))
    expect(layout().lastColumnTabByProject).toEqual({ p1: 'changes' })
    expect(layout().sidePanelVisibleByProject.p1).toBe(true)
    expect(layout().sidePanelVisible).toBe(false)
    expect(button('Changes')).toHaveClass('keycap')
    expect(button('Changes')).toHaveAttribute('aria-pressed', 'true')
    expect(button('Explorer')).not.toHaveClass('keycap')

    fireEvent.click(button('Changes'))
    expect(layout().sidePanelVisibleByProject.p1).toBe(false)
    expect(button('Changes')).not.toHaveClass('keycap')
  })

  it('switches views while the panel stays open', () => {
    useShellLayoutStore.setState({ sidePanelVisible: true })
    renderStrip()
    // Explorer is the default view.
    expect(button('Explorer')).toHaveClass('keycap')
    fireEvent.click(button('GitHub'))
    expect(layout().lastColumnTabByProject).toEqual({ p1: 'github' })
    expect(layout().sidePanelVisible).toBe(true)
    expect(button('GitHub')).toHaveClass('keycap')
  })

  it('restores each workspace view and open state independently without touching the global default', () => {
    const archProject = {
      id: 'bot:arch',
      name: 'Arch Bot',
      path: 'C:/data/bots/arch',
      isGitRepo: false
    } as Project
    const uiProject = {
      id: 'bot:ui',
      name: 'UI Bot',
      path: 'C:/data/bots/ui',
      isGitRepo: false
    } as Project
    useShellLayoutStore.setState({ sidePanelVisible: false })
    renderStrip({ activeProject: archProject })
    fireEvent.click(button('Settings'))
    expect(layout().lastColumnTabByProject['bot:arch']).toBe('settings')
    expect(layout().sidePanelVisibleByProject['bot:arch']).toBe(true)
    expect(button('Settings')).toHaveClass('keycap')
    cleanup()

    renderStrip({ activeProject: uiProject })
    expect(button('Settings')).not.toHaveClass('keycap')
    fireEvent.click(button('Settings'))
    expect(layout().lastColumnTabByProject['bot:ui']).toBe('settings')
    expect(layout().sidePanelVisibleByProject['bot:ui']).toBe(true)
    fireEvent.click(button('Explorer'))
    expect(layout().lastColumnTabByProject['bot:ui']).toBe('explorer')
    cleanup()

    renderStrip({ activeProject: archProject })
    expect(button('Settings')).toHaveClass('keycap')
    expect(layout().sidePanelVisibleByProject['bot:arch']).toBe(true)
    expect(layout().sidePanelVisibleByProject['bot:ui']).toBe(true)
    expect(layout().sidePanelVisible).toBe(false)
  })

  describe('Bot Settings root reset (item 220)', () => {
    const botProject = {
      id: 'bot:arch',
      name: '架构Bot',
      path: 'C:/data/bots/arch',
      isGitRepo: false
    } as Project

    it('returns to the Bot Settings root when switching from another tab', () => {
      useShellLayoutStore.setState({
        sidePanelVisibleByProject: { 'bot:arch': true },
        lastColumnTabByProject: { 'bot:arch': 'home' },
        botSettingsPageByProject: { 'bot:arch': 'tools' }
      })
      useBotSettingsDrillStore.setState({ viewByWorkspace: { 'bot:arch': 'tools' } })
      renderStrip({ activeProject: botProject })

      fireEvent.click(button('Settings'))

      expect(layout().lastColumnTabByProject['bot:arch']).toBe('settings')
      expect(layout().sidePanelVisibleByProject['bot:arch']).toBe(true)
      expect(layout().botSettingsPageByProject['bot:arch']).toBeUndefined()
      expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:arch']).toBe('root')
    })

    it('returns to the Bot Settings root when reopening a hidden panel', () => {
      useShellLayoutStore.setState({
        sidePanelVisibleByProject: { 'bot:arch': false },
        lastColumnTabByProject: { 'bot:arch': 'settings' },
        botSettingsPageByProject: { 'bot:arch': 'soul' }
      })
      useBotSettingsDrillStore.setState({ viewByWorkspace: { 'bot:arch': 'soul' } })
      renderStrip({ activeProject: botProject })

      fireEvent.click(button('Settings'))

      expect(layout().lastColumnTabByProject['bot:arch']).toBe('settings')
      expect(layout().sidePanelVisibleByProject['bot:arch']).toBe(true)
      expect(layout().botSettingsPageByProject['bot:arch']).toBeUndefined()
      expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:arch']).toBe('root')
    })

    it('returns a visible settings subpage to root without closing the panel', () => {
      useShellLayoutStore.setState({
        sidePanelVisibleByProject: { 'bot:arch': true },
        lastColumnTabByProject: { 'bot:arch': 'settings' },
        botSettingsPageByProject: { 'bot:arch': 'tools' }
      })
      useBotSettingsDrillStore.setState({ viewByWorkspace: { 'bot:arch': 'tools' } })
      renderStrip({ activeProject: botProject })

      fireEvent.click(button('Settings'))

      expect(layout().sidePanelVisibleByProject['bot:arch']).toBe(true)
      expect(layout().lastColumnTabByProject['bot:arch']).toBe('settings')
      expect(layout().botSettingsPageByProject['bot:arch']).toBeUndefined()
      expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:arch']).toBe('root')
      expect(button('Settings')).toHaveClass('keycap')
    })

    it('collapses the panel when Settings is already at root', () => {
      useShellLayoutStore.setState({
        sidePanelVisibleByProject: { 'bot:arch': true },
        lastColumnTabByProject: { 'bot:arch': 'settings' }
      })
      useBotSettingsDrillStore.setState({ viewByWorkspace: { 'bot:arch': 'root' } })
      renderStrip({ activeProject: botProject })

      fireEvent.click(button('Settings'))

      expect(layout().sidePanelVisibleByProject['bot:arch']).toBe(false)
      expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:arch']).toBe('root')
      expect(button('Settings')).not.toHaveClass('keycap')
    })

    it('keeps unsaved drafts when the strip returns Settings to root', () => {
      const dirtyScope = {
        ...emptyBotSettingsDraftScope('arch', null),
        hasManifestChanges: true,
        soulDirty: true
      }
      useShellLayoutStore.setState({
        sidePanelVisibleByProject: { 'bot:arch': true },
        lastColumnTabByProject: { 'bot:arch': 'settings' },
        botSettingsPageByProject: { 'bot:arch': 'soul' }
      })
      useBotSettingsDrillStore.setState({ viewByWorkspace: { 'bot:arch': 'soul' } })
      useBotSettingsDraftStore.setState({ scopes: { 'bot:arch': dirtyScope } })
      renderStrip({ activeProject: botProject })

      fireEvent.click(button('Settings'))

      expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:arch']).toBe('root')
      expect(useBotSettingsDraftStore.getState().scopes['bot:arch']).toEqual(dirtyScope)
    })
  })

  it('logs the panel toggle under the Shell source', () => {
    renderStrip()
    fireEvent.click(button('Explorer'))
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        source: 'Shell',
        message: '[shell] right panel shows explorer via strip'
      })
    )
  })

  it('shows the changed-file count as a blue badge on Changes', () => {
    useGitStatusStore.setState({
      statuses: {
        '/repo': [
          { path: 'a.ts', status: 'modified', staged: false },
          { path: 'b.ts', status: 'untracked', staged: false }
        ]
      }
    } as never)
    renderStrip()
    const badge = within(button('Changes')).getByTestId('tool-strip-changes-badge')
    expect(badge).toHaveTextContent('2')
    expect(badge).toHaveClass('bg-primary-fill', 'absolute', 'h-4', 'min-w-4')
  })

  it('tracks the working copy so the count loads while the panel is hidden', () => {
    renderStrip()
    expect(refreshWorkingCopy).toHaveBeenCalledWith('/repo')
  })

  it('opens a new terminal and a new browser tab on every click, and logs each', () => {
    const { onNewTerminal, onNewBrowserTab } = renderStrip()
    fireEvent.click(button('New terminal'))
    fireEvent.click(button('New terminal'))
    fireEvent.click(button('New browser tab'))
    fireEvent.click(button('New browser tab'))
    expect(onNewTerminal).toHaveBeenCalledTimes(2)
    expect(onNewBrowserTab).toHaveBeenCalledTimes(2)
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'Shell', message: '[shell] strip opens a terminal tab' })
    )
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'Shell', message: '[shell] strip opens a browser tab' })
    )
  })

  it('on web: no Browser and no Remote access, server QR popover + connection lamp instead', () => {
    tauriRef.current = false
    renderStrip()
    expect(within(strip()).queryByRole('button', { name: 'New browser tab' })).toBeNull()
    expect(within(strip()).queryByText('Remote terminal access')).toBeNull()
    expect(within(strip()).getByRole('button', { name: 'Show server QR code' })).toBeInTheDocument()
    expect(within(strip()).getByRole('status', { name: 'Connected' })).toBeInTheDocument()
  })

  it('in SSH mode: Explorer toggles the panel, the git views and new tabs are off', () => {
    renderStrip({ sshOpen: true })
    for (const name of ['Changes', 'GitHub', 'New terminal', 'New browser tab']) {
      expect(button(name)).toBeDisabled()
    }
    fireEvent.click(button('Explorer'))
    expect(layout().sidePanelVisibleByProject.p1).toBe(true)
    expect(layout().lastColumnTabByProject).toEqual({})
    expect(button('Explorer')).toHaveClass('keycap')
  })

  it('disables every view and new tab without a project folder', () => {
    renderStrip({ activeProject: undefined })
    for (const name of ['Explorer', 'Changes', 'GitHub', 'New terminal', 'New browser tab']) {
      expect(button(name)).toBeDisabled()
    }
  })

  describe('associated project contexts (#106)', () => {
    const WT = '/repo/.termul/worktrees/feature'
    const botProject = {
      id: 'bot:dev',
      name: 'Dev',
      path: 'C:/data/bots/dev',
      isGitRepo: false
    } as Project

    function seedBotSession(botSlug: string, cwd = `${WT}/src`): void {
      useProjectStore.setState({
        projects: [
          {
            ...project,
            worktrees: [
              {
                id: 'w1',
                name: 'feature',
                branch: 'feat/x',
                path: WT,
                createdAt: '2026-01-01T00:00:00.000Z'
              }
            ]
          }
        ],
        activeProjectId: 'p1'
      })
      useBotWorkspaceStore.setState({
        bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
      })
      useAcpStore.setState({
        sessions: { s1: mockAcpSession({ id: 's1', botSlug, cwd, worktreePath: WT }) },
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
      useShellLayoutStore.setState({ sidePanelVisible: true })
    }

    it('shows Changes with the actual worktree count for a bot-owned session', () => {
      seedBotSession('dev')
      useGitStatusStore.setState({
        statuses: {
          [WT]: [{ path: 'a.ts', status: 'modified', staged: false }]
        },
        refreshWorkingCopy
      } as never)
      renderStrip({ activeProject: botProject })
      const changes = button('Changes')
      expect(changes).toBeEnabled()
      expect(within(changes).getByTestId('tool-strip-changes-badge')).toHaveTextContent('1')
      expect(refreshWorkingCopy).toHaveBeenCalledWith(WT)
      expect(refreshWorkingCopy).not.toHaveBeenCalledWith('/repo')
      fireEvent.click(changes)
      expect(layout().lastColumnTabByProject).toEqual({ 'bot:dev': 'changes' })
    })

    it('hides Changes for a project-less bot and for an unowned session', () => {
      renderStrip({ activeProject: botProject })
      expect(within(strip()).queryByRole('button', { name: 'Changes' })).toBeNull()
      cleanup()

      seedBotSession('someone-else')
      refreshWorkingCopy.mockClear()
      renderStrip({ activeProject: botProject })
      expect(within(strip()).queryByRole('button', { name: 'Changes' })).toBeNull()
      expect(refreshWorkingCopy).not.toHaveBeenCalledWith(WT)
      expect(refreshWorkingCopy).not.toHaveBeenCalledWith('/repo')
    })

    it('hides Changes for a Bot session on a non-Git project and never probes Git', () => {
      useProjectStore.setState({
        projects: [{ ...project, id: 'p1', path: '/plain', isGitRepo: false }],
        activeProjectId: 'p1'
      })
      useBotWorkspaceStore.setState({
        bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
      })
      useAcpStore.setState({
        sessions: {
          s1: mockAcpSession({ id: 's1', botSlug: 'dev', projectId: '', cwd: '/plain' })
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
      refreshWorkingCopy.mockClear()
      renderStrip({ activeProject: botProject })
      expect(within(strip()).queryByRole('button', { name: 'Changes' })).toBeNull()
      expect(refreshWorkingCopy).not.toHaveBeenCalled()
      cleanup()
    })

    it('falls back Changes to the owning main project when a Bot session worktree was removed', () => {
      const gone = '/repo/.termul/worktrees/gone'
      useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
      useBotWorkspaceStore.setState({
        bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
      })
      useAcpStore.setState({
        sessions: {
          s1: mockAcpSession({
            id: 's1',
            botSlug: 'dev',
            projectId: '',
            cwd: `${gone}/src`,
            worktreePath: gone,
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
      refreshWorkingCopy.mockClear()
      renderStrip({ activeProject: botProject })
      expect(button('Changes')).toBeEnabled()
      expect(refreshWorkingCopy).toHaveBeenCalledWith('/repo')
      expect(refreshWorkingCopy).not.toHaveBeenCalledWith(gone)
    })

    it('shows Changes for a group only with an explicitly selected mounted project', () => {
      const p2 = {
        id: 'p2',
        name: 'Two',
        path: '/repo-b',
        isGitRepo: true,
        gitBranch: 'main'
      } as Project
      useProjectStore.setState({ projects: [project, p2], activeProjectId: 'p1' })
      useBotGroupsStore.setState({
        groups: [
          {
            id: 'g1',
            slug: 'crew',
            name: 'Crew',
            description: '',
            projectIds: ['p1', 'p2'],
            createdAt: 1,
            updatedAt: 1,
            members: []
          }
        ],
        selectedProjectByGroup: {}
      })
      useWorkspaceStore.setState({ activeProjectId: 'group:g1' })
      const groupProject = {
        id: 'group:g1',
        name: 'Crew',
        path: '',
        isGitRepo: false
      } as Project
      refreshWorkingCopy.mockClear()
      renderStrip({ activeProject: groupProject })
      expect(within(strip()).queryByRole('button', { name: 'Changes' })).toBeNull()
      expect(refreshWorkingCopy).not.toHaveBeenCalledWith('/repo')
      cleanup()

      useBotGroupsStore.setState({ selectedProjectByGroup: { g1: 'p2' } })
      renderStrip({ activeProject: groupProject })
      expect(button('Changes')).toBeEnabled()
      expect(refreshWorkingCopy).toHaveBeenCalledWith('/repo-b')
      expect(refreshWorkingCopy).not.toHaveBeenCalledWith('/repo')
    })
  })
})
