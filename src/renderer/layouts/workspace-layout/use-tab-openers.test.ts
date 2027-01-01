import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchWorktreeEvent, WORKTREE_EVENTS } from '@/hooks/use-worktree-shortcuts'
import { resetReconciledUnresolvedForTests } from '@/lib/active-working-copy'
import { mockAcpSession } from '@/lib/test-utils/acp'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useGitSheetStore } from '@/stores/git-sheet-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace-store'
import type { Project, Worktree } from '@/types/project'
import { useTabOpeners } from './use-tab-openers'

const { spawnTerminalInPane } = vi.hoisted(() => ({ spawnTerminalInPane: vi.fn() }))
vi.mock('@/lib/terminal-spawn', () => ({ spawnTerminalInPane }))

const { openProjectCanvas } = vi.hoisted(() => ({ openProjectCanvas: vi.fn() }))
vi.mock('@/lib/open-project-canvas', () => ({ openProjectCanvas }))

const { launchAgentInPane } = vi.hoisted(() => ({ launchAgentInPane: vi.fn() }))
vi.mock('@/lib/agent-launch', () => ({ launchAgentInPane }))

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), info: vi.fn() } }))

const { reconcile } = vi.hoisted(() => ({ reconcile: vi.fn(async () => 'unchanged') }))
vi.mock('@/lib/worktree-reconciler', () => ({ reconcileProjectWorktrees: reconcile }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))

import { workspaceContextKey } from '@/lib/workspace-context'
import { getWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget } from '@/lib/workspace-target'

const ROOT = '/repo'
const WT = `${ROOT}/.termul/worktrees/a`
const GONE = `${ROOT}/.termul/worktrees/gone`
const ROOT_B = '/repo-b'
const WT_B = `${ROOT_B}/.termul/worktrees/b`
const BOT = {
  slug: 'dev',
  name: 'Dev',
  folderPath: 'C:/data/bots/dev'
} as never
const BOT_PROJECT = {
  id: 'bot:dev',
  name: 'Dev',
  color: 'blue',
  path: 'C:/data/bots/dev',
  isGitRepo: false
} as Project

function wt(id: string, path: string): Worktree {
  return { id, name: id, branch: `b-${id}`, path, createdAt: '2026-01-01T00:00:00.000Z' }
}

function seed(): Project {
  const project = {
    id: 'p1',
    name: 'P',
    color: 'blue',
    path: ROOT,
    worktrees: [wt('a', WT)]
  } as Project
  useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
  return project
}

function setActiveTab(tab: WorkspaceTab | null, paneId = 'pane-1'): void {
  useWorkspaceStore.setState({
    root: { type: 'leaf', id: paneId, tabs: tab ? [tab] : [], activeTabId: tab?.id ?? null },
    activePaneId: paneId
  })
}

function setChatCwd(cwd: string): void {
  useAcpStore.setState({ sessions: { s1: mockAcpSession({ id: 's1', cwd }) } })
  setActiveTab({ type: 'agent-chat', id: 'chat-s1', sessionId: 's1' })
}

function mount(project: Project) {
  return renderHook(() =>
    useTabOpeners({
      activeProject: project,
      activeProjectId: project.id,
      pathname: '/',
      navigate: vi.fn(),
      setIsCommandPaletteOpen: vi.fn(),
      gitSheetOpen: false,
      gitSheetProjectId: null,
      closeGitSheet: vi.fn()
    })
  )
}

beforeEach(() => {
  spawnTerminalInPane.mockReset().mockResolvedValue({ success: true })
  launchAgentInPane.mockReset().mockResolvedValue({ success: true })
  openProjectCanvas.mockReset()
  toastError.mockClear()
  reconcile.mockClear()
  resetReconciledUnresolvedForTests()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({ status: 'unavailable' })
  useAcpStore.setState({ sessions: {}, sessionIndex: [] })
  useBotWorkspaceStore.setState({ bots: [] })
  useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
  useWorkspaceStore.setState({ activeProjectId: '' })
  useGitSheetStore.setState({ open: false, cwd: '', projectId: '', contextKey: '' })
  setActiveTab(null)
})

