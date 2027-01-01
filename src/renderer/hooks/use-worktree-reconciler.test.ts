import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockAcpSession } from '@/lib/test-utils/acp'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { useWorktreeReconciler } from './use-worktree-reconciler'

const mocks = vi.hoisted(() => ({
  reconcile: vi.fn(),
  ensureSymlinks: vi.fn(),
  admitsWrites: { value: true },
  project: {
    id: 'proj-1',
    name: 'Test',
    path: '/test/project',
    isGitRepo: true as boolean,
    symlinkDirs: undefined as string[] | undefined,
    worktrees: [
      { id: 'wt-1', name: 'a', branch: 'a', path: '/test/project/.termul/worktrees/a' },
      { id: 'wt-2', name: 'b', branch: 'b', path: '/test/project/.termul/worktrees/b' }
    ]
  }
}))

vi.mock('@/lib/worktree-reconciler', () => ({
  reconcileProjectWorktrees: mocks.reconcile
}))

vi.mock('@/lib/worktree-api', () => ({
  worktreeApi: { ensureSymlinks: mocks.ensureSymlinks }
}))

vi.mock('@/lib/tauri-runtime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  serverAdmitsRemoteWrites: () => mocks.admitsWrites.value
}))

vi.mock('@/stores/project-store', () => ({
  useProjectStore: {
    getState: () => ({ projects: [mocks.project] })
  }
}))

describe('useWorktreeReconciler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mocks.admitsWrites.value = true
    mocks.project.isGitRepo = true
    mocks.project.symlinkDirs = undefined
    mocks.reconcile.mockResolvedValue('unchanged')
    mocks.ensureSymlinks.mockResolvedValue({ success: true, data: [] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reconciles on mount and on every 60s interval tick', async () => {
    const { unmount } = renderHook(() => useWorktreeReconciler('proj-1'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.reconcile).toHaveBeenCalledTimes(1)
    expect(mocks.reconcile).toHaveBeenCalledWith('proj-1')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.reconcile).toHaveBeenCalledTimes(2)

    unmount()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(mocks.reconcile).toHaveBeenCalledTimes(2)
  })

  it('reconciles but leaves symlinks alone on a server that refuses this client writes', async () => {
    mocks.admitsWrites.value = false
    mocks.project.symlinkDirs = ['node_modules']
    renderHook(() => useWorktreeReconciler('proj-1'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.reconcile).toHaveBeenCalledWith('proj-1')

    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.reconcile).toHaveBeenCalledTimes(2)
    expect(mocks.ensureSymlinks).not.toHaveBeenCalled()
  })

  it('ensures symlinks for each stored worktree after reconciling', async () => {
    mocks.project.symlinkDirs = ['node_modules']
    renderHook(() => useWorktreeReconciler('proj-1'))
    await vi.advanceTimersByTimeAsync(0)

    expect(mocks.ensureSymlinks).toHaveBeenCalledTimes(2)
    expect(mocks.ensureSymlinks).toHaveBeenCalledWith(
      '/test/project',
      '/test/project/.termul/worktrees/a',
      ['node_modules']
    )
    expect(mocks.ensureSymlinks).toHaveBeenCalledWith(
      '/test/project',
      '/test/project/.termul/worktrees/b',
      ['node_modules']
    )
  })

  it('skips symlinks when no symlink dirs are configured or the project is not a git repo', async () => {
    renderHook(() => useWorktreeReconciler('proj-1'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.ensureSymlinks).not.toHaveBeenCalled()

    mocks.project.symlinkDirs = ['node_modules']
    mocks.project.isGitRepo = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.ensureSymlinks).not.toHaveBeenCalled()
  })

  it('swallows a failing symlink ensure and keeps going', async () => {
    mocks.project.symlinkDirs = ['node_modules']
    mocks.ensureSymlinks.mockRejectedValue(new Error('boom'))
    renderHook(() => useWorktreeReconciler('proj-1'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.ensureSymlinks).toHaveBeenCalledTimes(2)
  })

  it('reconciles the associated project for a Bot workspace session worktree', async () => {
    const worktreePath = '/test/project/.termul/worktrees/a'
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: '/bots/dev' } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          projectId: '',
          cwd: worktreePath,
          worktreePath,
          worktreeBranch: 'a'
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
    renderHook(() => useWorktreeReconciler('bot:dev'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.reconcile).toHaveBeenCalledWith('proj-1')

    useBotWorkspaceStore.setState({ bots: [] })
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
  })
})
