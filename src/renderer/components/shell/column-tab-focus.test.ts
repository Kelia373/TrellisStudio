import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockAcpSession } from '@/lib/test-utils/acp'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { openChangesTab } from './column-tab-focus'

const { mockLog } = vi.hoisted(() => ({ mockLog: vi.fn() }))

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    read: vi.fn(),
    write: vi.fn(),
    writeDebounced: vi.fn(() => Promise.resolve({ success: true })),
    delete: vi.fn()
  }
}))

vi.mock('@/lib/log-api', () => ({ logFrontendError: mockLog }))

describe('openChangesTab', () => {
  beforeEach(() => {
    mockLog.mockClear()
    resetShellLayoutStoreForTests()
    useShellLayoutStore.setState({
      status: 'ready',
      sidePanelVisible: false,
      lastColumnTabByProject: {}
    })
    document.body.replaceChildren()
    const button = document.createElement('button')
    button.id = 'tool-strip-changes'
    document.body.append(button)
    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotWorkspaceStore.setState({ bots: [] })
    useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
    useProjectStore.setState({
      projects: [
        {
          id: 'p1',
          name: 'One',
          color: 'blue',
          path: '/repo',
          gitBranch: 'main',
          isGitRepo: true,
          worktrees: [
            {
              id: 'w1',
              name: 'a',
              branch: 'feat/a',
              path: '/repo/.termul/worktrees/a',
              createdAt: '2026-01-01T00:00:00.000Z'
            }
          ]
        }
      ],
      activeProjectId: 'p1'
    })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
  })

  it('opens Changes in the right panel for the chat working copy and focuses the strip button', () => {
    openChangesTab('p1', '/repo/wt-a')

    const state = useShellLayoutStore.getState()
    expect(state.sidePanelVisibleByProject.p1).toBe(true)
    expect(state.sidePanelVisible).toBe(false)
    expect(state.lastColumnTabByProject.p1).toBe('changes')
    expect(state.worktreePickByProject.p1).toBe('/repo/wt-a')
    expect(document.activeElement).toBe(document.getElementById('tool-strip-changes'))
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        source: 'column-tab-focus',
        message: 'openChangesTab: show Changes in the right panel for project p1'
      })
    )
  })

  it('opens a bot Changes view for an owned session worktree without writing a virtual worktree pick', () => {
    const WT = '/repo/.termul/worktrees/a'
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'dev',
          cwd: `${WT}/src`,
          worktreePath: WT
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
    mockLog.mockClear()
    openChangesTab('', `${WT}/src`)
    const state = useShellLayoutStore.getState()
    expect(state.sidePanelVisibleByProject['bot:dev']).toBe(true)
    expect(state.sidePanelVisible).toBe(false)
    expect(state.lastColumnTabByProject).toEqual({ 'bot:dev': 'changes' })
    expect(state.worktreePickByProject).toEqual({})
    expect(mockLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        source: 'column-tab-focus',
        message: expect.stringContaining('bot:dev')
      })
    )
  })

  it('does not open Changes for an unowned bot session or a group without explicit selection', () => {
    const WT = '/repo/.termul/worktrees/a'
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'dev', name: 'Dev', folderPath: 'C:/data/bots/dev' } as never]
    })
    useAcpStore.setState({
      sessions: {
        s1: mockAcpSession({
          id: 's1',
          botSlug: 'other-bot',
          cwd: `${WT}/src`,
          worktreePath: WT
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
    openChangesTab('', `${WT}/src`)
    let state = useShellLayoutStore.getState()
    expect(state.lastColumnTabByProject).toEqual({})
    expect(state.sidePanelVisible).toBe(false)
    expect(state.worktreePickByProject).toEqual({})

    useAcpStore.setState({ sessions: {}, sessionIndex: [] })
    useBotGroupsStore.setState({
      groups: [
        {
          id: 'g1',
          slug: 'crew',
          name: 'Crew',
          description: '',
          projectIds: ['p1'],
          createdAt: 1,
          updatedAt: 1,
          members: []
        }
      ],
      selectedProjectByGroup: {}
    })
    useWorkspaceStore.setState({
      activeProjectId: 'group:g1',
      root: { type: 'leaf', id: 'pane-group', tabs: [], activeTabId: null },
      activePaneId: 'pane-group'
    })
    openChangesTab('', '')
    state = useShellLayoutStore.getState()
    expect(state.lastColumnTabByProject).toEqual({})
    expect(state.sidePanelVisible).toBe(false)
    expect(state.worktreePickByProject).toEqual({})
  })

  it('opens a group Changes view only for the explicitly selected mounted project', () => {
    useBotGroupsStore.setState({
      groups: [
        {
          id: 'g1',
          slug: 'crew',
          name: 'Crew',
          description: '',
          projectIds: ['p1'],
          createdAt: 1,
          updatedAt: 1,
          members: []
        }
      ],
      selectedProjectByGroup: { g1: 'p1' }
    })
    useWorkspaceStore.setState({
      activeProjectId: 'group:g1',
      root: { type: 'leaf', id: 'pane-group', tabs: [], activeTabId: null },
      activePaneId: 'pane-group'
    })
    mockLog.mockClear()
    openChangesTab('', '')
    const state = useShellLayoutStore.getState()
    expect(state.sidePanelVisibleByProject['group:g1']).toBe(true)
    expect(state.sidePanelVisible).toBe(false)
    expect(state.lastColumnTabByProject).toEqual({ 'group:g1': 'changes' })
    expect(state.worktreePickByProject).toEqual({})
  })
})
