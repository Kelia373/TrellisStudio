import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLauncherPlace } from '@/components/agents/launcher/launcher-target'
import { useColumnWorkingCopy } from '@/components/shell/use-column-working-copy'
import type { BotView } from '@/lib/bots-api'
import { mockAcpSession } from '@/lib/test-utils/acp'
import { getWorkspaceContext, useWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useFileExplorerStore } from '@/stores/file-explorer-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project, Worktree } from '@/types/project'
import { useProjectRootWatch } from './use-project-root-watch'
import { useTabOpeners } from './use-tab-openers'

const { fs, log, reconcile, toastError } = vi.hoisted(() => ({
  fs: {
    watchDirectory: vi.fn(),
    unwatchDirectory: vi.fn()
  },
  log: vi.fn(async () => {}),
  reconcile: vi.fn(async () => 'unchanged'),
  toastError: vi.fn()
}))

vi.mock('@/lib/api', () => ({ filesystemApi: fs }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: log }))
vi.mock('@/lib/worktree-reconciler', () => ({ reconcileProjectWorktrees: reconcile }))
vi.mock('@/lib/terminal-spawn', () => ({
  spawnTerminalInPane: vi.fn(),
  openTerminalFromProfile: vi.fn()
}))
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), info: vi.fn() } }))

const ROOT = '/repo'
const WT = `${ROOT}/.termul/worktrees/a`
const GONE = `${ROOT}/.termul/worktrees/gone`
const BOT_FOLDER = '/bots/dev'

function worktree(id: string, path: string, branch = `branch/${id}`): Worktree {
  return { id, name: id, branch, path, createdAt: '2026-01-01T00:00:00.000Z' }
}

const PROJECT = {
  id: 'p1',
  name: 'P1',
  color: 'blue',
  path: ROOT,
  gitBranch: 'main',
  isGitRepo: true,
  worktrees: [worktree('wa', WT, 'feat/a')]
} as Project

const BOT = {
  slug: 'dev',
  name: 'Dev',
  folderPath: BOT_FOLDER
} as BotView

const BOT_PROJECT = {
  id: 'bot:dev',
  name: 'Dev',
  color: 'blue',
  path: BOT_FOLDER,
  isGitRepo: false
} as Project

const BOT_TARGET = parseWorkspaceTarget('bot:dev')

