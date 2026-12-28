import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockSpawn, mockKill, mockCreateSnapshot } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  mockKill: vi.fn(),
  mockCreateSnapshot: vi.fn(async () => undefined)
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    terminalApi: { ...actual.terminalApi, spawn: mockSpawn, kill: mockKill }
  }
})
vi.mock('@/lib/worktree-context', () => ({ ensureWorktreeSymlinks: vi.fn(async () => {}) }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/stores/snapshot-store', () => ({
  useSnapshotActions: () => ({
    createSnapshot: mockCreateSnapshot,
    loadSnapshots: vi.fn(),
    deleteSnapshot: vi.fn(),
    renameSnapshot: vi.fn(),
    getSnapshot: vi.fn(async () => null),
    clearSnapshots: vi.fn()
  }),
  useSnapshotLoading: () => false,
  useSnapshots: () => []
}))

import { useCreateSnapshot } from '@/hooks/use-snapshots'
import { launchAgentInPane } from '@/lib/agent-launch'
import { getBuiltInAgent } from '@/lib/agents/agent-registry'
import { mockSpawnedTerminal } from '@/lib/test-utils/terminal'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const claude = getBuiltInAgent('claude-code')!

const leaf = (id: string) => ({ type: 'leaf' as const, id, tabs: [], activeTabId: null })
const parked = (id: string) => ({
  root: leaf(id),
  activePaneId: id,
  fullscreenPaneId: null,
  agentLauncherPaneId: null,
  agentBrowserPaneId: null
})

describe('launchAgentInPane late parked arrival keeps the visible project selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockKill.mockResolvedValue({ success: true, data: undefined })
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'A', color: 'blue', path: '/a' },
        { id: 'p2', name: 'B', color: 'green', path: '/b' }
      ],
      activeProjectId: 'p1',
      isLoaded: true
    } as never)
    useWorkspaceStore.setState({
      activeProjectId: 'p1',
      root: leaf('pane-a'),
      activePaneId: 'pane-a',
      parkedTrees: {}
    } as never)
    useTerminalStore.setState({
      terminals: [],
      activeTerminalId: '',
      ptyIdIndex: new Map()
    } as never)
  })

  it('does not steal B selection or change snapshot activeId when A spawn parks late', async () => {
    let resolveSpawn!: (value: unknown) => void
    mockSpawn.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSpawn = resolve
      })
    )
    const launching = launchAgentInPane('pane-a', 'p1', '/a', claude, 'x')
    expect(mockSpawn).toHaveBeenCalledTimes(1)

    // The user switched to B while A's spawn was in flight. A's pane is parked.
    useProjectStore.setState({ activeProjectId: 'p2' } as never)
    useWorkspaceStore.setState({
      activeProjectId: 'p2',
      root: leaf('pane-b'),
      activePaneId: 'pane-b',
      parkedTrees: { p1: parked('pane-a') }
    } as never)
    const bTerminal = {
      id: 'b-term',
      name: 'B terminal',
      projectId: 'p2',
      shell: 'bash',
      cwd: '/b',
      output: [],
      healthStatus: 'running',
      isHidden: false,
      isActive: true
    }
    useTerminalStore.setState({
      terminals: [bTerminal],
      activeTerminalId: 'b-term',
      ptyIdIndex: new Map([['pty-b', 'b-term']])
    } as never)

    resolveSpawn({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-1', shell: 'claude', claim: 'claim-agent-1' })
    })
    const result = await launching
    expect(result.success).toBe(true)
    expect(result.terminalId).toBeTruthy()

    const terminalState = useTerminalStore.getState()
    expect(terminalState.activeTerminalId).toBe('b-term')
    expect(terminalState.terminals.find((t) => t.id === 'b-term')?.isActive).toBe(true)
    const created = terminalState.terminals.find((t) => t.id === result.terminalId)
    expect(created).toMatchObject({ projectId: 'p1', ptyId: 'pty-1', kind: 'agent' })
    expect(created?.isActive).toBeFalsy()
    expect(terminalState.terminals).toHaveLength(2)

    const parkedPane = useWorkspaceStore.getState().parkedTrees.p1?.root
    expect(JSON.stringify(parkedPane)).toContain(`term-${result.terminalId}`)

    // A B-project snapshot still points at B's selected terminal, never A's.
    const snapshotHook = renderHook(() => useCreateSnapshot('p2'))
    await snapshotHook.result.current('B snapshot')
    expect(mockCreateSnapshot).toHaveBeenCalledTimes(1)
    const args = mockCreateSnapshot.mock.calls[0] as unknown[]
    expect(args[0]).toBe('B snapshot')
    expect(args[2]).toBe('p2')
    expect(args[3]).toEqual([
      expect.objectContaining({ id: 'b-term', name: 'B terminal', cwd: '/b' })
    ])
    expect(args[4]).toBe('b-term')
  })
})
