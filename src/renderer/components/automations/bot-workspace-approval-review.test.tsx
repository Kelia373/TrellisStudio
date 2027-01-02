/**
 * Desktop Bot workspace behavior: the Rail's Automations entry accepts the
 * virtual `bot:<slug>` workspace id, renders the Automations tab, selects the
 * bot automation whose run is parked on an approval, and reaches Review/run
 * detail using the parked run alone (no bot item exists in this test).
 *
 * The approval actions run against the real desktop write-admission hook and
 * cache (seeded by `primeServerCapability` as the Tauri app boot does), not a
 * forced-admitted hook mock. All host/automation APIs are isolated frontend
 * doubles: no Tauri invoke, real database, agent process or transcript is
 * involved.
 */
import type {
  Automation,
  AutomationId,
  AutomationRun,
  AutomationStep,
  Graph,
  NodeId,
  RunId
} from '@shared/types/automation.types'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { automationWith, detailWith, runWith } from '@/lib/test-utils/automation-fixtures'
import { resetFramerMotionTestState } from '@/test-utils/mock-framer-motion'
import type { Project } from '@/types/project'

const BOT_WORKSPACE = 'bot:arch'
const QUIET_ID = 'auto-quiet' as AutomationId
const WAITING_ID = 'auto-waiting' as AutomationId
const RUN_ID = 'run-7' as RunId
const OTHER_RUN_ID = 'run-8' as RunId
const GATE_ID = 'gate' as NodeId
const STARTED = 1_773_046_800_000
const UNTIL = STARTED + 3_600_000

const waitingGraph: Graph = {
  nodes: [
    {
      id: GATE_ID,
      label: 'Approve release?',
      spec: { kind: 'approval', message: 'Ship {{trigger.kind}}?', timeout_ms: 3_600_000 }
    },
    {
      id: 'notify' as NodeId,
      label: 'Notify',
      spec: { kind: 'transform', fields: [{ name: 'text', value: 'shipped' }] }
    }
  ],
  edges: [
    { from: 'trigger', port: 'out', to: GATE_ID },
    { from: GATE_ID, port: 'out', to: 'notify' as NodeId }
  ]
}

const quietAutomation = automationWith({
  id: QUIET_ID,
  name: 'Quiet digest',
  project_id: BOT_WORKSPACE,
  bot_slug: 'arch'
})
const waitingAutomation = automationWith({
  id: WAITING_ID,
  name: 'Waiting release',
  project_id: BOT_WORKSPACE,
  bot_slug: 'arch',
  graph: waitingGraph
})
const parkedRunFor = (id: RunId, overrides: Partial<AutomationRun> = {}): AutomationRun =>
  runWith({
    id,
    automation_id: WAITING_ID,
    graph: waitingGraph,
    status: 'running',
    finished_at: null,
    stop_reason: null,
    summary: null,
    conversation_id: null,
    worktree_id: null,
    parked: { node_id: GATE_ID, iteration: null, until: UNTIL },
    ...overrides
  })
const parkedRun = parkedRunFor(RUN_ID)
const settledRun = (
  id: RunId,
  status: 'succeeded' | 'failed',
  stopReason: string | null = null
): AutomationRun =>
  parkedRunFor(id, {
    status,
    parked: null,
    finished_at: UNTIL,
    stop_reason: stopReason,
    summary: status === 'succeeded' ? 'Done' : null
  })
const gateStepFor = (runId: RunId, overrides: Partial<AutomationStep> = {}): AutomationStep => ({
  run_id: runId,
  node_id: GATE_ID,
  iteration: null,
  status: 'waiting',
  output: { message: 'Ship release?' },
  error: null,
  started_at: STARTED,
  finished_at: null,
  wait_until: UNTIL,
  ...overrides
})
const gateStep = gateStepFor(RUN_ID)
const settledGateStep = (
  runId: RunId,
  outcome: 'approved' | 'rejected' | 'timed_out'
): AutomationStep =>
  gateStepFor(runId, {
    status: outcome === 'approved' ? 'succeeded' : 'failed',
    output: { message: 'Ship release?', decision: outcome, decided_at: UNTIL },
    error:
      outcome === 'timed_out' ? 'approval timed out' : outcome === 'rejected' ? 'rejected' : null,
    finished_at: UNTIL
  })
const projects: Project[] = [
  { id: 'p1', name: 'Alpha', color: 'blue', path: '/repo/alpha', isGitRepo: true }
]