function explorer() {
  return useFileExplorerStore.getState()
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function botSession(overrides: Partial<Parameters<typeof mockAcpSession>[0]> = {}) {
  return mockAcpSession({
    id: 's1',
    botSlug: 'dev',
    projectId: '',
    cwd: WT,
    worktreePath: WT,
    worktreeBranch: 'feat/a',
    ...overrides
  })
}

function seedBotTree(activeTabId = 'chat-s1') {
  useWorkspaceStore.setState({
    activeProjectId: 'bot:dev',
    parkedTrees: {},
    root: {
      type: 'leaf',
      id: 'pane-bot',
      tabs: [{ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }],
      activeTabId
    },
    activePaneId: 'pane-bot',
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  })
}

function mountBot() {
  return renderHook(() => {
    useProjectRootWatch({ activeProject: BOT_PROJECT, activeProjectId: 'bot:dev' })
    const context = useWorkspaceContext(BOT_TARGET, BOT_PROJECT)
    const column = useColumnWorkingCopy(BOT_PROJECT)
    const openers = useTabOpeners({
      activeProject: BOT_PROJECT,
      activeProjectId: 'bot:dev',
      pathname: '/',
      navigate: vi.fn(),
      setIsCommandPaletteOpen: vi.fn(),
      gitSheetOpen: false,
      gitSheetProjectId: null,
      closeGitSheet: vi.fn()
    })
    return { context, column, openers }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  fs.watchDirectory.mockReset().mockResolvedValue({ success: true })
  fs.unwatchDirectory.mockReset()
  reconcile.mockClear()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({ status: 'unavailable', worktreePickByProject: {} })
  useProjectStore.setState({ projects: [PROJECT], activeProjectId: 'p1' })
  useBotWorkspaceStore.setState({ bots: [BOT] })
  useAcpStore.setState({ sessions: { s1: botSession() }, sessionIndex: [] })
  useFileExplorerStore.setState({
    rootPath: null,
    scopeRoot: null,
    worktreeRoot: null,
    explorerScopeByWorkspace: {},
    rootLoadError: null,
    directoryContents: new Map(),
    expandedDirs: new Set(),
    loadingDirs: new Set()
  })
  seedBotTree()
})

afterEach(() => {
  cleanup()
  useWorkspaceStore.setState({
    activeProjectId: '',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  })
  useAcpStore.setState({ sessions: {}, sessionIndex: [] })
  useBotWorkspaceStore.setState({ bots: [] })
  useProjectStore.setState({ projects: [], activeProjectId: '' })
})

describe('Bot workspace context through real store tab activation (#106 follow-up)', () => {
  it('keeps Explorer and Changes on the original project/worktree after Git, History and associated file tabs activate', async () => {
    const { result } = mountBot()
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      source: 'bot-session',
      projectId: 'p1',
      directory: WT,
      branch: 'feat/a'
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer()).toMatchObject({ scopeRoot: ROOT, worktreeRoot: WT, rootPath: WT })
    expect(fs.watchDirectory).toHaveBeenCalledWith(WT)

    // Real addGitTab activates the Git page; the chat tab stays in the same tree.
    act(() => result.current.openers.handleAddGitTab())
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({ type: 'git', cwd: WT })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer()).toMatchObject({ scopeRoot: ROOT, worktreeRoot: WT, rootPath: WT })
    expect(getWorkspaceContext(BOT_TARGET, BOT_PROJECT)).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT,
      branch: 'feat/a'
    })

    // History opened from the chat worktree uses that worktree's cwd and still
    // keeps the chat's project/worktree context.
    act(() => result.current.openers.handleAddGitHistoryTab())
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({
      type: 'git-history',
      cwd: WT
    })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT,
      branch: 'feat/a'
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer()).toMatchObject({ scopeRoot: ROOT, worktreeRoot: WT, rootPath: WT })

    // Associated editor / diff / commit-diff tabs opened from that worktree.
    act(() => useWorkspaceStore.getState().addEditorTab(`${WT}/src/file.ts`, 'pane-bot'))
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({ type: 'editor' })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer().rootPath).toBe(WT)

    act(() => useWorkspaceStore.getState().addDiffTab(WT, 'src/file.ts', false, 'pane-bot'))
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({ type: 'diff', cwd: WT })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer().rootPath).toBe(WT)

    act(() =>
      useWorkspaceStore
        .getState()
        .addCommitDiffTab(ROOT, 'abc123', 'src/file.ts', undefined, 'pane-bot')
    )
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({
      type: 'commit-diff',
      cwd: ROOT
    })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT,
      branch: 'feat/a'
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer().rootPath).toBe(WT)

    // An unrelated tab does not inherit the project context and falls back to bot assets.
    fs.watchDirectory.mockClear()
    act(() => useWorkspaceStore.getState().addBrowserTab('browser-1', 'pane-bot'))
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({ type: 'browser' })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'bot-assets',
      projectId: null,
      directory: BOT_FOLDER,
      canViewChanges: false
    })
    expect(explorer().rootPath).toBe(BOT_FOLDER)
    expect(result.current.column.cwd).toBe(BOT_FOLDER)
    expect(fs.watchDirectory).toHaveBeenCalledWith(BOT_FOLDER)
  })

  it('does not inherit cross-Bot, stale/unresolved, invalid, or source-less related tabs', async () => {
    const { result } = mountBot()
    await flush()
    act(() => result.current.openers.handleAddGitTab())
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT
    })

    // Cross-Bot session behind the same chat tab: not verifiably owned.
    useAcpStore.setState({ sessions: { s1: botSession({ botSlug: 'other-bot' }) } })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'bot-assets',
      projectId: null,
      directory: BOT_FOLDER
    })
    expect(explorer().rootPath).toBe(BOT_FOLDER)

    // Owned but stale/unresolved worktree: do not inherit even though the Git tab cwd is still listed.
    useAcpStore.setState({
      sessions: {
        s1: botSession({ cwd: `${GONE}/src`, worktreePath: GONE })
      }
    })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'bot-assets',
      projectId: null,
      directory: BOT_FOLDER
    })

    // Owned but invalid declared project: do not inherit.
    useAcpStore.setState({
      sessions: {
        s1: botSession({ projectId: 'missing-project' })
      }
    })
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'bot-assets',
      projectId: null,
      directory: BOT_FOLDER
    })

    // No owned source at all (chat tab removed); the remaining Git tab alone is unverifiable.
    useAcpStore.setState({ sessions: { s1: botSession() }, sessionIndex: [] })
    useWorkspaceStore.setState((state) => ({
      root: {
        ...(state.root as Extract<typeof state.root, { type: 'leaf' }>),
        tabs: (state.root as Extract<typeof state.root, { type: 'leaf' }>).tabs.filter(
          (tab) => tab.type !== 'agent-chat'
        )
      }
    }))
    await flush()
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({ type: 'git', cwd: WT })
    expect(result.current.context).toMatchObject({
      state: 'bot-assets',
      projectId: null,
      directory: BOT_FOLDER
    })
    expect(explorer().rootPath).toBe(BOT_FOLDER)
  })

  it('follows a Bot session into another worktree, opens History at that cwd, and does not interrupt a manually pinned Bot-files Explorer', async () => {
    const WT_B = `${ROOT}/.termul/worktrees/b`
    useProjectStore.setState({
      projects: [
        { ...PROJECT, worktrees: [worktree('wa', WT, 'feat/a'), worktree('wb', WT_B, 'feat/b')] }
      ],
      activeProjectId: 'p1'
    })
    useAcpStore.setState({
      sessions: {
        s1: botSession(),
        s2: botSession({ id: 's2', cwd: WT_B, worktreePath: WT_B, worktreeBranch: 'feat/b' })
      },
      sessionIndex: []
    })
    const { result } = mountBot()
    await flush()
    expect(explorer()).toMatchObject({ rootPath: WT, worktreeRoot: WT })
    expect(fs.watchDirectory).toHaveBeenCalledWith(WT)

    // A running session switches to a newly listed worktree: Explorer follows.
    act(() => useWorkspaceStore.getState().addAgentChatTab('s2', 'pane-bot'))
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      projectId: 'p1',
      directory: WT_B,
      branch: 'feat/b'
    })
    expect(explorer()).toMatchObject({ scopeRoot: ROOT, rootPath: WT_B, worktreeRoot: WT_B })
    expect(fs.watchDirectory).toHaveBeenCalledWith(WT_B)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(WT)

    act(() => result.current.openers.handleAddGitHistoryTab())
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({
      type: 'git-history',
      cwd: WT_B
    })
    await flush()

    // The user pins Explorer to the Bot's own files (SOUL etc.).
    fs.watchDirectory.mockClear()
    fs.unwatchDirectory.mockClear()
    act(() => useFileExplorerStore.getState().setExplorerScope('bot:dev', 'bot'))
    await flush()
    expect(explorer()).toMatchObject({
      rootPath: BOT_FOLDER,
      scopeRoot: BOT_FOLDER,
      worktreeRoot: null
    })
    expect(fs.watchDirectory).toHaveBeenCalledWith(BOT_FOLDER)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(WT_B)
    expect(result.current.context).toMatchObject({ directory: WT_B, branch: 'feat/b' })

    // Switching the active chat back to another worktree updates the job/Git
    // context in the background but never re-roots the pinned Explorer.
    fs.watchDirectory.mockClear()
    act(() => useWorkspaceStore.getState().addAgentChatTab('s1', 'pane-bot'))
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      directory: WT,
      branch: 'feat/a'
    })
    expect(result.current.column.cwd).toBe(WT)
    expect(explorer().rootPath).toBe(BOT_FOLDER)
    expect(fs.watchDirectory).not.toHaveBeenCalled()
    act(() => result.current.openers.handleAddGitHistoryTab())
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({
      type: 'git-history',
      cwd: WT
    })
    await flush()

    // Switching back to Workspace restores the Explorer root and watch to the
    // current job worktree.
    act(() => useFileExplorerStore.getState().setExplorerScope('bot:dev', 'workspace'))
    await flush()
    expect(explorer()).toMatchObject({ rootPath: WT, scopeRoot: ROOT, worktreeRoot: WT })
    expect(fs.watchDirectory).toHaveBeenCalledWith(WT)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(BOT_FOLDER)
    expect(result.current.context).toMatchObject({ directory: WT, branch: 'feat/a' })
  })

  it('falls back to the owning main project with a notice state and releases the removed worktree watch', async () => {
    const { result } = mountBot()
    await flush()
    expect(explorer()).toMatchObject({ rootPath: WT, worktreeRoot: WT })
    expect(fs.watchDirectory).toHaveBeenCalledWith(WT)

    // Reconcile/list no longer names the worktree: it was cleaned up.
    act(() =>
      useProjectStore.setState({
        projects: [{ ...PROJECT, worktrees: [] }],
        activeProjectId: 'p1'
      })
    )
    await flush()

    expect(result.current.context).toMatchObject({
      state: 'resolved',
      source: 'bot-session',
      projectId: 'p1',
      directory: ROOT,
      branch: 'main',
      worktreeFallback: true,
      fallbackWorktreePath: WT,
      canViewChanges: true
    })
    expect(result.current.column.cwd).toBe(ROOT)
    expect(explorer()).toMatchObject({
      rootPath: ROOT,
      scopeRoot: ROOT,
      worktreeRoot: null,
      rootLoadError: null
    })
    expect(fs.watchDirectory).toHaveBeenCalledWith(ROOT)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(WT)
    expect(toastError).not.toHaveBeenCalled()
    expect(reconcile).toHaveBeenCalledWith('p1')

    act(() => result.current.openers.handleAddGitHistoryTab())
    expect(useWorkspaceStore.getState().getActiveTab()).toMatchObject({
      type: 'git-history',
      cwd: ROOT
    })
  })

  it('keeps a registered external worktree aligned between sidebar and launcher, then releases it on removal', async () => {
    const EXT = 'D:/wt'
    useProjectStore.setState({
      projects: [
        {
          ...PROJECT,
          worktrees: [{ ...worktree('ext', EXT, 'chat/ext'), outsideProjectRoot: true }]
        }
      ],
      activeProjectId: 'p1'
    })
    useAcpStore.setState({
      sessions: {
        s1: botSession({
          projectId: 'p1',
          cwd: `${EXT}/src`,
          worktreePath: EXT,
          worktreeBranch: 'chat/ext'
        })
      },
      sessionIndex: []
    })
    const { result } = mountBot()
    const launcher = renderHook(() =>
      useLauncherPlace({
        kind: 'bot',
        paneId: 'pane-bot',
        slug: 'dev',
        name: 'Dev',
        folderPath: BOT_FOLDER,
        defaultWorkingDir: ROOT,
        home: false,
        binding: { kind: 'acp', agentId: 'claude', providerId: null, model: null },
        permissionBias: 'same-as-chat'
      })
    )
    await flush()
    expect(result.current.context).toMatchObject({
      state: 'resolved',
      source: 'bot-session',
      projectId: 'p1',
      directory: EXT,
      branch: 'chat/ext',
      worktreeFallback: false
    })
    expect(launcher.result.current.launchCwd).toBe(EXT)
    expect(launcher.result.current.botPlacement).toMatchObject({
      kind: 'worktree',
      worktreeId: 'ext',
      source: 'session'
    })
    expect(result.current.column.cwd).toBe(EXT)
    expect(explorer()).toMatchObject({ scopeRoot: ROOT, worktreeRoot: EXT, rootPath: EXT })
    expect(fs.watchDirectory).toHaveBeenCalledWith(EXT)

    act(() =>
      useProjectStore.setState({
        projects: [{ ...PROJECT, worktrees: [] }],
        activeProjectId: 'p1'
      })
    )
    await flush()

    expect(launcher.result.current.launchCwd).toBe(ROOT)
    expect(launcher.result.current.botPlacement).toMatchObject({
      kind: 'project',
      source: 'session',
      worktreeFallback: true,
      fallbackWorktreePath: EXT
    })

    expect(result.current.context).toMatchObject({
      state: 'resolved',
      source: 'bot-session',
      projectId: 'p1',
      directory: ROOT,
      branch: 'main',
      worktreeFallback: true,
      fallbackWorktreePath: EXT
    })
    expect(result.current.column.cwd).toBe(ROOT)
    expect(explorer()).toMatchObject({
      rootPath: ROOT,
      scopeRoot: ROOT,
      worktreeRoot: null,
      rootLoadError: null
    })
    expect(fs.watchDirectory).toHaveBeenCalledWith(ROOT)
    expect(fs.unwatchDirectory).toHaveBeenCalledWith(EXT)
  })

  it('keeps Explorer on a non-Git project folder when an associated project file tab is active', async () => {
    useProjectStore.setState({
      projects: [{ ...PROJECT, isGitRepo: false, worktrees: [] }],
      activeProjectId: 'p1'
    })
    useAcpStore.setState({
      sessions: {
        s1: botSession({
          projectId: 'p1',
          cwd: ROOT,
          worktreePath: '',
          worktreeBranch: ''
        })
      },
      sessionIndex: []
    })
    useWorkspaceStore.setState({
      activeProjectId: 'bot:dev',
      parkedTrees: {},
      root: {
        type: 'leaf',
        id: 'pane-bot',
        tabs: [
          { type: 'agent-chat', id: 'chat-s1', sessionId: 's1' },
          { type: 'editor', id: 'ed-1', filePath: `${ROOT}/notes.md` }
        ],
        activeTabId: 'ed-1'
      },
      activePaneId: 'pane-bot',
      fullscreenPaneId: null,
      agentLauncherPaneId: null,
      agentBrowserPaneId: null
    })
    const { result } = mountBot()
    await flush()

    expect(result.current.context).toMatchObject({
      state: 'resolved',
      source: 'bot-session',
      projectId: 'p1',
      directory: ROOT,
      canViewChanges: false,
      isBotAssets: false
    })
    expect(result.current.column.cwd).toBe(ROOT)
    expect(explorer()).toMatchObject({ scopeRoot: ROOT, rootPath: ROOT, worktreeRoot: null })
    expect(fs.watchDirectory).toHaveBeenCalledWith(ROOT)
    expect(fs.watchDirectory).not.toHaveBeenCalledWith(BOT_FOLDER)
  })
})
