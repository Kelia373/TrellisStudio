import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizePath } from '@/lib/working-copy'
import { useAcpStore } from '@/stores/acp-store'
import {
  _resetBotProjectMemoryForTests,
  rememberBotProject
} from '@/stores/bot-project-memory-store'
import {
  _resetPathAvailabilityForTests,
  isPathKnownMissing,
  usePathAvailabilityStore
} from '@/stores/project-path-availability-store'
import { useProjectStore } from '@/stores/project-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'
import { useLauncherPlace } from './launcher-target'

const { getFileInfo } = vi.hoisted(() => ({ getFileInfo: vi.fn() }))

vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(() => Promise.resolve()) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  filesystemApi: { getFileInfo }
}))

beforeEach(() => {
  getFileInfo.mockReset()
  getFileInfo.mockImplementation(async (path: string) => ({
    success: true,
    data: { path, type: 'directory' }
  }))
})

const initialProjects = useProjectStore.getState()
const initialAcp = useAcpStore.getState()

function project(id: string, path: string): Project {
  return { id, name: id, path } as Project
}

function renderPaneLauncher() {
  return renderHook(() => useLauncherPlace({ kind: 'pane', paneId: 'pane1' }))
}

describe('useLauncherPlace for a pane', () => {
  afterEach(() => {
    cleanup()
    useProjectStore.setState(initialProjects, true)
    useAcpStore.setState(initialAcp, true)
  })

  it('follows a project path edited while the launcher is shown', () => {
    const retargetWarmPool = vi.fn()
    useAcpStore.setState({ retargetWarmPool, setSelectedAgentConfigId: vi.fn() })
    useProjectStore.setState({ projects: [project('p1', '/old')], activeProjectId: 'p1' })
    const { result } = renderPaneLauncher()
    expect(result.current.launchCwd).toBe('/old')

    act(() => useProjectStore.setState({ projects: [project('p1', '/new')] }))

    expect(result.current.projectRoot).toBe('/new')
    expect(result.current.skillsRoot).toBe('/new')
    expect(result.current.launchCwd).toBe('/new')
    expect(result.current.agentScope).toEqual({ cwd: '/new', projectId: 'p1' })
    result.current.warm?.('claude')
    expect(retargetWarmPool).toHaveBeenCalledWith('claude', '/new', 'p1')
  })

  it('warms a bot through its bot-scoped key with silent botSlug and botHome', () => {
    const prepareChat = vi.fn()
    useAcpStore.setState({ prepareChat })
    const { result } = renderHook(() =>
      useLauncherPlace({
        kind: 'bot',
        paneId: 'pane1',
        slug: 'arch',
        name: 'Arch Bot',
        folderPath: '/bots/arch',
        home: true,
        binding: { kind: 'acp', agentId: 'claude', providerId: null, model: null },
        permissionBias: 'same-as-chat'
      })
    )

    expect(result.current.warm).not.toBeNull()
    result.current.warm?.('claude')
    expect(prepareChat).toHaveBeenCalledWith('claude', '/bots/arch', undefined, '', {
      silent: true,
      botSlug: 'arch',
      botHome: true
    })
  })

  it('can launch once a project picked before it was listed shows up', () => {
    const retargetWarmPool = vi.fn()
    useAcpStore.setState({ retargetWarmPool, setSelectedAgentConfigId: vi.fn() })
    useProjectStore.setState({ projects: [], activeProjectId: 'p2' })
    const { result } = renderPaneLauncher()
    expect(result.current.launchCwd).toBeNull()
    expect(result.current.warm).toBeNull()

    act(() => useProjectStore.setState({ projects: [project('p2', '/p2')] }))

    expect(result.current.launchCwd).toBe('/p2')
    result.current.warm?.('codex')
    expect(retargetWarmPool).toHaveBeenCalledWith('codex', '/p2', 'p2')
  })
})

const BOT_TARGET = {
  kind: 'bot' as const,
  paneId: 'pane1',
  slug: 'arch',
  name: 'Arch Bot',
  folderPath: '/bots/arch',
  defaultWorkingDir: null as string | null,
  home: false,
  binding: { kind: 'acp' as const, agentId: 'claude', providerId: null, model: null },
  permissionBias: 'same-as-chat' as const
}