const hosted = vi.hoisted(() => ({
  automations: [] as Automation[],
  runsByAutomation: {} as Record<string, AutomationRun[]>,
  stepsByRun: {} as Record<string, AutomationStep[]>,
  listedProjects: [] as string[]
}))
const toast = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }))
const fetchMock = vi.hoisted(() => vi.fn())

vi.mock('sonner', () => ({ toast }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))
vi.mock('@/hooks/use-pane-dnd', () => ({
  usePaneDnd: () => ({ isDragging: false, previewTarget: null })
}))
vi.mock('framer-motion', async (importOriginal) => {
  const { installFramerMotionMock } = await import('@/test-utils/mock-framer-motion')
  return installFramerMotionMock(importOriginal)
})
vi.mock('@/lib/automation-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/automation-api')>()
  const ok = <T,>(data: T) => Promise.resolve({ success: true as const, data })
  return {
    ...actual,
    listAutomations: vi.fn((projectId: string) => {
      hosted.listedProjects.push(projectId)
      return ok(hosted.automations.filter((automation) => automation.project_id === projectId))
    }),
    listBotAutomations: vi.fn(() => ok([])),
    listAutomationSuggestions: vi.fn(() => ok([])),
    getAutomation: vi.fn((id: AutomationId) => {
      const automation = hosted.automations.find((candidate) => candidate.id === id)
      return automation
        ? ok(detailWith(automation))
        : Promise.resolve({ success: false as const, error: 'automation not found' })
    }),
    listAutomationRuns: vi.fn((id: AutomationId) => ok(hosted.runsByAutomation[id] ?? [])),
    getAutomationRunSteps: vi.fn((runId: RunId) => ok(hosted.stepsByRun[runId] ?? [])),
    decideAutomationApproval: vi.fn(() => ok(true)),
    markAutomationSeen: vi.fn(() => ok(undefined))
  }
})

vi.mock('@/components/ProjectSidebar', () => ({ ProjectSidebar: () => null }))
vi.mock('@/components/shell/RailHeader', () => ({ RailHeader: () => null }))
vi.mock('@/components/shell/RailFooter', () => ({ RailFooter: () => null }))
vi.mock('@/components/shell/rail/RailProjectChats', () => ({ RailProjectChats: () => null }))
vi.mock('@/hooks/use-worktree-reconciler', () => ({ useWorktreeReconciler: vi.fn() }))
vi.mock('@/lib/tauri-traffic-lights', () => ({
  setTrafficLightsHidden: vi.fn(async () => {})
}))
vi.mock('@/components/workspace/WorkspaceTabBar', () => ({ WorkspaceTabBar: () => null }))
vi.mock('@/components/workspace/DropZoneOverlay', () => ({ DropZoneOverlay: () => null }))
vi.mock('@/components/agents/AgentLauncher', () => ({
  AgentLauncher: () => null
}))
vi.mock('@/components/agents/AgentIcon', () => ({ AgentIcon: () => null }))

import { useAutomationFocus } from '@/components/automations/automation-focus'
import { ShellRail } from '@/components/shell/ShellRail'
import { PaneContent } from '@/components/workspace/PaneContent'
import {
  decideAutomationApproval,
  getAutomationRunSteps,
  listAutomationRuns,
  listBotAutomations
} from '@/lib/automation-api'
import {
  __resetServerCapabilityCache,
  getServerCapabilitySnapshot,
  isTauriContext,
  primeServerCapability,
  serverAdmitsRemoteWrites
} from '@/lib/tauri-runtime'
import { expectNotWriteGated } from '@/lib/test-utils/write-gate'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import {
  automationsTabId,
  createProjectWorkspace,
  useWorkspaceStore
} from '@/stores/workspace-store'

function BotWorkspaceHarness(): React.JSX.Element {
  const root = useWorkspaceStore((state) => state.root)
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId)
  return (
    <MemoryRouter>
      <ShellRail
        projects={projects}
        activeProjectId={activeProjectId}
        onSelectProject={() => {}}
        onNewProject={() => {}}
        onSSHConnect={() => {}}
        onSelectSSHProfile={() => {}}
        activeSSHProfileId={null}
        onOpenCommandPalette={() => {}}
        onOpenCanvas={() => {}}
        canOpenCanvas
        isShortcutsOpen={false}
        onShortcutsOpenChange={() => {}}
        isThemePickerOpen={false}
        onToggleThemePicker={() => {}}
      />
      {root.type === 'leaf' ? <PaneContent pane={root} /> : null}
    </MemoryRouter>
  )
}