describe('useTabOpeners working-copy cwd', () => {
  it('spawns a new terminal in the worktree the active chat sits in', async () => {
    const project = seed()
    setChatCwd(`${WT}/src`)
    const { result } = mount(project)
    await act(async () => {
      await result.current.handleCreateTerminalInPane('pane-1')
    })
    expect(spawnTerminalInPane).toHaveBeenCalledWith('pane-1', 'p1', WT, expect.anything())
  })

  it('uses the picked worktree for a tab without a path, and the project folder with no pick', async () => {
    const project = seed()
    const { result } = mount(project)
    await act(async () => {
      await result.current.handleCreateTerminalInPane('pane-1')
    })
    expect(spawnTerminalInPane).toHaveBeenLastCalledWith('pane-1', 'p1', ROOT, expect.anything())

    act(() => useShellLayoutStore.setState({ worktreePickByProject: { p1: WT } }))
    await act(async () => {
      await result.current.handleCreateTerminalInPane('pane-1')
    })
    expect(spawnTerminalInPane).toHaveBeenLastCalledWith('pane-1', 'p1', WT, expect.anything())
  })

  it('honours an explicit cwd argument', async () => {
    const project = seed()
    setChatCwd(`${WT}/src`)
    const { result } = mount(project)
    await act(async () => {
      await result.current.handleCreateTerminalInPane('pane-1', undefined, '/elsewhere')
    })
    expect(spawnTerminalInPane).toHaveBeenCalledWith(
      'pane-1',
      'p1',
      '/elsewhere',
      expect.anything()
    )
  })

  it('launches the CLI agent in the picked worktree instead of the project root', async () => {
    const project = seed()
    const { result } = mount(project)
    act(() => useShellLayoutStore.setState({ worktreePickByProject: { p1: WT } }))
    await act(async () => {
      await result.current.handleLaunchAgent()
    })
    expect(launchAgentInPane).toHaveBeenLastCalledWith(
      'pane-1',
      'p1',
      WT,
      expect.anything(),
      undefined,
      expect.anything()
    )
  })

  it('launches the CLI agent in the active chat worktree when the pick is absent', async () => {
    const project = seed()
    setChatCwd(`${WT}/src`)
    const { result } = mount(project)
    await act(async () => {
      await result.current.handleLaunchAgent()
    })
    expect(launchAgentInPane).toHaveBeenLastCalledWith(
      'pane-1',
      'p1',
      WT,
      expect.anything(),
      undefined,
      expect.anything()
    )
  })

  it('does not launch an agent when the working copy is unresolved', async () => {
    const project = seed()
    setChatCwd(`${GONE}/src`)
    const { result } = mount(project)
    await act(async () => {
      await result.current.handleLaunchAgent()
    })
    expect(launchAgentInPane).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('toasts, reconciles once and does not spawn when the working copy is unresolved', async () => {
    const project = seed()
    setChatCwd(`${GONE}/src`)
    const { result } = mount(project)
    await act(async () => {
      // Back to back: one reconcile in flight serves both.
      await Promise.all([
        result.current.handleCreateTerminalInPane('pane-1'),
        result.current.handleCreateTerminalInPane('pane-1')
      ])
    })
    expect(spawnTerminalInPane).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(2)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('opens the git tab at the resolved working copy', () => {
    const project = seed()
    setChatCwd(`${WT}/src`)
    const addGitTab = vi.spyOn(useWorkspaceStore.getState(), 'addGitTab')
    useWorkspaceStore.setState({ addGitTab })
    const { result } = mount(project)
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).toHaveBeenCalledWith(WT, 'pane-1')
  })

  it('does not open the git tab when unresolved', () => {
    const project = seed()
    setChatCwd(`${GONE}/src`)
    const addGitTab = vi.fn()
    useWorkspaceStore.setState({ addGitTab })
    const { result } = mount(project)
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('opens git history at the active worktree cwd instead of the project root', () => {
    const project = seed()
    setChatCwd(`${WT}/src`)
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitHistoryTab })
    const { result } = mount(project)
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitHistoryTab).toHaveBeenCalledWith(WT, 'pane-1')
  })

  it('refuses git history when the project is explicitly non-Git', () => {
    const project = { ...seed(), isGitRepo: false } as Project
    useProjectStore.setState({ projects: [project], activeProjectId: 'p1' })
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitHistoryTab })
    const { result } = mount(project)
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitHistoryTab).not.toHaveBeenCalled()
  })
})