function renderBotLauncher(
  target: Partial<typeof BOT_TARGET> = {},
  choice?: Parameters<typeof useLauncherPlace>[1]
) {
  return renderHook(() => useLauncherPlace({ ...BOT_TARGET, ...target }, choice))
}

function botProject(id: string, path: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: `Project ${id}`,
    color: 'blue',
    path,
    isGitRepo: false,
    ...overrides
  }
}

function emptyPane(): void {
  useWorkspaceStore.setState({
    root: { type: 'leaf', id: 'pane1', tabs: [], activeTabId: null },
    activePaneId: 'pane1'
  } as never)
}

describe('useLauncherPlace for a Bot', () => {
  beforeEach(() => {
    _resetBotProjectMemoryForTests()
    _resetPathAvailabilityForTests()
    useShellLayoutStore.setState({ worktreePickByProject: {} })
    emptyPane()
  })

  afterEach(() => {
    cleanup()
    useProjectStore.setState(initialProjects, true)
    useAcpStore.setState(initialAcp, true)
    useShellLayoutStore.setState({ worktreePickByProject: {} })
    _resetBotProjectMemoryForTests()
    _resetPathAvailabilityForTests()
    emptyPane()
  })

  it('auto-lands in the Bot default project (a plain folder) and warms there with its project id', () => {
    const prepareChat = vi.fn()
    useAcpStore.setState({ prepareChat, setSelectedAgentConfigId: vi.fn() })
    useProjectStore.setState({
      projects: [botProject('p1', '/work/notes', { isGitRepo: false })],
      activeProjectId: 'other'
    })
    const { result } = renderBotLauncher({ defaultWorkingDir: '/work/notes' })

    expect(result.current.projectId).toBe('p1')
    expect(result.current.projectRoot).toBe('/work/notes')
    expect(result.current.launchCwd).toBe('/work/notes')
    expect(result.current.project).toMatchObject({ id: 'p1', path: '/work/notes' })
    expect(result.current.botPlacement).toMatchObject({
      source: 'default',
      kind: 'project',
      projectId: 'p1'
    })

    result.current.warm?.('claude')
    expect(prepareChat).toHaveBeenCalledWith('claude', '/work/notes', undefined, 'p1', {
      silent: true,
      botSlug: 'arch',
      botHome: false
    })
  })

  it('auto-lands in a Git project default with its workspace worktree pick', () => {
    const worktreePath = '/work/repo/.termul/worktrees/w1'
    useProjectStore.setState({
      projects: [
        botProject('repo', '/work/repo', {
          isGitRepo: true,
          worktrees: [
            {
              id: 'w1',
              name: 'w1',
              branch: 'chat/w1',
              path: worktreePath,
              createdAt: '2026-01-01'
            }
          ]
        })
      ],
      activeProjectId: ''
    })
    useShellLayoutStore.setState({ worktreePickByProject: { repo: worktreePath } })
    const { result } = renderBotLauncher({ defaultWorkingDir: '/work/repo' })

    expect(result.current.projectId).toBe('repo')
    expect(result.current.projectRoot).toBe('/work/repo')
    expect(result.current.launchCwd).toBe(worktreePath)
    expect(result.current.botPlacement).toMatchObject({
      source: 'default',
      kind: 'worktree',
      worktreeId: 'w1'
    })
    useShellLayoutStore.setState({ worktreePickByProject: {} })
  })

  it('uses the remembered last project when no default is configured', () => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/one'), botProject('p2', '/work/two')],
      activeProjectId: 'p1'
    })
    rememberBotProject('arch', { id: 'p2', path: '/work/two' })
    const { result } = renderBotLauncher()

    expect(result.current.projectId).toBe('p2')
    expect(result.current.launchCwd).toBe('/work/two')
    expect(result.current.botPlacement).toMatchObject({
      source: 'last-used',
      projectId: 'p2'
    })
  })

  it('lets an active Bot session worktree outrank the default and remembered projects', () => {
    const worktreePath = '/work/repo/.termul/worktrees/w1'
    useProjectStore.setState({
      projects: [
        botProject('repo', '/work/repo', {
          isGitRepo: true,
          worktrees: [
            {
              id: 'w1',
              name: 'w1',
              branch: 'chat/w1',
              path: worktreePath,
              createdAt: '2026-01-01'
            }
          ]
        }),
        botProject('other', '/work/other')
      ],
      activeProjectId: ''
    })
    rememberBotProject('arch', { id: 'other', path: '/work/other' })
    useWorkspaceStore.setState({
      root: {
        type: 'leaf',
        id: 'pane1',
        tabs: [
          { id: 'tab-chat', type: 'agent-chat', sessionId: 's1' },
          { id: 'tab-term', type: 'terminal', terminalId: 't1' }
        ],
        activeTabId: 'tab-chat'
      },
      activePaneId: 'pane1'
    } as never)
    useAcpStore.setState({
      sessions: {
        s1: {
          id: 's1',
          botSlug: 'arch',
          projectId: 'repo',
          cwd: worktreePath,
          worktreePath,
          worktreeBranch: 'chat/w1'
        }
      }
    } as never)

    const { result } = renderBotLauncher({ defaultWorkingDir: '/work/other' })
    expect(result.current.projectId).toBe('repo')
    expect(result.current.launchCwd).toBe(worktreePath)
    expect(result.current.botPlacement).toMatchObject({
      source: 'session',
      kind: 'worktree',
      worktreeId: 'w1'
    })
  })

  it('degrades from a missing default folder to the remembered project and then to the Bot root', async () => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/one'), botProject('p2', '/work/two')],
      activeProjectId: ''
    })
    rememberBotProject('arch', { id: 'p1', path: '/work/one' })
    getFileInfo.mockImplementation(async (path: string) =>
      path === '/work/two'
        ? { success: false, code: 'NOT_FOUND', error: 'gone' }
        : { success: true, data: { path, type: 'directory' } }
    )
    const { result, unmount } = renderBotLauncher({ defaultWorkingDir: '/work/two' })
    await waitFor(() => expect(result.current.botPlacement?.source).toBe('last-used'))
    expect(result.current.projectId).toBe('p1')
    expect(result.current.launchCwd).toBe('/work/one')
    unmount()

    getFileInfo.mockImplementation(async () => ({
      success: false,
      code: 'NOT_FOUND',
      error: 'gone'
    }))
    const root = renderBotLauncher({ defaultWorkingDir: '/work/two' })
    await waitFor(() => expect(root.result.current.projectId).toBe(''))
    expect(root.result.current.launchCwd).toBe('/bots/arch')
    expect(root.result.current.botPlacement).toMatchObject({
      kind: 'bot-root',
      source: 'bot-root'
    })
  })

  it('lets an explicit project or Bot root pick win for this launch', () => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/one'), botProject('p2', '/work/two')],
      activeProjectId: ''
    })
    const { result, rerender } = renderHook(
      ({ choice }: { choice: Parameters<typeof useLauncherPlace>[1] }) =>
        useLauncherPlace({ ...BOT_TARGET, defaultWorkingDir: '/work/two' }, choice),
      {
        initialProps: {
          choice: { kind: 'project', projectId: 'p1' } as Parameters<typeof useLauncherPlace>[1]
        }
      }
    )
    expect(result.current.projectId).toBe('p1')
    expect(result.current.launchCwd).toBe('/work/one')
    expect(result.current.botPlacement?.source).toBe('explicit')

    rerender({ choice: { kind: 'bot-root' } })
    expect(result.current.projectId).toBe('')
    expect(result.current.launchCwd).toBe('/bots/arch')
    expect(result.current.botPlacement).toMatchObject({ kind: 'bot-root', source: 'explicit' })
  })

  it.each([
    'FORBIDDEN',
    'STAT_ERROR'
  ])('keeps a %s candidate usable (never missing) and re-probes it when the launcher reopens', async (code) => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/one')],
      activeProjectId: ''
    })
    getFileInfo.mockResolvedValue({ success: false, code, error: 'temporarily unavailable' })
    const first = renderBotLauncher({ defaultWorkingDir: '/work/one' })
    await waitFor(() => expect(getFileInfo).toHaveBeenCalledWith('/work/one'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(first.result.current.projectId).toBe('p1')
    expect(first.result.current.launchCwd).toBe('/work/one')
    expect(isPathKnownMissing('/work/one')).toBe(false)
    expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/one')]).toBe(
      'unknown'
    )
    first.unmount()

    getFileInfo.mockReset().mockResolvedValue({ success: true, data: { type: 'directory' } })
    const second = renderBotLauncher({ defaultWorkingDir: '/work/one' })
    await waitFor(() => expect(getFileInfo).toHaveBeenCalledWith('/work/one'))
    await waitFor(() =>
      expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/one')]).toBe(
        'available'
      )
    )
    expect(second.result.current.projectId).toBe('p1')
  })

  it('re-probes cached folders on reopen: a deleted folder degrades and a recreated one is picked again', async () => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/one')],
      activeProjectId: ''
    })
    getFileInfo.mockResolvedValue({ success: true, data: { type: 'directory' } })
    const first = renderBotLauncher({ defaultWorkingDir: '/work/one' })
    await waitFor(() =>
      expect(usePathAvailabilityStore.getState().statusByPath[normalizePath('/work/one')]).toBe(
        'available'
      )
    )
    expect(first.result.current.projectId).toBe('p1')
    first.unmount()

    // Folder deleted on disk while cached as available.
    getFileInfo.mockReset()
    getFileInfo.mockResolvedValue({ success: false, code: 'NOT_FOUND', error: 'deleted' })
    const deleted = renderBotLauncher({ defaultWorkingDir: '/work/one' })
    await waitFor(() => expect(deleted.result.current.botPlacement?.kind).toBe('bot-root'))
    expect(isPathKnownMissing('/work/one')).toBe(true)
    deleted.unmount()

    // Folder recreated on disk while cached as missing.
    getFileInfo.mockReset()
    getFileInfo.mockResolvedValue({ success: true, data: { type: 'directory' } })
    const recreated = renderBotLauncher({ defaultWorkingDir: '/work/one' })
    await waitFor(() => expect(recreated.result.current.projectId).toBe('p1'))
    expect(recreated.result.current.launchCwd).toBe('/work/one')
  })

  it('force re-probes an explicit project pick after its cached missing verdict', async () => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/one')],
      activeProjectId: ''
    })
    getFileInfo.mockResolvedValue({ success: false, code: 'NOT_FOUND', error: 'gone' })
    const { result, rerender } = renderHook(
      ({ choice }: { choice: Parameters<typeof useLauncherPlace>[1] }) =>
        useLauncherPlace({ ...BOT_TARGET }, choice),
      { initialProps: { choice: undefined as Parameters<typeof useLauncherPlace>[1] } }
    )
    await waitFor(() => expect(result.current.botPlacement?.kind).toBe('bot-root'))
    act(() =>
      usePathAvailabilityStore.setState({
        statusByPath: { [normalizePath('/work/one')]: 'missing' }
      })
    )
    expect(isPathKnownMissing('/work/one')).toBe(true)

    getFileInfo.mockReset().mockResolvedValue({ success: true, data: { type: 'directory' } })
    rerender({ choice: { kind: 'project', projectId: 'p1' } })
    await waitFor(() => expect(result.current.projectId).toBe('p1'))
    expect(result.current.botPlacement?.source).toBe('explicit')
    expect(result.current.launchCwd).toBe('/work/one')
  })

  it('re-invalidates cached candidates when a project directory changes', async () => {
    useProjectStore.setState({
      projects: [botProject('p1', '/work/old')],
      activeProjectId: ''
    })
    rememberBotProject('arch', { id: 'p1', path: '/work/old' })
    getFileInfo.mockImplementation(async (path: string) =>
      path === '/work/old'
        ? { success: false, code: 'NOT_FOUND', error: 'gone' }
        : { success: true, data: { path, type: 'directory' } }
    )
    const { result } = renderBotLauncher()
    await waitFor(() => expect(result.current.botPlacement?.kind).toBe('bot-root'))

    act(() =>
      useProjectStore.setState({
        projects: [botProject('p1', '/work/new')],
        activeProjectId: ''
      })
    )
    await waitFor(() => expect(result.current.launchCwd).toBe('/work/new'))
    expect(result.current.projectId).toBe('p1')
    expect(result.current.botPlacement?.source).toBe('last-used')
  })
})
