/**
 * Unit tests for launchAgentInPane orchestration (ADR-004.4).
 *
 * Verifies the agent is spawned with program/args/kind:'agent', the prompt is
 * passed as a discrete arg (never interpolated), the terminal is tagged with
 * descriptive agent metadata, and the seed prompt is NOT stored on the record.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockSetTerminals,
  mockSelectTerminal,
  mockAddTabToPane,
  mockAddTabToParkedPane,
  mockTerminalApiSpawn,
  mockTerminalApiKill,
  mockEnsureWorktreeSymlinks,
  mockLogFrontendError,
  mockTerminals,
  workspaceState
} = vi.hoisted(() => {
  const mockSetTerminals = vi.fn()
  const mockSelectTerminal = vi.fn()
  const mockAddTabToPane = vi.fn()
  const mockAddTabToParkedPane = vi.fn()
  return {
    mockSetTerminals,
    mockSelectTerminal,
    mockAddTabToPane,
    mockAddTabToParkedPane,
    mockTerminalApiSpawn: vi.fn(),
    mockTerminalApiKill: vi.fn(),
    mockEnsureWorktreeSymlinks: vi.fn(),
    mockLogFrontendError: vi.fn(),
    mockTerminals: [] as Array<{ projectId: string; id?: string; ptyId?: string }>,
    workspaceState: {
      activeProjectId: 'proj-1',
      activePaneId: 'pane-1',
      root: null as unknown,
      parkedTrees: {} as Record<string, unknown>,
      addTabToPane: mockAddTabToPane,
      addTabToParkedPane: mockAddTabToParkedPane
    }
  }
})

vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: {
    getState: () => ({
      terminals: mockTerminals,
      setTerminals: mockSetTerminals,
      selectTerminal: mockSelectTerminal
    })
  }
}))

vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: {
    getState: () => workspaceState
  }
}))

vi.mock('@/stores/project-store', () => ({
  useProjectStore: {
    getState: () => ({
      activeProjectId: 'proj-1',
      projects: [
        { id: 'proj-0', name: 'Old', path: '/old', envVars: [] },
        {
          id: 'proj-1',
          name: 'Test',
          path: '/test',
          envVars: [],
          worktrees: [
            {
              id: 'wt-1',
              name: 'wt',
              branch: 'wt',
              path: '/work/wt',
              createdAt: '2026-01-01T00:00:00.000Z'
            }
          ]
        },
        { id: 'proj-2', name: 'Other', path: '/other', envVars: [] }
      ]
    })
  }
}))

vi.mock('@/lib/api', () => ({
  terminalApi: { spawn: mockTerminalApiSpawn, kill: mockTerminalApiKill }
}))

vi.mock('@/lib/env-parser', async (orig) => {
  const actual = await orig<typeof import('@/lib/env-parser')>()
  return {
    ...actual,
    passThroughProjectEnv: () => ({ env: {}, hasProjectEnv: false })
  }
})

vi.mock('@/lib/worktree-context', () => ({
  ensureWorktreeSymlinks: mockEnsureWorktreeSymlinks
}))

vi.mock('@/lib/log-api', () => ({ logFrontendError: mockLogFrontendError }))

import { launchAgentInPane } from '@/lib/agent-launch'
import { getBuiltInAgent } from '@/lib/agents/agent-registry'
import { mockSpawnedTerminal } from '@/lib/test-utils/terminal'

const claude = getBuiltInAgent('claude-code')!
const gemini = getBuiltInAgent('gemini-cli')!

function leaf(id: string) {
  return { type: 'leaf' as const, id, tabs: [], activeTabId: null }
}

function parkedWorkspace(id: string) {
  return {
    root: leaf(id),
    activePaneId: id,
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  }
}

function deferredSpawn() {
  let resolve!: (value: unknown) => void
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function lastCreatedTerminal(): Record<string, unknown> {
  const batch = mockSetTerminals.mock.calls.at(-1)?.[0] as Array<Record<string, unknown>>
  return batch[batch.length - 1]
}

describe('launchAgentInPane', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAddTabToParkedPane.mockReturnValue(true)
    mockTerminalApiKill.mockResolvedValue({ success: true, data: undefined })
    mockEnsureWorktreeSymlinks.mockResolvedValue(undefined)
    mockSetTerminals.mockImplementation((next: typeof mockTerminals) => {
      mockTerminals.splice(0, mockTerminals.length, ...next)
    })
    mockTerminals.length = 0
    workspaceState.activeProjectId = 'proj-1'
    workspaceState.activePaneId = 'pane-1'
    workspaceState.root = leaf('pane-1')
    workspaceState.parkedTrees = {}
    // CAP-3: spawn is the only claim issuance path — the fixture carries the
    // issued lease credential alongside the terminal info.
    mockTerminalApiSpawn.mockResolvedValue({
      success: true,
      data: mockSpawnedTerminal({ shell: 'claude', claim: 'claim-agent-1' })
    })
  })

  it('spawns with program/args/kind:agent and a positional prompt', async () => {
    const result = await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'explain this')
    expect(result.success).toBe(true)
    expect(mockTerminalApiSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        cwd: '/test',
        program: 'claude',
        args: ['explain this'],
        kind: 'agent'
      })
    )
  })

  it('uses the flag form for gemini', async () => {
    await launchAgentInPane('pane-1', 'proj-1', '/test', gemini, 'query')
    expect(mockTerminalApiSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        program: 'gemini',
        args: ['-i', 'query'],
        kind: 'agent'
      })
    )
  })

  it('passes a dangerous prompt as a single discrete arg', async () => {
    const dangerous = '"; rm -rf ~ # `whoami`'
    await launchAgentInPane('pane-1', 'proj-1', '/test', claude, dangerous)
    const opts = mockTerminalApiSpawn.mock.calls[0][0]
    expect(opts.args).toEqual([dangerous])
  })

  it('tags the terminal with agent metadata excluding the seed prompt', async () => {
    await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'do a thing')
    expect(mockSetTerminals).toHaveBeenCalled()
    expect(lastCreatedTerminal()).toMatchObject({
      kind: 'agent',
      agentId: 'claude-code',
      agentName: 'Claude Code',
      agentProgram: 'claude',
      agentArgs: [],
      ptyId: 'pty-1'
    })
    expect(JSON.stringify(lastCreatedTerminal())).not.toContain('do a thing')
  })

  it('captures the issued claim on the created terminal record', async () => {
    const result = await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    expect(result.success).toBe(true)
    // CAP-3: the lease credential lands in the batched set() record alongside
    // the ptyId — no spawn path may produce a lease-less terminal record.
    expect(lastCreatedTerminal()).toMatchObject({
      ptyId: 'pty-1',
      claim: 'claim-agent-1'
    })
  })

  it('omits the claim key when the spawn response carries none', async () => {
    mockTerminalApiSpawn.mockResolvedValue({
      success: true,
      data: { id: 'pty-2', shell: 'claude', cwd: '/test' }
    })

    await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    expect(lastCreatedTerminal()).not.toHaveProperty('claim')
  })

  it('names the terminal after the agent, selects it, and adds a tab', async () => {
    const result = await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')
    expect(result.terminalId).toBeTruthy()
    expect(lastCreatedTerminal()).toMatchObject({
      name: 'Claude Code',
      projectId: 'proj-1',
      shell: 'claude',
      cwd: '/test'
    })
    expect(mockSelectTerminal).toHaveBeenCalledWith(result.terminalId)
    expect(mockAddTabToPane).toHaveBeenCalledWith(
      'pane-1',
      expect.objectContaining({ type: 'terminal', terminalId: result.terminalId })
    )
  })

  it('passes the prompt positionally for pi', async () => {
    const pi = getBuiltInAgent('pi')!
    await launchAgentInPane('pane-1', 'proj-1', '/test', pi, 'ignored prompt')
    expect(mockTerminalApiSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        program: 'pi',
        args: ['ignored prompt'],
        kind: 'agent'
      })
    )
  })

  it('shows the host terminal_limit refusal and records nothing', async () => {
    const hostMessage =
      'Terminal limit reached (10 per project, 30 total): this project is at its limit'
    mockTerminals.push({ projectId: 'proj-1' }, { projectId: 'proj-1' })
    mockTerminalApiSpawn.mockResolvedValue({
      success: false,
      error: hostMessage,
      code: 'TERMINAL_LIMIT'
    })
    const result = await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')
    expect(result).toEqual({ success: false, error: hostMessage })
    expect(mockSetTerminals).not.toHaveBeenCalled()
    expect(mockAddTabToPane).not.toHaveBeenCalled()
  })

  it('surfaces a spawn failure as a result error', async () => {
    mockTerminalApiSpawn.mockResolvedValue({ success: false, error: 'no binary' })
    const result = await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')
    expect(result.success).toBe(false)
    expect(result.error).toBe('no binary')
    expect(mockSetTerminals).not.toHaveBeenCalled()
  })

  it('does not spawn while the project is still on a slow switch', async () => {
    // proj-1 is selected, but proj-0's tree is still the committed one on screen.
    workspaceState.activeProjectId = 'proj-0'

    const result = await launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    expect(result.success).toBe(false)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockSetTerminals).not.toHaveBeenCalled()
    expect(mockAddTabToPane).not.toHaveBeenCalled()
  })

  it('parks the tab in its own tree when a same-named pane is on screen for another project', async () => {
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)

    // Switched to proj-2, whose tree also has a 'pane-1'. proj-1's pane is parked.
    workspaceState.activeProjectId = 'proj-2'
    workspaceState.root = leaf('pane-1')
    workspaceState.parkedTrees = { 'proj-1': parkedWorkspace('pane-1') }
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(true)
    expect(mockAddTabToPane).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockAddTabToParkedPane).toHaveBeenCalledWith(
      'proj-1',
      'pane-1',
      expect.objectContaining({ type: 'terminal', terminalId: result.terminalId })
    )
  })

  it('returns the tab to the visible tree when the user switches back before spawn resolves', async () => {
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    workspaceState.activeProjectId = 'proj-2'
    workspaceState.root = leaf('pane-2')
    workspaceState.parkedTrees = { 'proj-1': parkedWorkspace('pane-1') }
    workspaceState.activeProjectId = 'proj-1'
    workspaceState.root = leaf('pane-1')
    workspaceState.parkedTrees = { 'proj-2': parkedWorkspace('pane-2') }
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(true)
    expect(mockAddTabToParkedPane).not.toHaveBeenCalled()
    expect(mockAddTabToPane).toHaveBeenCalledWith(
      'pane-1',
      expect.objectContaining({ type: 'terminal', terminalId: result.terminalId })
    )
  })

  it('releases only its newly spawned PTY when the pane closes before spawn resolves', async () => {
    mockTerminals.push({ id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' })
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    // The pane disappeared while the spawn was in flight; no parked copy exists.
    workspaceState.root = leaf('pane-other')
    workspaceState.activePaneId = 'pane-other'
    workspaceState.parkedTrees = {}
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-1', shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(false)
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-1')
    expect(mockTerminalApiKill).not.toHaveBeenCalledWith('pty-other')
    expect(mockSetTerminals).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockAddTabToPane).not.toHaveBeenCalled()
    expect(mockAddTabToParkedPane).not.toHaveBeenCalled()
    expect(mockTerminals).toEqual([{ id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' }])
  })

  it('does not spawn if the pane disappears while worktree symlinks are being prepared', async () => {
    const gate = deferredSpawn()
    mockEnsureWorktreeSymlinks.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/work/wt', claude, 'x')
    expect(mockEnsureWorktreeSymlinks).toHaveBeenCalledWith('proj-1')

    workspaceState.root = leaf('pane-other')
    workspaceState.activePaneId = 'pane-other'
    gate.resolve(undefined)

    const result = await launching
    expect(result.success).toBe(false)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockSetTerminals).not.toHaveBeenCalled()
  })

  it('keeps the terminal recoverable when releasing a closed-pane PTY fails', async () => {
    mockTerminals.push({ id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' })
    mockTerminalApiKill.mockResolvedValueOnce({
      success: false,
      error: 'cleanup refused',
      code: 'CLEANUP_FAILED'
    })
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    workspaceState.root = leaf('pane-other')
    workspaceState.activePaneId = 'pane-other'
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-1', shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/pty-1/)
    expect(result.error).toMatch(/cleanup refused/)
    expect(result.terminalId).toBeTruthy()
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-1')
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockAddTabToPane).not.toHaveBeenCalled()
    expect(mockAddTabToParkedPane).not.toHaveBeenCalled()
    expect(mockTerminals).toEqual([
      { id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' },
      expect.objectContaining({
        id: result.terminalId,
        projectId: 'proj-1',
        ptyId: 'pty-1',
        kind: 'agent'
      })
    ])
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'agent-launch',
        message: expect.stringMatching(/pty-1.*cleanup refused/i)
      })
    )
  })

  it('keeps the terminal recoverable when releasing a closed-pane PTY throws', async () => {
    mockTerminalApiKill.mockRejectedValueOnce(new Error('cleanup ipc down'))
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    workspaceState.root = leaf('pane-other')
    workspaceState.activePaneId = 'pane-other'
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-1', shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/pty-1/)
    expect(result.error).toMatch(/cleanup ipc down/)
    expect(mockTerminals.some((t) => t.ptyId === 'pty-1')).toBe(true)
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'agent-launch',
        message: expect.stringMatching(/pty-1.*cleanup ipc down/i)
      })
    )
  })

  it('keeps this terminal recoverable when a failed parked tab cannot release its PTY', async () => {
    mockTerminals.push({ id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' })
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    workspaceState.activeProjectId = 'proj-2'
    workspaceState.root = leaf('pane-1')
    workspaceState.parkedTrees = { 'proj-1': parkedWorkspace('pane-1') }
    mockAddTabToParkedPane.mockReturnValue(false)
    mockTerminalApiKill.mockResolvedValueOnce({
      success: false,
      error: 'still alive',
      code: 'KILL_FAILED'
    })
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-1', shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/pty-1/)
    expect(result.error).toMatch(/still alive/)
    expect(result.terminalId).toBeTruthy()
    expect(mockAddTabToParkedPane).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-1')
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockTerminals).toEqual([
      { id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' },
      expect.objectContaining({
        id: result.terminalId,
        projectId: 'proj-1',
        ptyId: 'pty-1'
      })
    ])
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'agent-launch',
        message: expect.stringMatching(/pty-1.*still alive/i)
      })
    )
  })

  it('removes only its own record when a failed parked tab releases the PTY successfully', async () => {
    mockTerminals.push({ id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' })
    const gate = deferredSpawn()
    mockTerminalApiSpawn.mockReturnValueOnce(gate.promise)
    const launching = launchAgentInPane('pane-1', 'proj-1', '/test', claude, 'x')

    workspaceState.activeProjectId = 'proj-2'
    workspaceState.root = leaf('pane-1')
    workspaceState.parkedTrees = { 'proj-1': parkedWorkspace('pane-1') }
    mockAddTabToParkedPane.mockReturnValue(false)
    gate.resolve({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-1', shell: 'claude', claim: 'claim-agent-1' })
    })

    const result = await launching
    expect(result.success).toBe(false)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-1')
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockTerminals).toEqual([{ id: 'other-term', projectId: 'proj-1', ptyId: 'pty-other' }])
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        source: 'agent-launch',
        message: expect.stringMatching(/Released PTY pty-1/)
      })
    )
  })
})