describe('worktree:open-terminal', () => {
  const fire = async (): Promise<void> => {
    await act(async () => {
      dispatchWorktreeEvent(WORKTREE_EVENTS.OPEN_TERMINAL, { projectId: 'p1' })
      await Promise.resolve()
    })
  }

  it('opens a terminal at the resolved working copy without writing the pick', async () => {
    const project = seed()
    useShellLayoutStore.setState({ worktreePickByProject: { p1: WT } })
    mount(project)
    await fire()
    expect(spawnTerminalInPane).toHaveBeenCalledWith('pane-1', 'p1', WT, expect.anything())
    expect(useShellLayoutStore.getState().worktreePickByProject).toEqual({ p1: WT })
    expect(toastError).not.toHaveBeenCalled()
  })

  it('applies the project default shell and env vars', async () => {
    const project = { ...seed(), defaultShell: 'zsh', envVars: { FOO: 'bar' } } as Project
    useProjectStore.setState({ projects: [project] })
    mount(project)
    await fire()
    expect(spawnTerminalInPane).toHaveBeenCalledWith(
      'pane-1',
      'p1',
      ROOT,
      expect.objectContaining({ shell: 'zsh', envVars: { FOO: 'bar' } })
    )
  })

  it('follows the active chat ahead of the pick', async () => {
    const project = seed()
    setChatCwd(`${WT}/src`)
    mount(project)
    await fire()
    expect(spawnTerminalInPane).toHaveBeenCalledWith('pane-1', 'p1', WT, expect.anything())
  })

  it('toasts "No active pane" when there is no pane', async () => {
    const project = seed()
    useWorkspaceStore.setState({ activePaneId: '' })
    mount(project)
    await fire()
    expect(toastError).toHaveBeenCalledWith('No active pane', expect.anything())
    expect(spawnTerminalInPane).not.toHaveBeenCalled()
  })

  it('toasts the spawn error when the spawn fails', async () => {
    const project = seed()
    spawnTerminalInPane.mockResolvedValue({ success: false, error: 'nope' })
    mount(project)
    await fire()
    expect(toastError).toHaveBeenCalledWith('nope')
  })

  it('does nothing but toast and reconcile when unresolved', async () => {
    const project = seed()
    setChatCwd(GONE)
    mount(project)
    await fire()
    expect(spawnTerminalInPane).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it('stops listening after unmount', async () => {
    const project = seed()
    const { unmount } = mount(project)
    unmount()
    await fire()
    expect(spawnTerminalInPane).not.toHaveBeenCalled()
  })
})

describe('useTabOpeners handleAddTerminal during a project switch', () => {
  it('opens the terminal in a pane of the project on screen', async () => {
    const project = seed()
    const { result } = mount(project)
    await act(async () => {
      result.current.handleAddTerminal('pane-1')
    })
    expect(spawnTerminalInPane).toHaveBeenCalledWith('pane-1', 'p1', ROOT, expect.anything())
  })

  it("spawns nothing while the previous project's tree is still on screen", async () => {
    const project = seed()
    // p1 is selected, but p0's tree (with pane-1) is still the visible one.
    useWorkspaceStore.setState({ activeProjectId: 'p0' })
    const { result } = mount(project)
    await act(async () => {
      result.current.handleAddTerminal('pane-1')
    })
    expect(spawnTerminalInPane).not.toHaveBeenCalled()
    useWorkspaceStore.setState({ activeProjectId: '' })
  })

  it("does not launch an agent while the previous project's tree is still on screen", async () => {
    const project = seed()
    // p1 is selected, but p0's tree (with pane-1) is still the visible one.
    useWorkspaceStore.setState({ activeProjectId: 'p0' })
    const { result } = mount(project)
    await act(async () => {
      await result.current.handleLaunchAgent()
    })
    expect(launchAgentInPane).not.toHaveBeenCalled()
    useWorkspaceStore.setState({ activeProjectId: '' })
  })
})

describe('useTabOpeners in a Bot workspace', () => {
  it('opens a terminal in the bot folder for a pane in the bot tree', async () => {
    const botProject = {
      id: 'bot:dev',
      name: 'Dev',
      color: 'blue',
      path: 'C:/data/bots/dev'
    } as Project
    useWorkspaceStore.setState({ activeProjectId: 'bot:dev' })
    const { result } = mount(botProject)
    await act(async () => {
      result.current.handleAddTerminal('pane-1')
    })
    expect(spawnTerminalInPane).toHaveBeenCalledWith(
      'pane-1',
      'bot:dev',
      'C:/data/bots/dev',
      expect.anything()
    )
    useWorkspaceStore.setState({ activeProjectId: '' })
  })

  it('does not open a canvas for a bot workspace and shows a friendly error', () => {
    useWorkspaceStore.setState({ activeProjectId: 'bot:dev' })
    const { result } = mount(BOT_PROJECT)
    act(() => result.current.handleOpenCanvas())
    expect(openProjectCanvas).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledTimes(1)
    useWorkspaceStore.setState({ activeProjectId: '' })
  })
})

describe('useTabOpeners associated-project Git tabs (#106)', () => {
  function botTab(sessionId: string | null, targetId = 'bot:dev', paneId = 'pane-1'): void {
    useWorkspaceStore.setState({
      activeProjectId: targetId,
      root: {
        type: 'leaf',
        id: paneId,
        tabs: sessionId ? [{ type: 'agent-chat', id: `chat-${sessionId}`, sessionId }] : [],
        activeTabId: sessionId ? `chat-${sessionId}` : null
      },
      activePaneId: paneId
    })
  }

  it('opens bot Git and History tabs on the real associated worktree/project, never virtual ids', async () => {
    seed()
    useBotWorkspaceStore.setState({ bots: [BOT] })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          cwd: `${WT}/src`,
          worktreePath: WT
        })
      }
    })
    botTab('s1')
    const addGitTab = vi.fn()
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitTab, addGitHistoryTab })
    const { result } = mount(BOT_PROJECT)
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).toHaveBeenCalledWith(WT, 'pane-1')
    expect(addGitTab).not.toHaveBeenCalledWith('bot:dev', expect.anything())
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitHistoryTab).toHaveBeenCalledWith(WT, 'pane-1')
  })

  it('switches the Git tab cwd when the active bot session switches project/worktree', () => {
    const p1 = seed()
    const p2 = { ...p1, id: 'p2', name: 'P2', path: ROOT_B, worktrees: [wt('b', WT_B)] }
    useProjectStore.setState({ projects: [p1, p2], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({ bots: [BOT] })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          projectId: '',
          cwd: `${WT}/src`,
          worktreePath: WT
        }),
        s2: mockAcpSession({
          id: 's2',
          botSlug: 'dev',
          projectId: '',
          cwd: `${WT_B}/src`,
          worktreePath: WT_B
        })
      }
    })
    botTab('s1')
    const addGitTab = vi.fn()
    useWorkspaceStore.setState({ addGitTab })
    const { result } = mount(BOT_PROJECT)
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).toHaveBeenLastCalledWith(WT, 'pane-1')

    act(() => botTab('s2'))
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).toHaveBeenLastCalledWith(WT_B, 'pane-1')
  })

  it('refuses Git tabs for a project-less bot and for a session owned by another bot', () => {
    seed()
    useBotWorkspaceStore.setState({ bots: [BOT] })
    botTab(null)
    const addGitTab = vi.fn()
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitTab, addGitHistoryTab })
    const { result } = mount(BOT_PROJECT)
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).not.toHaveBeenCalled()

    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'other',
          cwd: `${WT}/src`,
          worktreePath: WT
        })
      }
    })
    act(() => botTab('s1'))
    act(() => result.current.handleAddGitTab())
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitTab).not.toHaveBeenCalled()
    expect(addGitHistoryTab).not.toHaveBeenCalled()
  })

  it('opens bot History at the owning main project when the session worktree was removed', () => {
    seed()
    useBotWorkspaceStore.setState({ bots: [BOT] })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          projectId: '',
          cwd: `${GONE}/src`,
          worktreePath: GONE
        })
      }
    })
    botTab('s1')
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitHistoryTab })
    const { result } = mount(BOT_PROJECT)
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitHistoryTab).toHaveBeenCalledWith(ROOT, 'pane-1')
    expect(toastError).not.toHaveBeenCalled()
  })

  it('keeps whole-repo History on the project root when the project worktree is unresolved', () => {
    const project = seed()
    setChatCwd(`${GONE}/src`)
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({ id: 's1', cwd: `${GONE}/src`, worktreePath: GONE })
      }
    })
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitHistoryTab })
    const { result } = mount(project)
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitHistoryTab).toHaveBeenCalledWith(ROOT, 'pane-1')
  })

  it('closes the mobile Git sheet when the bot session context switches worktree', () => {
    const p1 = seed()
    const p2 = { ...p1, id: 'p2', name: 'P2', path: ROOT_B, worktrees: [wt('b', WT_B)] }
    useProjectStore.setState({ projects: [p1, p2], activeProjectId: 'p1' })
    useBotWorkspaceStore.setState({ bots: [BOT] })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          projectId: '',
          cwd: `${WT}/src`,
          worktreePath: WT
        }),
        s2: mockAcpSession({
          id: 's2',
          botSlug: 'dev',
          projectId: '',
          cwd: `${WT_B}/src`,
          worktreePath: WT_B
        })
      }
    })
    botTab('s1')
    const target = parseWorkspaceTarget('bot:dev')
    const contextKey = workspaceContextKey(getWorkspaceContext(target, BOT_PROJECT))
    useGitSheetStore.setState({ open: true, cwd: WT, projectId: 'p1', contextKey })
    const closeGitSheet = vi.fn()
    renderHook(() =>
      useTabOpeners({
        activeProject: BOT_PROJECT,
        activeProjectId: 'bot:dev',
        pathname: '/',
        navigate: vi.fn(),
        setIsCommandPaletteOpen: vi.fn(),
        gitSheetOpen: true,
        gitSheetProjectId: 'p1',
        closeGitSheet
      })
    )
    expect(closeGitSheet).not.toHaveBeenCalled()

    act(() => botTab('s2'))
    expect(closeGitSheet).toHaveBeenCalled()
  })

  it('opens a group Git tab only for the explicitly selected mounted project', () => {
    seed()
    const projectB = { ...seed(), id: 'p2', name: 'P2', path: ROOT_B, worktrees: [wt('b', WT_B)] }
    useProjectStore.setState({
      projects: [useProjectStore.getState().projects[0], projectB],
      activeProjectId: 'p1'
    })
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
    useWorkspaceStore.setState({
      activeProjectId: 'group:g1',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
    const groupProject = {
      id: 'group:g1',
      name: 'Crew',
      color: 'blue',
      path: '',
      isGitRepo: false
    } as Project
    const addGitTab = vi.fn()
    const addGitHistoryTab = vi.fn()
    useWorkspaceStore.setState({ addGitTab, addGitHistoryTab })
    const { result } = mount(groupProject)

    // No explicit selection: never falls back to the first mounted project.
    act(() => result.current.handleAddGitTab())
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitTab).not.toHaveBeenCalled()
    expect(addGitHistoryTab).not.toHaveBeenCalled()

    act(() =>
      useBotGroupsStore.setState((state) => ({
        selectedProjectByGroup: { ...state.selectedProjectByGroup, g1: 'p2' }
      }))
    )
    act(() => useShellLayoutStore.setState({ worktreePickByProject: { p2: WT_B } }))
    act(() => result.current.handleAddGitTab())
    expect(addGitTab).toHaveBeenCalledWith(WT_B, 'pane-1')
    expect(addGitTab).not.toHaveBeenCalledWith('group:g1', expect.anything())
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitHistoryTab).toHaveBeenLastCalledWith(WT_B, 'pane-1')

    act(() =>
      useBotGroupsStore.setState((state) => ({
        selectedProjectByGroup: { ...state.selectedProjectByGroup, g1: 'not-mounted' }
      }))
    )
    addGitTab.mockClear()
    addGitHistoryTab.mockClear()
    act(() => result.current.handleAddGitTab())
    act(() => result.current.handleAddGitHistoryTab())
    expect(addGitTab).not.toHaveBeenCalled()
    expect(addGitHistoryTab).not.toHaveBeenCalled()
  })
})
