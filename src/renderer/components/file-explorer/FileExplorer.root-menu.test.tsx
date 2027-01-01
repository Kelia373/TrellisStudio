import type { DirectoryEntry } from '@shared/types/filesystem.types'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { fs, opener } = vi.hoisted(() => ({
  fs: {
    readDirectory: vi.fn(),
    watchDirectory: vi.fn(),
    unwatchDirectory: vi.fn(),
    searchContentStreamCancel: vi.fn(async () => ({ success: true })),
    searchFileNamesStreamCancel: vi.fn(async () => ({ success: true })),
    searchContentStreamStart: vi.fn(),
    searchFileNamesStreamStart: vi.fn(),
    onSearchContentBatch: vi.fn(() => () => {}),
    onSearchContentDone: vi.fn(() => () => {}),
    onSearchFileNamesBatch: vi.fn(() => () => {}),
    onSearchFileNamesDone: vi.fn(() => () => {}),
    copyFile: vi.fn(),
    getFileInfo: vi.fn(),
    createDirectory: vi.fn(),
    renameFile: vi.fn(),
    deletePath: vi.fn(),
    createFile: vi.fn()
  },
  opener: {
    openWithExternalApp: vi.fn(),
    revealInFileManager: vi.fn(),
    openUrlWithSystemBrowser: vi.fn()
  }
}))

const { mockOpenTerminalAtCwd, mockGitGetStatus } = vi.hoisted(() => ({
  mockOpenTerminalAtCwd: vi.fn(),
  mockGitGetStatus: vi.fn(async () => [])
}))

vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => true }))
vi.mock('@/lib/api', () => ({
  filesystemApi: fs,
  clipboardApi: { writeText: vi.fn(async () => undefined) },
  openerApi: opener
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/lib/git-api', () => ({ gitApi: { getStatus: mockGitGetStatus } }))
vi.mock('@/lib/terminal-spawn', () => ({ openTerminalAtCwd: mockOpenTerminalAtCwd }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))

import { useProjectRootWatch } from '@/layouts/workspace-layout/use-project-root-watch'
import { getWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import { FileExplorer } from './FileExplorer'

const ROOT_ENTRY: DirectoryEntry = {
  name: 'a.ts',
  path: '/repo/a.ts',
  type: 'file',
  extension: '.ts',
  size: 1,
  modifiedAt: 1
}

const PROJECT: Project = {
  id: 'p1',
  name: 'One',
  color: 'blue',
  path: '/repo',
  isGitRepo: true,
  worktrees: [
    {
      id: 'w1',
      name: 'feature',
      branch: 'feat/x',
      path: '/repo/.termul/worktrees/feature',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
  ]
}

const PROJECT_TWO: Project = {
  ...PROJECT,
  id: 'p2',
  name: 'Two',
  path: '/repo-two',
  worktrees: [
    {
      id: 'w2',
      name: 'feature-two',
      branch: 'feat/y',
      path: '/repo-two/.termul/worktrees/feature',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
  ]
}

function resetStores(rootPath = '/repo', entries: DirectoryEntry[] = [ROOT_ENTRY]): void {
  useFileExplorerStore.setState({
    rootPath,
    scopeRoot: rootPath,
    worktreeRoot: null,
    explorerScopeByWorkspace: {},
    expandedDirs: new Set(),
    directoryContents: new Map([[rootPath, entries]]),
    selectedPaths: new Set(),
    lastClickedPath: null,
    clipboard: null,
    loadingDirs: new Set(),
    rootLoadError: null,
    searchQuery: '',
    searchResults: [],
    searchFileNameMatches: null,
    searchLoading: false,
    searchError: null,
    searchTruncated: false,
    searchScannedFiles: 0,
    searchFailedFiles: 0,
    searchLastCompletedQuery: ''
  })
}

function seedProjectTarget(pick: string | null = null): void {
  useProjectStore.setState({ projects: [PROJECT], activeProjectId: 'p1' })
  useAcpStore.setState({ sessions: {}, sessionIndex: [] })
  useBotWorkspaceStore.setState({ bots: [] })
  useBotGroupsStore.setState({
    groups: [],
    selectedByGroup: {},
    selectedProjectByGroup: {}
  } as never)
  useWorkspaceStore.setState({
    activeProjectId: 'p1',
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1'
  })
  useShellLayoutStore.setState({
    status: 'ready',
    worktreePickByProject: pick ? { p1: pick } : {}
  })
}

async function openRootMenu(expectedPath = '/repo'): Promise<HTMLElement> {
  render(<FileExplorer />)
  fireEvent.contextMenu(document.getElementById('file-explorer-panel')!)
  const item = await screen.findByRole('menuitem', { name: 'Open in file explorer' })
  expect(item).not.toHaveAttribute('aria-disabled', 'true')
  fireEvent.click(item)
  await waitFor(() => expect(opener.revealInFileManager).toHaveBeenCalledWith(expectedPath))
  return item
}

beforeEach(() => {
  vi.clearAllMocks()
  resetShellLayoutStoreForTests()
  resetStores()
  seedProjectTarget()
  opener.openWithExternalApp.mockResolvedValue({ success: true, data: undefined })
  opener.revealInFileManager.mockResolvedValue({ success: true, data: undefined })
  mockOpenTerminalAtCwd.mockResolvedValue({ status: 'opened', terminalId: 't1' })
  mockGitGetStatus.mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  resetStores('/repo', [])
  useWorkspaceStore.setState({
    activeProjectId: '',
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1'
  })
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, selectedProjectByGroup: {} })
  useProjectStore.setState({ projects: [], activeProjectId: '' })
  useAcpStore.setState({ sessions: {}, sessionIndex: [] })
  resetShellLayoutStoreForTests()
})

describe('FileExplorer root context menu (#147)', () => {
  it('opens the current project worktree root inside the file manager from the title or blank area', async () => {
    seedProjectTarget('/repo/.termul/worktrees/feature')

    render(<FileExplorer />)
    fireEvent.contextMenu(screen.getByRole('heading', { name: 'Explorer' }))
    const titleItem = await screen.findByRole('menuitem', { name: 'Open in file explorer' })
    expect(titleItem).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(titleItem)
    await waitFor(() =>
      expect(opener.revealInFileManager).toHaveBeenCalledWith('/repo/.termul/worktrees/feature')
    )
    expect(opener.revealInFileManager).toHaveBeenCalledTimes(1)
    expect(opener.openWithExternalApp).not.toHaveBeenCalled()

    cleanup()
    vi.clearAllMocks()
    opener.openWithExternalApp.mockResolvedValue({ success: true, data: undefined })
    opener.revealInFileManager.mockResolvedValue({ success: true, data: undefined })
    resetStores('/repo/.termul/worktrees/feature')
    render(<FileExplorer />)
    fireEvent.contextMenu(document.getElementById('file-explorer-panel')!)
    const item = await screen.findByRole('menuitem', { name: 'Open in file explorer' })
    fireEvent.click(item)
    await waitFor(() =>
      expect(opener.revealInFileManager).toHaveBeenCalledWith('/repo/.termul/worktrees/feature')
    )
  })

  it('is a single clean action with no Copy path item or empty separator rows', async () => {
    render(<FileExplorer />)
    fireEvent.contextMenu(screen.getByRole('heading', { name: 'Explorer' }))
    await screen.findByRole('menuitem', { name: 'Open in file explorer' })
    const menu = screen.getByRole('menu')
    const sequence = Array.from(menu.querySelectorAll('[role="menuitem"], [role="separator"]')).map(
      (node) => (node.getAttribute('role') === 'separator' ? '|' : node.textContent?.trim())
    )
    expect(sequence).toEqual(['Open in file explorer'])
    expect(screen.queryByRole('menuitem', { name: /Copy Path/i })).toBeNull()
  })

  it('follows a live Bot workspace folder', async () => {
    const bot = {
      slug: 'dev',
      name: 'Dev',
      folderPath: 'C:/data/bots/dev'
    }
    useProjectStore.setState({ projects: [PROJECT], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({ bots: [bot as never] })
    useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:dev',
      root: { type: 'leaf', id: 'pane-bot', tabs: [], activeTabId: null },
      activePaneId: 'pane-bot'
    })
    resetStores('C:/data/bots/dev', [])

    await openRootMenu('C:/data/bots/dev')
    // Bot asset folders are not git repositories: the Explorer must not issue
    // a git status refresh for them.
    expect(mockGitGetStatus).not.toHaveBeenCalled()
  })

  it('opens a terminal through the shared spawner at the clicked folder', async () => {
    resetStores('/repo', [
      {
        name: 'src',
        path: '/repo/src',
        type: 'directory',
        extension: null,
        size: 0,
        modifiedAt: 1
      }
    ])
    render(<FileExplorer />)
    fireEvent.contextMenu(document.querySelector('[data-path="/repo/src"]')!)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in Terminal' }))
    await waitFor(() => expect(mockOpenTerminalAtCwd).toHaveBeenCalledWith('p1', '/repo/src'))
  })

  it('opens the paired project worktree for a Bot chat session, not the Bot assets folder', async () => {
    const bot = {
      slug: 'dev',
      name: 'Dev',
      folderPath: 'C:/data/bots/dev'
    }
    useProjectStore.setState({ projects: [PROJECT], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({ bots: [bot as never] })
    useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
    useAcpStore.setState({
      sessions: {
        s1: {
          id: 's1',
          botSlug: 'dev',
          projectId: 'p1',
          cwd: '/repo/.termul/worktrees/feature',
          worktreePath: '/repo/.termul/worktrees/feature',
          worktreeBranch: 'feat/x'
        }
      } as never,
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
    resetStores('/repo/.termul/worktrees/feature', [])

    await openRootMenu('/repo/.termul/worktrees/feature')
  })

  it('follows the live selected group project worktree', async () => {
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Crew',
      description: '',
      projectIds: ['p1', 'p2'],
      createdAt: 1,
      updatedAt: 1,
      members: []
    }
    useProjectStore.setState({ projects: [PROJECT, PROJECT_TWO], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({ bots: [] })
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: { group, items: [], messages: [] } },
      selectedProjectByGroup: { g1: 'p2' }
    })
    useWorkspaceStore.setState({
      activeProjectId: 'group:g1',
      root: { type: 'leaf', id: 'pane-group', tabs: [], activeTabId: null },
      activePaneId: 'pane-group'
    })
    useShellLayoutStore.setState({
      status: 'ready',
      worktreePickByProject: { p2: '/repo-two/.termul/worktrees/feature' }
    })
    resetStores('/repo-two/.termul/worktrees/feature', [])

    await openRootMenu('/repo-two/.termul/worktrees/feature')
  })

  it('disables the action on invalid Bot/group contexts without falling back to a project root', async () => {
    // A stale FileExplorer root exists in the store, but the live Bot context
    // is invalid because its active chat belongs to another Bot.
    useProjectStore.setState({ projects: [PROJECT], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
    })
    useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
    useAcpStore.setState({
      sessions: {
        s1: { id: 's1', botSlug: 'other-bot', cwd: '/repo/file.ts' }
      } as never,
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
    render(<FileExplorer />)
    fireEvent.contextMenu(screen.getByRole('heading', { name: 'Explorer' }))
    const item = await screen.findByRole('menuitem', { name: 'Open in file explorer' })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(item)
    expect(opener.openWithExternalApp).not.toHaveBeenCalled()
    expect(opener.revealInFileManager).not.toHaveBeenCalled()

    cleanup()
    const group = {
      id: 'g1',
      slug: 'crew',
      name: 'Crew',
      description: '',
      projectIds: ['p1'],
      createdAt: 1,
      updatedAt: 1,
      members: []
    }
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: { group, items: [], messages: [] } },
      selectedProjectByGroup: {}
    })
    useWorkspaceStore.setState({
      activeProjectId: 'group:g1',
      root: { type: 'leaf', id: 'pane-group', tabs: [], activeTabId: null },
      activePaneId: 'pane-group'
    })
    render(<FileExplorer />)
    fireEvent.contextMenu(screen.getByRole('heading', { name: 'Explorer' }))
    const groupItem = await screen.findByRole('menuitem', { name: 'Open in file explorer' })
    expect(groupItem).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(groupItem)
    expect(opener.openWithExternalApp).not.toHaveBeenCalled()
    expect(opener.revealInFileManager).not.toHaveBeenCalled()
  })

  it('keeps the existing node context menu intact on row right-click', async () => {
    render(<FileExplorer />)
    fireEvent.contextMenu(document.querySelector('[data-path="/repo/a.ts"]')!)
    expect(await screen.findByRole('menuitem', { name: 'Copy' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Copy Path' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Show in File Manager' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Open in file explorer' })).toBeNull()
  })

  it('updates the action target when the workspace context changes live', async () => {
    render(<FileExplorer />)
    act(() => {
      useProjectStore.setState({ projects: [PROJECT, PROJECT_TWO], activeProjectId: 'p2' })
      useWorkspaceStore.setState({ activeProjectId: 'p2' })
      useShellLayoutStore.setState({
        worktreePickByProject: { p2: '/repo-two/.termul/worktrees/feature' }
      })
    })
    fireEvent.contextMenu(screen.getByRole('heading', { name: 'Explorer' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in file explorer' }))
    await waitFor(() =>
      expect(opener.revealInFileManager).toHaveBeenCalledWith('/repo-two/.termul/worktrees/feature')
    )
  })

  it('switches only the Explorer root/watch between the job worktree and Bot files, keeping the job context', async () => {
    const WT = '/repo/.termul/worktrees/feature'
    const BOT_FOLDER = 'C:/data/bots/dev'
    fs.readDirectory.mockResolvedValue({ success: true, data: [] })
    fs.watchDirectory.mockResolvedValue({ success: true })
    fs.unwatchDirectory.mockResolvedValue({ success: true })
    useProjectStore.setState({ projects: [PROJECT], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: BOT_FOLDER } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: {
          id: 's1',
          botSlug: 'dev',
          projectId: '',
          cwd: WT,
          worktreePath: WT,
          worktreeBranch: 'feat/x'
        } as never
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

    function BotExplorerHarness(): React.JSX.Element {
      useProjectRootWatch({
        activeProject: {
          id: 'bot:dev',
          name: 'Dev',
          color: 'blue',
          path: BOT_FOLDER,
          isGitRepo: false
        },
        activeProjectId: 'bot:dev'
      })
      return <FileExplorer />
    }

    render(<BotExplorerHarness />)
    await waitFor(() => expect(fs.watchDirectory).toHaveBeenCalledWith(WT))
    expect(useFileExplorerStore.getState().rootPath).toBe(WT)

    fireEvent.click(screen.getByRole('button', { name: 'Bot files' }))
    await waitFor(() => expect(useFileExplorerStore.getState().rootPath).toBe(BOT_FOLDER))
    expect(fs.watchDirectory).toHaveBeenCalledWith(BOT_FOLDER)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(WT)
    expect(getWorkspaceContext(parseWorkspaceTarget('bot:dev'))).toMatchObject({
      state: 'resolved',
      directory: WT,
      branch: 'feat/x'
    })

    fireEvent.click(screen.getByRole('button', { name: 'Workspace' }))
    await waitFor(() => expect(useFileExplorerStore.getState().rootPath).toBe(WT))
    expect(fs.watchDirectory).toHaveBeenCalledWith(WT)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(BOT_FOLDER)
    expect(getWorkspaceContext(parseWorkspaceTarget('bot:dev'))).toMatchObject({
      state: 'resolved',
      directory: WT,
      branch: 'feat/x'
    })
  })
})