/** Open the Rail's Automations tab, pick the waiting automation and click Review. */
async function openParkedApproval(): Promise<ReturnType<typeof within>> {
  render(<BotWorkspaceHarness />)
  fireEvent.click(screen.getByRole('button', { name: 'Open automations' }))
  expect(await screen.findByRole('heading', { name: 'Automations' })).toBeInTheDocument()
  fireEvent.click(await screen.findByRole('button', { name: /Waiting release/ }))
  expect(await screen.findByText('A run is waiting for your approval.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Review' }))
  const approval = within(await screen.findByRole('region', { name: 'Approve release?' }))
  await waitFor(() => expect(approval.getByText('Ship release?')).toBeInTheDocument())
  return approval
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(decideAutomationApproval).mockReset()
  vi.mocked(decideAutomationApproval).mockImplementation(() =>
    Promise.resolve({ success: true as const, data: true })
  )
  resetFramerMotionTestState()
  resetShellLayoutStoreForTests()
  useAutomationFocus.setState({ requests: {}, runRequests: {} })
  useShellLayoutStore.setState({ status: 'unavailable' })
  // Mirrors the Bot workspace state: the real project store still names the
  // last project while the on-screen workspace tree is `bot:arch`.
  useProjectStore.setState({ projects, activeProjectId: 'p1', groups: [] })
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: BOT_WORKSPACE,
    parkedTrees: {}
  })
  hosted.automations = [quietAutomation, waitingAutomation]
  hosted.runsByAutomation = {
    [QUIET_ID]: [],
    [WAITING_ID]: [parkedRun]
  }
  hosted.stepsByRun = {
    [RUN_ID]: [gateStep],
    [OTHER_RUN_ID]: [gateStepFor(OTHER_RUN_ID)]
  }
  hosted.listedProjects = []
  // Windows desktop is a Tauri webview: boot primes the real capability cache
  // through its desktop short-circuit (`admitted=true`, no `/health` fetch).
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  __resetServerCapabilityCache()
  primeServerCapability()
})

afterEach(() => {
  cleanup()
  useAutomationFocus.setState({ requests: {}, runRequests: {} })
  __resetServerCapabilityCache()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  vi.unstubAllGlobals()
})

describe('Bot workspace Automations approval recovery without a bot item', () => {
  it('opens from the Rail and selects the parked run through Review to enabled approval controls', async () => {
    render(<BotWorkspaceHarness />)

    const openAutomations = screen.getByRole('button', { name: 'Open automations' })
    expect(openAutomations).toBeEnabled()
    fireEvent.click(openAutomations)

    // Virtual project guard: the tab is inserted into the bot workspace's own
    // tree under the `bot:arch` id and becomes active.
    await waitFor(() => {
      const state = useWorkspaceStore.getState()
      expect(state.activeProjectId).toBe(BOT_WORKSPACE)
      expect(state.root.type).toBe('leaf')
      if (state.root.type === 'leaf') {
        expect(state.root.activeTabId).toBe(automationsTabId(BOT_WORKSPACE))
        expect(state.root.tabs).toContainEqual({
          type: 'automations',
          id: automationsTabId(BOT_WORKSPACE),
          projectId: BOT_WORKSPACE
        })
      }
    })

    // PaneContent lazy-loads AutomationsPanel, so the heading can commit to
    // the DOM before useAutomationList's passive effect invokes listAutomations.
    // Wait for the project-scoped API call (and confirm Bot Home is not used).
    expect(await screen.findByRole('heading', { name: 'Automations' })).toBeInTheDocument()
    await waitFor(() => expect(hosted.listedProjects).toEqual([BOT_WORKSPACE]))
    expect(listBotAutomations).not.toHaveBeenCalled()

    // The first automation has no parked run; select the bot automation that
    // owns the approval-parked run.
    fireEvent.click(await screen.findByRole('button', { name: /Waiting release/ }))
    expect(await screen.findByText('A run is waiting for your approval.')).toBeInTheDocument()
    expect(listAutomationRuns).toHaveBeenCalledWith(WAITING_ID, 25)

    fireEvent.click(screen.getByRole('button', { name: 'Review' }))

    const approval = within(await screen.findByRole('region', { name: 'Approve release?' }))
    await waitFor(() => expect(approval.getByText('Ship release?')).toBeInTheDocument())
    const approve = approval.getByRole('button', { name: 'Approve' })
    const reject = approval.getByRole('button', { name: 'Reject' })
    expect(approve).toBeEnabled()
    expect(reject).toBeEnabled()
    expectNotWriteGated(approve)
    expectNotWriteGated(reject)
    expect(getAutomationRunSteps).toHaveBeenCalledWith(RUN_ID)
  })

  it('uses the real desktop write guard default admitted without probing /health', async () => {
    expect(isTauriContext()).toBe(true)
    expect(serverAdmitsRemoteWrites()).toBe(true)
    expect(getServerCapabilitySnapshot()()).toMatchObject({
      admitted: true,
      resolved: true,
      remotePolicy: 'unrestricted',
      standaloneServer: false
    })
    expect(fetchMock).not.toHaveBeenCalled()

    const approval = await openParkedApproval()
    const approve = approval.getByRole('button', { name: 'Approve' })
    const reject = approval.getByRole('button', { name: 'Reject' })
    expect(approve).toBeEnabled()
    expect(reject).toBeEnabled()
    expectNotWriteGated(approve)
    expectNotWriteGated(reject)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('approves only the target run/node once, holds both controls, then refreshes the old card away', async () => {
    let replyDecision!: (result: Awaited<ReturnType<typeof decideAutomationApproval>>) => void
    vi.mocked(decideAutomationApproval).mockReturnValueOnce(
      new Promise((resolve) => {
        replyDecision = resolve
      })
    )
    const approval = await openParkedApproval()
    const approve = approval.getByRole('button', { name: 'Approve' })
    const reject = approval.getByRole('button', { name: 'Reject' })
    expect(approve).toBeEnabled()
    expect(reject).toBeEnabled()

    fireEvent.click(approve)

    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
    expect(decideAutomationApproval).toHaveBeenCalledWith(RUN_ID, GATE_ID, true)
    expect(approval.getByRole('button', { name: 'Approving…' })).toBeDisabled()
    expect(approval.getByRole('button', { name: 'Reject' })).toBeDisabled()
    // While pending, neither control can submit a duplicate decision.
    fireEvent.click(approval.getByRole('button', { name: 'Approving…' }))
    fireEvent.click(approval.getByRole('button', { name: 'Reject' }))
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)

    const runCallsBefore = vi.mocked(listAutomationRuns).mock.calls.length
    const stepCallsBefore = vi.mocked(getAutomationRunSteps).mock.calls.length
    hosted.runsByAutomation[WAITING_ID] = [settledRun(RUN_ID, 'succeeded')]
    hosted.stepsByRun[RUN_ID] = [settledGateStep(RUN_ID, 'approved')]

    await act(async () => replyDecision({ success: true, data: true }))

    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Approve release?' })).toBeNull()
    )
    await waitFor(() =>
      expect(vi.mocked(listAutomationRuns).mock.calls.length).toBeGreaterThan(runCallsBefore)
    )
    await waitFor(() =>
      expect(vi.mocked(getAutomationRunSteps).mock.calls.length).toBeGreaterThan(stepCallsBefore)
    )
    expect(
      within(screen.getByTestId('automation-run')).getByRole('heading', {
        level: 3,
        name: 'Succeeded'
      })
    ).toBeInTheDocument()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
  })

  it('rejects only the target run/node once with approved=false, then refreshes the old card away', async () => {
    let replyDecision!: (result: Awaited<ReturnType<typeof decideAutomationApproval>>) => void
    vi.mocked(decideAutomationApproval).mockReturnValueOnce(
      new Promise((resolve) => {
        replyDecision = resolve
      })
    )
    const approval = await openParkedApproval()
    const approve = approval.getByRole('button', { name: 'Approve' })
    const reject = approval.getByRole('button', { name: 'Reject' })
    expect(approve).toBeEnabled()
    expect(reject).toBeEnabled()

    fireEvent.click(reject)

    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
    expect(decideAutomationApproval).toHaveBeenCalledWith(RUN_ID, GATE_ID, false)
    expect(approval.getByRole('button', { name: 'Rejecting…' })).toBeDisabled()
    expect(approval.getByRole('button', { name: 'Approve' })).toBeDisabled()
    fireEvent.click(approval.getByRole('button', { name: 'Rejecting…' }))
    fireEvent.click(approval.getByRole('button', { name: 'Approve' }))
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)

    const runCallsBefore = vi.mocked(listAutomationRuns).mock.calls.length
    const stepCallsBefore = vi.mocked(getAutomationRunSteps).mock.calls.length
    hosted.runsByAutomation[WAITING_ID] = [settledRun(RUN_ID, 'failed', 'rejected')]
    hosted.stepsByRun[RUN_ID] = [settledGateStep(RUN_ID, 'rejected')]

    await act(async () => replyDecision({ success: true, data: true }))

    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Approve release?' })).toBeNull()
    )
    await waitFor(() =>
      expect(vi.mocked(listAutomationRuns).mock.calls.length).toBeGreaterThan(runCallsBefore)
    )
    await waitFor(() =>
      expect(vi.mocked(getAutomationRunSteps).mock.calls.length).toBeGreaterThan(stepCallsBefore)
    )
    expect(
      within(screen.getByTestId('automation-run')).getByRole('heading', {
        level: 3,
        name: 'Failed'
      })
    ).toBeInTheDocument()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
  })

  it('keeps the card after a failed decision and retries the same target', async () => {
    vi.mocked(decideAutomationApproval)
      .mockResolvedValueOnce({ success: false, error: 'host offline', code: 'NETWORK' })
      .mockImplementationOnce(async () => {
        hosted.runsByAutomation[WAITING_ID] = [settledRun(RUN_ID, 'succeeded')]
        hosted.stepsByRun[RUN_ID] = [settledGateStep(RUN_ID, 'approved')]
        return { success: true as const, data: true }
      })
    const approval = await openParkedApproval()

    fireEvent.click(approval.getByRole('button', { name: 'Approve' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not record the decision: host offline')
    )
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
    expect(decideAutomationApproval).toHaveBeenCalledWith(RUN_ID, GATE_ID, true)
    expect(toast.info).not.toHaveBeenCalled()
    expect(screen.getByRole('region', { name: 'Approve release?' })).toBeInTheDocument()
    expect(approval.getByRole('button', { name: 'Approve' })).toBeEnabled()
    expect(approval.getByRole('button', { name: 'Reject' })).toBeEnabled()

    fireEvent.click(approval.getByRole('button', { name: 'Approve' }))

    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Approve release?' })).toBeNull()
    )
    expect(decideAutomationApproval).toHaveBeenCalledTimes(2)
    expect(vi.mocked(decideAutomationApproval).mock.calls).toEqual([
      [RUN_ID, GATE_ID, true],
      [RUN_ID, GATE_ID, true]
    ])
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(
      within(screen.getByTestId('automation-run')).getByRole('heading', {
        level: 3,
        name: 'Succeeded'
      })
    ).toBeInTheDocument()
  })

  it('does not approve another parked run when the target run is already stale', async () => {
    const otherRun = parkedRunFor(OTHER_RUN_ID)
    hosted.runsByAutomation[WAITING_ID] = [parkedRun, otherRun]
    hosted.stepsByRun[OTHER_RUN_ID] = [gateStepFor(OTHER_RUN_ID)]
    vi.mocked(decideAutomationApproval).mockImplementationOnce(async () => {
      hosted.runsByAutomation[WAITING_ID] = [
        settledRun(RUN_ID, 'failed', 'approval timed out'),
        otherRun
      ]
      hosted.stepsByRun[RUN_ID] = [settledGateStep(RUN_ID, 'timed_out')]
      return { success: true as const, data: false }
    })
    const approval = await openParkedApproval()

    fireEvent.click(approval.getByRole('button', { name: 'Approve' }))

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith('This run is no longer waiting for approval.')
    )
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Approve release?' })).toBeNull()
    )
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
    expect(decideAutomationApproval).toHaveBeenCalledWith(RUN_ID, GATE_ID, true)
    expect(decideAutomationApproval).not.toHaveBeenCalledWith(OTHER_RUN_ID, GATE_ID, true)
    expect(toast.error).not.toHaveBeenCalled()
    expect(
      within(screen.getByTestId('automation-run')).getByRole('heading', {
        level: 3,
        name: 'Failed'
      })
    ).toBeInTheDocument()

    // The other parked run is still waiting; only the stale card disappeared.
    fireEvent.click(screen.getByRole('button', { name: 'Back to the automation' }))
    expect(await screen.findByText('A run is waiting for your approval.')).toBeInTheDocument()
    expect(decideAutomationApproval).toHaveBeenCalledTimes(1)
  })
})
