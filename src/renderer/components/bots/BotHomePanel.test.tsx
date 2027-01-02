import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import type { BotMail } from '@/lib/bot-mail-api'
import { resetItemActionLocks } from '@/lib/item-action-locks'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'

const { itemApi, automationApi, mailApi, sessionApi } = vi.hoisted(() => ({
  itemApi: {
    answerBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    cancelBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    commentBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    doneBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    setBotItemStatus: vi.fn(async () => ({ ok: true, data: {} })),
    getBotItem: vi.fn(async () => ({
      ok: true,
      data: {
        item: {
          id: 'active-1',
          botSlug: 'arch',
          title: 'Review build',
          doneMeans: '',
          description: 'Review build',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 1
        },
        events: [
          {
            id: 'e1',
            itemId: 'active-1',
            authorKind: 'owner',
            kind: 'comment',
            body: 'Waiting on QA',
            createdAt: 2
          }
        ]
      }
    })),
    listBotItems: vi.fn(async () => ({ ok: true, data: [] }))
  },
  automationApi: {
    createBotAutomation: vi.fn(async () => ({ success: true, data: {} })),
    listBotAutomations: vi.fn(async () => ({ success: true, data: [] })),
    listAutomationRuns: vi.fn(async () => ({ success: true, data: [] })),
    onAutomationChanged: vi.fn(() => () => {}),
    runAutomationNow: vi.fn(async () => ({ success: true, data: { id: 'run-1' } })),
    setAutomationEnabled: vi.fn(async () => ({ success: true, data: undefined }))
  },
  mailApi: {
    listBotMail: vi.fn(
      async (_slug: string, _options?: unknown): Promise<{ ok: boolean; data: BotMail[] }> => ({
        ok: true,
        data: []
      })
    ),
    getBotMailThread: vi.fn(async () => ({
      ok: true,
      data: { threadId: 'thread-1', messages: [] }
    }))
  },
  sessionApi: {
    loadSessionPayload: vi.fn(async () => ({ messages: [] }))
  }
}))

vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...itemApi }
})
vi.mock('@/lib/automation-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/automation-api')>('@/lib/automation-api')
  return { ...actual, ...automationApi }
})
vi.mock('@/lib/bot-mail-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-mail-api')>('@/lib/bot-mail-api')
  return { ...actual, ...mailApi }
})
vi.mock('@/lib/acp-history-persistence', async () => {
  const actual = await vi.importActual<typeof import('@/lib/acp-history-persistence')>(
    '@/lib/acp-history-persistence'
  )
  return { ...actual, loadSessionPayload: sessionApi.loadSessionPayload }
})
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { BotHomePanel, type BotHomePanelData, BotHomePanelView } from './BotHomePanel'

function peerMail(overrides: Partial<BotMail> & Pick<BotMail, 'id' | 'threadId'>): BotMail {
  return {
    fromBotSlug: 'arch',
    toBotSlug: 'writer',
    msgType: 'handoff',
    subject: 'Peer mail',
    body: 'Peer mail body',
    hopCount: 1,
    status: 'delivered',
    createdAt: 1,
    updatedAt: 1,
    diffOnly: false,
    ...overrides
  }
}

function sessionEntry(
  overrides: Partial<SessionIndexEntry> & Pick<SessionIndexEntry, 'id'>
): SessionIndexEntry {
  return {
    agentId: 'agent-1',
    title: 'Task session',
    cwd: '/tmp/work',
    projectId: 'project-1',
    createdAt: 1,
    lastActivityAt: 1,
    messageCount: 1,
    status: 'closed',
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
  resetItemActionLocks()
  itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  automationApi.listBotAutomations.mockResolvedValue({ success: true, data: [] })
  automationApi.listAutomationRuns.mockResolvedValue({ success: true, data: [] })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] })
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 'thread-1', messages: [] }
  })
  sessionApi.loadSessionPayload.mockResolvedValue({ messages: [] })
  useBotItemsStore.setState({ itemsBySlug: {}, loaded: {}, refreshing: {} })
  useBotWorkspaceStore.setState({ bots: [], loaded: false })
  useAcpStore.setState({ sessionIndex: [], sessions: {} })
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  __resetServerCapabilityCache()
  vi.clearAllMocks()
})

describe('BotHomePanel', () => {
  it('shows one restrained empty state, hides empty item groups, and omits manual item creation and duplicate tabs', async () => {
    render(<BotHomePanel botSlug="arch" />)
    expect(screen.getByTestId('bot-home-panel')).toBeInTheDocument()
    expect(screen.getByTestId('bot-side-panel-view-label')).toHaveTextContent('事项')
    expect(screen.queryByTestId('bot-side-panel-tabs')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-create-item-trigger')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-create-item-form')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /新建事项/ })).not.toBeInTheDocument()
    const empty = await screen.findByTestId('bot-home-items-empty')
    expect(empty).toHaveTextContent('没有需要你处理的事项，也没有正在运行的工作')
    expect(screen.queryByTestId('bot-home-needs-you')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-active')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-waiting')).not.toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-closed')).not.toBeInTheDocument()
    expect(screen.getByText('暂无定时或事件自动化')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-automations')).toBeInTheDocument()
  })

  it('renders six ordered item groups (needs you, in progress, planned, waiting, snoozed, closed) and shows a theme-independent yellow spinning mark on in-progress items', () => {
    const now = Date.now()
    const data: BotHomePanelData = {
      needsYou: [
        {
          id: 'gate',
          title: 'Approve release',
          pendingAsk: { question: 'Ship now?', options: ['Allow', 'Deny'], recommended: 0 }
        }
      ],
      active: [
        {
          id: 'active-idle',
          title: 'Review build',
          status: 'in_progress',
          isLiveBusy: false,
          updatedAt: now - 60_000
        },
        {
          id: 'active-live',
          title: 'Running migration',
          status: 'in_progress',
          isLiveBusy: true,
          updatedAt: now - 30_000
        },
        {
          id: 'planned-1',
          title: 'Draft roadmap',
          status: 'planned',
          updatedAt: now - 120_000
        },
        {
          id: 'waiting-1',
          title: 'Await CI',
          status: 'waiting',
          waitingNote: 'Waiting for build #42',
          updatedAt: now - 21 * 60 * 60 * 1000
        },
        {
          id: 'snoozed-1',
          title: 'Follow up next week',
          status: 'snoozed',
          snoozedUntil: now + 2 * 60 * 60 * 1000,
          updatedAt: now - 10_000
        }
      ],
      closed: Array.from({ length: 7 }, (_, index) => ({
        id: `closed-${index}`,
        title: `Closed task ${index}`,
        status: index % 2 === 0 ? 'done' : 'cancelled',
        closedAt: now - index * 60_000
      })),
      automations: []
    }
    render(<BotHomePanelView data={data} />)

    expect(screen.getByTestId('bot-home-needs-you')).toHaveAttribute('data-group', 'needs-you')
    expect(screen.getByRole('heading', { name: '需要你处理' })).toBeInTheDocument()
    const needsYouCard = screen.getByTestId('bot-home-item-gate')
    expect(needsYouCard).toHaveAttribute('data-group', 'needs-you')
    expect(needsYouCard.className).toContain('before:bg-warning')
    expect(screen.getByText('Ship now?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument()

    const activeSection = screen.getByTestId('bot-home-active')
    expect(activeSection).toHaveAttribute('data-group', 'active')
    expect(screen.getByRole('heading', { name: '进行中' })).toBeInTheDocument()
    // Group header uses a static theme-independent yellow icon, never a spinner.
    const activeHeading = within(activeSection).getByRole('heading', { name: '进行中' })
    expect(activeHeading.querySelector('[data-status-mark="running"]')).toBeNull()
    expect(activeHeading.querySelector('.text-yellow-600.dark\\:text-yellow-400')).toBeTruthy()
    // Every in_progress item uses the shared theme-independent yellow spinning mark.
    const idleRow = screen.getByTestId('bot-home-item-active-idle')
    expect(idleRow).toHaveAttribute('data-group', 'active')
    const idleMark = idleRow.querySelector('[data-status-mark="running"]')
    expect(idleMark).toBeInTheDocument()
    expect(idleMark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(idleMark?.querySelector('svg[data-running-spinner]')).toHaveClass(
      'animate-spin',
      'motion-reduce:animate-none'
    )
    const liveRow = screen.getByTestId('bot-home-item-active-live')
    const liveMark = liveRow.querySelector('[data-status-mark="running"]')
    expect(liveMark).toBeInTheDocument()
    expect(liveMark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(liveMark?.querySelector('svg[data-running-spinner]')).toBeTruthy()
    expect(activeSection).not.toContainElement(screen.getByTestId('bot-home-item-planned-1'))
    expect(activeSection).not.toContainElement(screen.getByTestId('bot-home-item-waiting-1'))
    expect(activeSection).not.toContainElement(screen.getByTestId('bot-home-item-snoozed-1'))

    const plannedSection = screen.getByTestId('bot-home-planned')
    expect(plannedSection).toHaveAttribute('data-group', 'planned')
    expect(screen.getByTestId('bot-home-item-planned-1')).toHaveAttribute('data-group', 'planned')

    const waitingSection = screen.getByTestId('bot-home-waiting')
    expect(waitingSection).toHaveAttribute('data-group', 'waiting')
    expect(within(waitingSection).getByRole('button', { name: /等待中/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByTestId('bot-home-waiting-reason-waiting-1')).toHaveTextContent(
      'Waiting for build #42'
    )
    expect(screen.getByTestId('bot-home-waiting-elapsed-waiting-1')).toHaveTextContent('21h')

    const snoozedSection = screen.getByTestId('bot-home-snoozed')
    expect(snoozedSection).toHaveAttribute('data-group', 'snoozed')
    expect(screen.getByTestId('bot-home-item-snoozed-1')).toHaveAttribute('data-group', 'snoozed')
    expect(screen.getByTestId('bot-home-snoozed-until-snoozed-1')).toBeInTheDocument()

    const closedSection = screen.getByTestId('bot-home-closed')
    const closedToggle = within(closedSection).getByRole('button', { name: /已关闭/ })
    expect(closedToggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('bot-home-item-closed-0')).not.toBeInTheDocument()
    fireEvent.click(closedToggle)
    expect(screen.getByTestId('bot-home-item-closed-0')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-item-closed-5')).not.toBeInTheDocument()
    const showMore = screen.getByTestId('bot-home-closed-show-more')
    expect(showMore).toHaveTextContent('显示更多 2 项')
    fireEvent.click(showMore)
    expect(screen.getByTestId('bot-home-item-closed-5')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-closed-6')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-closed-show-more')).not.toBeInTheDocument()
    expect(screen.getByText('Closed task 0')).toBeInTheDocument()
  })

  it('shows 3-item context menu (done, snooze, cancel) on open items and no context menu on closed items', async () => {
    const onDone = vi.fn()
    const onSnooze = vi.fn()
    const onCancel = vi.fn()
    const data: BotHomePanelData = {
      needsYou: [],
      active: [{ id: 'open-1', title: 'Active task', status: 'in_progress' }],
      planned: [{ id: 'plan-1', title: 'Planned task', status: 'planned' }],
      closed: [{ id: 'done-1', title: 'Finished task', status: 'done' }],
      automations: []
    }
    render(<BotHomePanelView data={data} onDone={onDone} onSnooze={onSnooze} onCancel={onCancel} />)

    // Open item -> right-click opens 3-item context menu.
    fireEvent.contextMenu(screen.getByTestId('bot-home-item-open-1'))
    const menu = await screen.findByTestId('bot-home-item-context-menu-open-1')
    expect(within(menu).getByTestId('bot-home-item-ctx-done-open-1')).toHaveTextContent('完成')
    expect(within(menu).getByTestId('bot-home-item-ctx-snooze-open-1')).toHaveTextContent('暂缓')
    expect(within(menu).getByTestId('bot-home-item-ctx-cancel-open-1')).toHaveTextContent('取消')
    fireEvent.click(within(menu).getByTestId('bot-home-item-ctx-done-open-1'))
    expect(onDone).toHaveBeenCalledWith(data.active[0])

    // Planned open item -> cancel via context menu.
    fireEvent.contextMenu(screen.getByTestId('bot-home-item-plan-1'))
    const planMenu = await screen.findByTestId('bot-home-item-context-menu-plan-1')
    fireEvent.click(within(planMenu).getByTestId('bot-home-item-ctx-cancel-plan-1'))
    expect(onCancel).toHaveBeenCalledWith(data.planned?.[0])

    // Closed item -> expand closed group, right-click shows NO context menu.
    fireEvent.click(
      within(screen.getByTestId('bot-home-closed')).getByRole('button', { name: /已关闭/ })
    )
    fireEvent.contextMenu(screen.getByTestId('bot-home-item-done-1'))
    expect(screen.queryByTestId('bot-home-item-context-menu-done-1')).toBeNull()
  })

  it('answers asks, comments, closes items and operates bot automations', () => {
    const data: BotHomePanelData = {
      needsYou: [
        {
          id: 'gate',
          title: 'Approve release',
          pendingAsk: {
            question: 'Ship now?',
            options: ['Allow', 'Deny'],
            recommended: 0
          }
        }
      ],
      active: [
        {
          id: 'active-1',
          title: 'Review build',
          status: 'in_progress',
          description: 'Review build',
          events: [
            { id: 'e1', authorKind: 'owner', kind: 'comment', body: 'Waiting on QA', createdAt: 2 }
          ]
        }
      ],
      closed: [
        {
          id: 'done-1',
          title: 'Ship notes',
          status: 'done',
          events: []
        }
      ],
      automations: [{ id: 'auto-1', name: 'Nightly triage', schedule: '0 2 * * *', enabled: true }]
    }
    const onAnswer = vi.fn()
    const onComment = vi.fn()
    const onDone = vi.fn()
    const onCancel = vi.fn()
    const onToggleAutomation = vi.fn()
    const onRunAutomation = vi.fn()
    const onCreateAutomation = vi.fn()
    render(
      <BotHomePanelView
        data={data}
        onAnswer={onAnswer}
        onComment={onComment}
        onDone={onDone}
        onCancel={onCancel}
        onExpand={vi.fn()}
        onToggleAutomation={onToggleAutomation}
        onRunAutomation={onRunAutomation}
        onCreateAutomation={onCreateAutomation}
      />
    )

    expect(screen.getByText('Approve release')).toBeInTheDocument()
    expect(screen.getByText('Ship now?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(onAnswer).toHaveBeenCalledWith(data.needsYou[0], { optionIndex: 0 })
    fireEvent.change(screen.getByLabelText('回复 Approve release'), {
      target: { value: 'Do it' }
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    expect(onAnswer).toHaveBeenCalledWith(data.needsYou[0], { answer: 'Do it' })

    expect(screen.getByText('Nightly triage')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: '暂停 Nightly triage' }))
    expect(onToggleAutomation).toHaveBeenCalledWith(data.automations[0])
    fireEvent.click(screen.getByRole('button', { name: '运行 Nightly triage' }))
    expect(onRunAutomation).toHaveBeenCalledWith(data.automations[0])
    fireEvent.click(screen.getByTestId('bot-home-new-automation-trigger'))
    fireEvent.change(screen.getByLabelText('新建自动化名称'), {
      target: { value: 'Morning triage' }
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    expect(onCreateAutomation).toHaveBeenCalledWith('Morning triage')

    // The active item expands to its comment trail and close controls.
    const active = screen.getByTestId('bot-home-item-active-1')
    fireEvent.click(within(active).getByRole('button', { name: /Review build/ }))
    expect(screen.getByText('Waiting on QA')).toBeInTheDocument()
  })

  it('wires the live panel to the item and automation stores', async () => {
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'gate',
          botSlug: 'arch',
          title: 'Approve release',
          doneMeans: '',
          description: '',
          status: 'needs_you',
          pendingAsk: { question: 'Ship now?', options: ['Allow', 'Deny'] },
          links: [],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    } as never)
    automationApi.listBotAutomations.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'auto-1',
          project_id: 'bot:arch',
          bot_slug: 'arch',
          name: 'Triage',
          revision: 1,
          approved_revision: 1,
          enabled: true,
          trigger: { kind: 'manual' },
          graph: { nodes: [], edges: [] },
          layout: {},
          isolation: 'shared_in_root',
          next_run_at: null,
          consecutive_errors: 0,
          schedule_error_count: 0,
          unseen_failures: 0,
          last_run: null,
          created_at: 1,
          updated_at: 1,
          deleted_at: null
        }
      ]
    } as never)
    render(<BotHomePanel botSlug="arch" />)
    expect(await screen.findByText('Ship now?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('arch', 'gate', { optionIndex: 0 })
    )
    expect(await screen.findByText('Triage')).toBeInTheDocument()
  })

  it('surfaces failed and needs-you automation runs while collapsing routine successes', () => {
    const data: BotHomePanelData = {
      needsYou: [],
      active: [],
      closed: [],
      automations: [],
      automationRuns: [
        {
          id: 'run-failed',
          automationName: 'Nightly triage',
          status: 'failed',
          detail: 'timeout_exceeded'
        },
        {
          id: 'run-needs-you',
          automationName: 'Release review',
          status: 'needs_you',
          detail: 'Waiting for your approval'
        },
        {
          id: 'run-succeeded',
          automationName: 'Morning digest',
          status: 'succeeded'
        }
      ]
    }
    render(<BotHomePanelView data={data} />)

    expect(screen.getByTestId('bot-home-automation-runs')).toBeInTheDocument()
    const failed = screen.getByTestId('bot-home-run-run-failed')
    expect(failed).toHaveAttribute('data-attention', 'true')
    expect(failed.className).toContain('border-l-destructive')
    const needsYou = screen.getByTestId('bot-home-run-run-needs-you')
    expect(needsYou).toHaveAttribute('data-attention', 'true')
    expect(needsYou).toHaveAttribute('data-status', 'needs_you')

    const routine = screen.getByTestId('bot-home-run-routine')
    const routineToggle = within(routine).getByRole('button')
    expect(routineToggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('bot-home-run-run-succeeded')).not.toBeInTheDocument()
    fireEvent.click(routineToggle)
    expect(routine).toContainElement(screen.getByTestId('bot-home-run-run-succeeded'))
  })

  it('maps a needs-you item link to that run in the health section', async () => {
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'gate',
          botSlug: 'arch',
          title: 'Approve release',
          doneMeans: '',
          description: '',
          status: 'needs_you',
          pendingAsk: { question: 'Ship now?', options: ['Allow', 'Deny'] },
          links: [{ kind: 'automation_approval', run_id: 'run-1' }],
          createdAt: 1,
          updatedAt: 1
        }
      ]
    } as never)
    automationApi.listBotAutomations.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'auto-1',
          project_id: 'bot:arch',
          bot_slug: 'arch',
          name: 'Triage',
          revision: 1,
          approved_revision: 1,
          enabled: true,
          trigger: { kind: 'manual' },
          graph: { nodes: [], edges: [] },
          layout: {},
          isolation: 'shared_in_root',
          next_run_at: null,
          consecutive_errors: 0,
          schedule_error_count: 0,
          unseen_failures: 0,
          last_run: { run_id: 'run-1', status: 'running', finished_at: 5 },
          created_at: 1,
          updated_at: 1,
          deleted_at: null
        }
      ]
    } as never)
    automationApi.listAutomationRuns.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'run-1',
          automation_id: 'auto-1',
          revision: 1,
          graph: { nodes: [], edges: [] },
          trigger: 'manual',
          scheduled_for: 0,
          status: 'running',
          started_at: 1,
          finished_at: null,
          stop_reason: null,
          summary: null,
          conversation_id: null,
          worktree_id: null,
          parked: null
        }
      ]
    } as never)

    render(<BotHomePanel botSlug="arch" />)
    const run = await screen.findByTestId('bot-home-run-run-1')
    expect(run).toHaveAttribute('data-status', 'needs_you')
    expect(run).toHaveAttribute('data-attention', 'true')
  })

  it('renders peer mail capsules on needs-you cards and omits redundant header link capsules inside item detail', () => {
    const data: BotHomePanelData = {
      needsYou: [
        {
          id: 'gate-1',
          title: 'Approve build',
          status: 'needs_you',
          mails: [
            {
              id: 'mail-1',
              threadId: 'thread-1',
              itemId: 'gate-1',
              fromBotSlug: 'arch',
              toBotSlug: 'writer',
              msgType: 'handoff',
              subject: 'Review build',
              body: 'Please review the diff.',
              hopCount: 1,
              status: 'delivered',
              createdAt: 1,
              updatedAt: 1,
              diffOnly: false
            }
          ],
          taskSessionId: 'task-session-1'
        }
      ],
      active: [
        {
          id: 'active-1',
          title: 'Review build',
          status: 'in_progress',
          mails: [
            peerMail({
              id: 'mail-header-hidden',
              threadId: 'thread-2',
              itemId: 'active-1',
              subject: 'Self sync'
            })
          ],
          taskSessionId: 'task-session-1'
        }
      ],
      closed: [],
      automations: []
    }
    const onOpenMailThread = vi.fn()
    const onOpenTaskSession = vi.fn()
    render(
      <BotHomePanelView
        data={data}
        onOpenMailThread={onOpenMailThread}
        onOpenTaskSession={onOpenTaskSession}
      />
    )
    const capsule = screen.getByTestId('bot-home-mail-capsule-mail-1')
    expect(capsule).toHaveTextContent('arch → writer：Review build')
    fireEvent.click(capsule)
    expect(onOpenMailThread).toHaveBeenCalledWith(data.needsYou[0].mails?.[0])

    // Detail view keeps a clean header without redundant mail/external link capsules, while keeping the direct chat jump.
    fireEvent.click(within(screen.getByTestId('bot-home-item-active-1')).getByRole('button'))
    expect(screen.queryByTestId('bot-home-mail-capsule-mail-header-hidden')).toBeNull()
    fireEvent.click(screen.getByTestId('bot-home-task-session-active-1'))
    expect(onOpenTaskSession).toHaveBeenCalledWith('task-session-1')
  })

  it('shows a read-only replay drawer for a peer mail capsule on a needs-you card', () => {
    const data: BotHomePanelData = {
      needsYou: [
        {
          id: 'gate-1',
          title: 'Review build',
          status: 'needs_you',
          mails: [
            {
              id: 'mail-1',
              threadId: 'thread-1',
              itemId: 'gate-1',
              fromBotSlug: 'arch',
              toBotSlug: 'writer',
              msgType: 'handoff',
              subject: 'Review build',
              body: 'Please review the diff.',
              hopCount: 1,
              status: 'delivered',
              createdAt: 1,
              updatedAt: 1,
              diffOnly: false
            }
          ]
        }
      ],
      active: [],
      closed: [],
      automations: []
    }
    render(<BotHomePanelView data={data} />)
    fireEvent.click(screen.getByTestId('bot-home-mail-capsule-mail-1'))
    expect(screen.getByTestId('bot-home-replay')).toBeInTheDocument()
    expect(screen.getByText(/Please review the diff\./)).toBeInTheDocument()
  })

  it('renders clean two-section layout (Items + Automations) with no filter bar or standalone mail-threads section', async () => {
    const itemMail = peerMail({
      id: 'mail-item',
      threadId: 'thread-item',
      itemId: 'item-1',
      subject: 'Item-bound thread',
      body: 'item-bound body',
      createdAt: 80
    })
    const itemlessMail = peerMail({
      id: 'mail-standalone',
      threadId: 'thread-standalone',
      fromBotSlug: 'arch',
      toBotSlug: 'writer',
      subject: 'Standalone thread',
      body: 'standalone body',
      createdAt: 100
    })
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'item-1',
          botSlug: 'arch',
          title: 'Existing task',
          doneMeans: '',
          description: '',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 2
        }
      ]
    } as never)
    mailApi.listBotMail.mockResolvedValue({
      ok: true,
      data: [itemMail, itemlessMail]
    })
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'session-item',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:item-1',
          title: 'Real task chat',
          lastActivityAt: 100
        })
      ]
    })

    render(<BotHomePanel botSlug="arch" />)

    // Clean two-section layout: top Items + bottom Automations, no filter bar or 协作线程 section.
    expect(await screen.findByTestId('bot-home-items-section')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-automations')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-filter-bar')).toBeNull()
    expect(screen.queryByRole('heading', { name: '协作线程' })).toBeNull()
    expect(screen.queryByTestId('bot-home-mail-thread-thread-standalone')).toBeNull()

    // Item Detail keeps clean header (no redundant mail capsule) and exposes direct chat switch.
    const existingItem = await screen.findByTestId('bot-home-item-item-1')
    fireEvent.click(within(existingItem).getByRole('button'))
    expect(screen.getByTestId('bot-home-item-detail')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-mail-capsule-mail-item')).toBeNull()
    expect(screen.getByTestId('bot-home-task-session-item-1')).toHaveTextContent('Real task chat')
  })

  it('renders item mail capsules with real bot names instead of raw slugs', () => {
    useBotWorkspaceStore.setState({
      bots: [
        { slug: 'arch', name: '架构Bot' },
        { slug: 'writer', name: '开发Bot' }
      ] as never,
      loaded: true
    })
    const data: BotHomePanelData = {
      needsYou: [
        {
          id: 'gate-1',
          title: 'Review build',
          status: 'needs_you',
          mails: [peerMail({ id: 'mail-named', threadId: 'thread-named' })]
        }
      ],
      active: [],
      closed: [],
      automations: []
    }
    render(<BotHomePanelView data={data} />)
    const capsule = screen.getByTestId('bot-home-mail-capsule-mail-named')
    expect(capsule).toHaveTextContent('架构Bot → 开发Bot：Peer mail')
    expect(capsule).toHaveTextContent('派发任务')
    expect(capsule).not.toHaveTextContent('arch')
    expect(capsule).not.toHaveTextContent('writer')
    expect(capsule).not.toHaveTextContent('handoff')
  })

  it('invalidates pending mail replay callbacks after switching bots or closing replay', async () => {
    const archItemMail = peerMail({
      id: 'mail-arch-item',
      threadId: 'thread-arch-item',
      itemId: 'arch-item',
      fromBotSlug: 'arch',
      toBotSlug: 'writer',
      subject: 'Arch item mail',
      body: 'stale arch mail body',
      createdAt: 10
    })
    itemApi.listBotItems.mockImplementation(async (slug: string) => ({
      ok: true,
      data:
        slug === 'arch'
          ? [
              {
                id: 'arch-item',
                botSlug: 'arch',
                title: 'Arch task',
                doneMeans: '',
                description: '',
                status: 'needs_you',
                pendingAsk: { question: 'Proceed?' },
                links: [],
                createdAt: 1,
                updatedAt: 2
              }
            ]
          : []
    }))
    mailApi.listBotMail.mockImplementation(async (slug) => ({
      ok: true,
      data: slug === 'arch' ? [archItemMail] : []
    }))
    const pendingMail = deferred<{ ok: boolean; data: { threadId: string; messages: BotMail[] } }>()
    mailApi.getBotMailThread.mockReturnValueOnce(pendingMail.promise as never)

    const view = render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(await screen.findByTestId('bot-home-mail-capsule-mail-arch-item'))

    view.rerender(<BotHomePanel botSlug="writer" />)
    await act(async () => {
      pendingMail.resolve({
        ok: true,
        data: { threadId: 'thread-arch-item', messages: [archItemMail] }
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByTestId('bot-home-replay')).not.toBeInTheDocument()
  })

  it('switches the main canvas directly to the owning bot newest active item task session (not another bot or archived attempt)', async () => {
    const openBotChat = vi.fn()
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'arch', name: '架构Bot' }] as never,
      openBotChat,
      loaded: true
    })
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'task-item',
          botSlug: 'arch',
          title: 'Owned task',
          doneMeans: '',
          description: '',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 2
        }
      ]
    } as never)
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'task-other-bot',
          botSlug: 'writer',
          botSessionKind: 'task',
          refId: 'item:task-item',
          lastActivityAt: 999
        }),
        sessionEntry({
          id: 'task-new',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:task-item',
          title: 'Newest task session',
          lastActivityAt: 300
        }),
        sessionEntry({
          id: 'task-old-archived',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:task-item',
          lastActivityAt: 500,
          archivedAt: 900
        }),
        sessionEntry({
          id: 'task-other-item',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:other-item',
          lastActivityAt: 700
        })
      ]
    })

    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(
      within(await screen.findByTestId('bot-home-item-task-item')).getByRole('button')
    )
    fireEvent.click(await screen.findByTestId('bot-home-task-session-task-item'))
    expect(openBotChat).toHaveBeenCalledWith(expect.objectContaining({ slug: 'arch' }), 'task-new')
    expect(openBotChat).not.toHaveBeenCalledWith(expect.anything(), 'task-other-bot')
    expect(openBotChat).not.toHaveBeenCalledWith(expect.anything(), 'task-old-archived')
    expect(screen.queryByTestId('bot-home-replay')).toBeNull()
  })

  it('does not guess an item task session when item bot ownership is missing', async () => {
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'unowned-item',
          title: 'Unowned task',
          doneMeans: '',
          description: '',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 2
        }
      ]
    } as never)
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'task-arch',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:unowned-item',
          lastActivityAt: 300
        })
      ]
    })

    render(<BotHomePanel botSlug="arch" />)
    expect(await screen.findByTestId('bot-home-item-unowned-item')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-task-session-unowned-item')).toBeNull()
  })

  it('isolates pending answers per bot across switches and retries accurately after failure', async () => {
    const archItem = {
      id: 'arch-item',
      botSlug: 'arch',
      title: 'Arch gate',
      doneMeans: '',
      description: '',
      status: 'needs_you',
      pendingAsk: { question: 'Approve arch?', options: ['Allow', 'Deny'] },
      links: [],
      createdAt: 1,
      updatedAt: 2
    }
    const writerItem = {
      id: 'writer-item',
      botSlug: 'writer',
      title: 'Writer gate',
      doneMeans: '',
      description: '',
      status: 'needs_you',
      pendingAsk: { question: 'Approve writer?', options: ['Allow', 'Deny'] },
      links: [],
      createdAt: 1,
      updatedAt: 2
    }
    itemApi.listBotItems.mockImplementation(async (slug: string) => ({
      ok: true,
      data: slug === 'arch' ? [archItem] : [writerItem]
    }))
    const archAnswer = deferred<{ ok: boolean; message?: string }>()
    const writerAnswer = deferred<{ ok: boolean; message?: string }>()
    itemApi.answerBotItem
      .mockReturnValueOnce(archAnswer.promise as never)
      .mockReturnValueOnce(writerAnswer.promise as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    const view = render(<BotHomePanel botSlug="arch" />)
    const archCard = await screen.findByTestId('bot-home-item-arch-item')
    const archAllow = within(archCard).getByRole('button', { name: 'Allow' })
    fireEvent.click(archAllow)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('arch', 'arch-item', { optionIndex: 0 })
    )
    expect(archAllow).toBeDisabled()

    view.rerender(<BotHomePanel botSlug="writer" />)
    const writerCard = await screen.findByTestId('bot-home-item-writer-item')
    const writerAllow = within(writerCard).getByRole('button', { name: 'Allow' })
    expect(writerAllow).toBeEnabled()
    fireEvent.click(writerAllow)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'writer-item', {
        optionIndex: 0
      })
    )
    expect(writerAllow).toBeDisabled()

    // Going back to the first bot while its answer is still pending must not
    // allow a duplicate submit.
    view.rerender(<BotHomePanel botSlug="arch" />)
    const archCardAgain = await screen.findByTestId('bot-home-item-arch-item')
    const archAllowAgain = within(archCardAgain).getByRole('button', { name: 'Allow' })
    expect(archAllowAgain).toBeDisabled()
    fireEvent.click(archAllowAgain)
    expect(itemApi.answerBotItem).toHaveBeenCalledTimes(2)

    view.rerender(<BotHomePanel botSlug="writer" />)
    const writerCardAgain = await screen.findByTestId('bot-home-item-writer-item')
    const writerAllowAgain = within(writerCardAgain).getByRole('button', { name: 'Allow' })

    // The first bot's late failure must not toast in the second bot and must
    // not unlock the second bot's own pending answer.
    await act(async () => {
      archAnswer.resolve({ ok: false, message: 'Arch failed' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(toast.error).not.toHaveBeenCalled()
    expect(writerAllowAgain).toBeDisabled()

    await act(async () => {
      writerAnswer.resolve({ ok: true, data: {} })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(writerAllowAgain).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()

    // The failed first-bot answer cleared only its own busy state, so a retry
    // is enabled and targets the original bot/item again.
    view.rerender(<BotHomePanel botSlug="arch" />)
    const archAfterFailure = await screen.findByTestId('bot-home-item-arch-item')
    const archRetry = within(archAfterFailure).getByRole('button', { name: 'Allow' })
    expect(archRetry).toBeEnabled()
    fireEvent.click(archRetry)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(3))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(3, 'arch', 'arch-item', {
      optionIndex: 0
    })
  })

  it('reports a failed answer in the active Bot and allows a clean retry', async () => {
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'retry-item',
          botSlug: 'arch',
          title: 'Retry gate',
          doneMeans: '',
          description: '',
          status: 'needs_you',
          pendingAsk: { question: 'Retry?', options: ['Allow'] },
          links: [],
          createdAt: 1,
          updatedAt: 2
        }
      ]
    } as never)
    itemApi.answerBotItem
      .mockResolvedValueOnce({ ok: false, message: 'Denied by server' } as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    render(<BotHomePanel botSlug="arch" />)
    const card = await screen.findByTestId('bot-home-item-retry-item')
    const allow = within(card).getByRole('button', { name: 'Allow' })
    fireEvent.click(allow)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by server'))
    await waitFor(() => expect(allow).toBeEnabled())
    fireEvent.click(allow)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(2))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(1, 'arch', 'retry-item', {
      optionIndex: 0
    })
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(2, 'arch', 'retry-item', {
      optionIndex: 0
    })
  })

  it('manually switches item status from the detail status pill dropdown via set_status, done and cancel with optional reasons', async () => {
    const item = {
      id: 'switch-item',
      botSlug: 'arch',
      title: 'Manual switch',
      doneMeans: '',
      description: '',
      status: 'in_progress',
      links: [],
      createdAt: 1,
      updatedAt: 2
    }
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    render(<BotHomePanel botSlug="arch" />)
    const card = await screen.findByTestId('bot-home-item-switch-item')
    fireEvent.click(within(card).getByRole('button', { name: /Manual switch/ }))
    expect(screen.getByTestId('bot-home-item-detail')).toBeInTheDocument()

    // Switch to waiting with an inline reason.
    fireEvent.pointerDown(screen.getByTestId('bot-home-detail-status-trigger'), {
      button: 0,
      ctrlKey: false
    })
    fireEvent.click(await screen.findByTestId('bot-home-item-status-switch-item-waiting'))
    const reasonForm = await screen.findByTestId('bot-home-status-reason-form')
    fireEvent.change(within(reasonForm).getByRole('textbox'), {
      target: { value: 'Waiting for CI' }
    })
    fireEvent.click(within(reasonForm).getByRole('button', { name: '设为等待中' }))
    await waitFor(() =>
      expect(itemApi.setBotItemStatus).toHaveBeenCalledWith('arch', 'switch-item', {
        status: 'waiting',
        waitingNote: 'Waiting for CI'
      })
    )
    await waitFor(() => expect(itemApi.listBotItems).toHaveBeenCalledTimes(2))

    // Switch to done directly.
    fireEvent.pointerDown(screen.getByTestId('bot-home-detail-status-trigger'), {
      button: 0,
      ctrlKey: false
    })
    fireEvent.click(await screen.findByTestId('bot-home-item-status-switch-item-done'))
    await waitFor(() => expect(itemApi.doneBotItem).toHaveBeenCalledWith('arch', 'switch-item'))

    // Switch to cancelled with a reason.
    fireEvent.pointerDown(screen.getByTestId('bot-home-detail-status-trigger'), {
      button: 0,
      ctrlKey: false
    })
    fireEvent.click(await screen.findByTestId('bot-home-item-status-switch-item-cancelled'))
    const cancelForm = await screen.findByTestId('bot-home-status-reason-form')
    fireEvent.change(within(cancelForm).getByRole('textbox'), {
      target: { value: 'No longer needed' }
    })
    fireEvent.click(within(cancelForm).getByRole('button', { name: '确认取消' }))
    await waitFor(() =>
      expect(itemApi.cancelBotItem).toHaveBeenCalledWith('arch', 'switch-item', 'No longer needed')
    )
  })

  it('renders clean item detail subview with #number, direct main-canvas chat switch, planned/snooze status choices, normalized timeline author/created text, markdown fold toggle, and pinned composer', async () => {
    const openBotChat = vi.fn()
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'arch', name: '架构Bot', avatar: 'thumbs:orca:d8e6f8' }] as never,
      openBotChat,
      loaded: true
    })
    const longMarkdown = [
      '**PR #35 独立审查结论**',
      '',
      '- 检查项 1：接口契约完整且类型收窄',
      '- 检查项 2：暗色与浅色模式对比度均满足 WCAG AA',
      '- 检查项 3：并行工作区边界零越界修改',
      '- 检查项 4：无假按钮无空壳控件',
      '- 检查项 5：所有单测与门禁全绿通过',
      '- 检查项 6：补充说明文字以确保超过长评论折叠阈值并触发渐变折叠与展开收起按钮交互验证。'
    ].join('\n')
    const item = {
      id: 'orca-item',
      number: 70,
      botSlug: 'arch',
      title: 'PR A: 设置页 Orca 化',
      doneMeans: '本地全门禁与独立审查通过',
      description: '完整承载 Orca 事项详情核心要素',
      status: 'in_progress',
      sessionId: 'sess-orca-1',
      sessionTitle: 'orca 设置页讨论',
      links: [
        { label: 'PR link', url: 'https://github.com/Kelia373/PointStudio/pull/35' },
        { label: 'Spec', url: 'https://example.com/spec' }
      ],
      createdAt: Date.UTC(2026, 11, 4, 11, 23),
      updatedAt: Date.UTC(2026, 11, 4, 12, 14)
    }
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    itemApi.getBotItem.mockResolvedValue({
      ok: true,
      data: {
        item,
        events: [
          {
            id: 'ev-created',
            itemId: 'orca-item',
            authorKind: 'owner',
            authorName: 'Owner',
            kind: 'created',
            body: 'created',
            createdAt: Date.UTC(2026, 11, 4, 11, 23)
          },
          {
            id: 'ev-linked',
            itemId: 'orca-item',
            authorKind: 'bot',
            authorName: '架构Bot',
            kind: 'linked',
            body: 'pr:Kelia373/PointStudio#35',
            createdAt: Date.UTC(2026, 11, 4, 12, 14)
          },
          {
            id: 'ev-comment',
            itemId: 'orca-item',
            authorKind: 'bot',
            authorName: '架构Bot',
            kind: 'comment',
            body: longMarkdown,
            createdAt: Date.UTC(2026, 11, 4, 12, 15)
          }
        ]
      }
    } as never)
    itemApi.commentBotItem.mockResolvedValue({
      ok: true,
      data: {
        item,
        events: [
          {
            id: 'ev-created',
            itemId: 'orca-item',
            authorKind: 'owner',
            authorName: 'Owner',
            kind: 'created',
            body: 'created',
            createdAt: Date.UTC(2026, 11, 4, 11, 23)
          },
          {
            id: 'ev-comment',
            itemId: 'orca-item',
            authorKind: 'bot',
            authorName: '架构Bot',
            kind: 'comment',
            body: longMarkdown,
            createdAt: Date.UTC(2026, 11, 4, 12, 15)
          },
          {
            id: 'ev-owner-comment',
            itemId: 'orca-item',
            authorKind: 'owner',
            authorName: 'Owner',
            kind: 'comment',
            body: '收到，准备合入',
            createdAt: Date.UTC(2026, 11, 4, 12, 20)
          }
        ]
      }
    } as never)

    render(<BotHomePanel botSlug="arch" />)
    fireEvent.click(
      within(await screen.findByTestId('bot-home-item-orca-item')).getByRole('button')
    )

    const detail = await screen.findByTestId('bot-home-item-detail')
    expect(within(detail).getByTestId('bot-home-detail-number')).toHaveTextContent('#70')
    // Redundant header link capsules are removed.
    expect(within(detail).queryByTestId('bot-home-item-attachments-orca-item')).toBeNull()
    expect(detail).toHaveTextContent('本地全门禁与独立审查通过')
    expect(detail).toHaveTextContent('orca 设置页讨论')

    // Click linked chat session switches main canvas directly (no narrow replay drawer).
    fireEvent.click(screen.getByTestId('bot-home-task-session-orca-item'))
    expect(openBotChat).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'arch' }),
      'sess-orca-1'
    )
    expect(screen.queryByTestId('bot-home-replay')).toBeNull()

    // Status dropdown includes planned + snoozed choices.
    fireEvent.pointerDown(screen.getByTestId('bot-home-detail-status-trigger'), {
      button: 0,
      ctrlKey: false
    })
    expect(await screen.findByTestId('bot-home-item-status-orca-item-planned')).toHaveTextContent(
      '已计划'
    )
    expect(screen.getByTestId('bot-home-item-status-orca-item-snoozed')).toHaveTextContent('暂缓')
    fireEvent.keyDown(document, { key: 'Escape' })

    // System events normalize Owner -> 你 and strip trailing `: created`.
    const createdRow = await screen.findByTestId('bot-home-item-event-orca-item-ev-created')
    expect(createdRow).toHaveTextContent('你 添加了此事项')
    expect(createdRow).not.toHaveTextContent('Owner')
    expect(createdRow).not.toHaveTextContent('created')
    expect(screen.getByTestId('bot-home-item-event-orca-item-ev-linked')).toHaveTextContent(
      '架构Bot 关联了 pr:Kelia373/PointStudio#35'
    )
    const commentBody = screen.getByTestId('bot-home-item-event-body-orca-item-ev-comment')
    expect(commentBody).toHaveAttribute('data-collapsed', 'true')
    expect(commentBody.querySelector('strong')?.textContent).toBe('PR #35 独立审查结论')

    const toggle = screen.getByTestId('bot-home-comment-toggle-ev-comment')
    expect(toggle).toHaveTextContent('展开')
    fireEvent.click(toggle)
    expect(commentBody).not.toHaveAttribute('data-collapsed')
    expect(toggle).toHaveTextContent('收起')

    // Submit comment with Enter in pinned composer
    const composer = screen.getByLabelText('添加评论')
    fireEvent.change(composer, { target: { value: '收到，准备合入' } })
    fireEvent.keyDown(composer, { key: 'Enter' })
    await waitFor(() =>
      expect(itemApi.commentBotItem).toHaveBeenCalledWith('arch', 'orca-item', '收到，准备合入')
    )
    const ownerComment = await screen.findByTestId('bot-home-item-event-orca-item-ev-owner-comment')
    expect(ownerComment).toHaveTextContent('收到，准备合入')
    expect(ownerComment).toHaveTextContent('你')
    expect(ownerComment).not.toHaveTextContent('Owner')

    // Breadcrumb back returns to list
    fireEvent.click(screen.getByTestId('bot-home-detail-back'))
    expect(screen.queryByTestId('bot-home-item-detail')).not.toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-orca-item')).toBeInTheDocument()
  })

  it('lists every linked item session (jumping directly to main canvas) and chronological timeline events', async () => {
    const openBotChat = vi.fn()
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'arch', name: '架构Bot' }] as never,
      openBotChat,
      loaded: true
    })
    itemApi.listBotItems.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'rich-item',
          botSlug: 'arch',
          title: 'Rich detail',
          doneMeans: '',
          description: 'Detail body',
          status: 'in_progress',
          links: [
            {
              kind: 'image',
              url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
              label: 'Screenshot'
            },
            { label: 'Design doc', url: 'https://example.com/spec' }
          ],
          createdAt: 1,
          updatedAt: 2
        }
      ]
    } as never)
    itemApi.getBotItem.mockResolvedValue({
      ok: true,
      data: {
        item: {
          id: 'rich-item',
          botSlug: 'arch',
          title: 'Rich detail',
          doneMeans: '',
          description: 'Detail body',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 2
        },
        events: [
          {
            id: 'e2',
            itemId: 'rich-item',
            authorKind: 'bot',
            kind: 'ask',
            body: JSON.stringify({ question: 'Ship it?', options: ['Yes', 'No'] }),
            createdAt: 30
          },
          {
            id: 'e1',
            itemId: 'rich-item',
            authorKind: 'owner',
            kind: 'status',
            body: 'planned -> in_progress',
            createdAt: 20
          },
          {
            id: 'e3',
            itemId: 'rich-item',
            authorKind: 'owner',
            kind: 'answer',
            body: 'Yes',
            createdAt: 40
          },
          {
            id: 'e4',
            itemId: 'rich-item',
            authorKind: 'bot',
            kind: 'comment',
            body: 'Deploying now',
            createdAt: 50
          }
        ]
      }
    } as never)
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'session-old',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:rich-item',
          title: 'First try',
          lastActivityAt: 100
        }),
        sessionEntry({
          id: 'session-new',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:rich-item',
          title: 'Latest try',
          lastActivityAt: 300
        })
      ]
    })

    render(<BotHomePanel botSlug="arch" />)
    const card = await screen.findByTestId('bot-home-item-rich-item')
    fireEvent.click(within(card).getByRole('button', { name: /Rich detail/ }))
    await waitFor(() => expect(itemApi.getBotItem).toHaveBeenCalledWith('arch', 'rich-item'))
    expect(
      await screen.findByTestId('bot-home-task-session-rich-item-session-old')
    ).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-task-session-rich-item')).toHaveAttribute(
      'data-session-id',
      'session-new'
    )
    fireEvent.click(screen.getByTestId('bot-home-task-session-rich-item-session-old'))
    expect(openBotChat).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'arch' }),
      'session-old'
    )
    expect(await screen.findByTestId('bot-home-item-timeline-rich-item')).toBeInTheDocument()
    const timeline = screen.getByTestId('bot-home-item-timeline-rich-item')
    expect(
      Array.from(timeline.querySelectorAll('[data-testid^="bot-home-item-event-rich-item-"]')).map(
        (node) => node.getAttribute('data-testid')
      )
    ).toEqual([
      'bot-home-item-event-rich-item-e1',
      'bot-home-item-event-rich-item-e2',
      'bot-home-item-event-rich-item-e3',
      'bot-home-item-event-rich-item-e4'
    ])
    expect(screen.getByTestId('bot-home-item-event-rich-item-e2')).toHaveTextContent(
      'Ship it?（Yes / No）'
    )
    expect(screen.getByTestId('bot-home-item-event-rich-item-e3')).toHaveTextContent('拍板')
    expect(screen.getByTestId('bot-home-item-event-rich-item-e4')).toHaveTextContent(
      'Deploying now'
    )
    // Header link/attachment pills are intentionally removed from Item Detail.
    expect(screen.queryByTestId('bot-home-item-attachments-rich-item')).toBeNull()
    // Detail status pill shows the theme-independent yellow spinning mark, while
    // historical `planned -> in_progress` timeline logs stay static yellow.
    const statusTrigger = screen.getByTestId('bot-home-detail-status-trigger')
    expect(statusTrigger).toHaveClass('text-yellow-700', 'dark:text-yellow-400')
    expect(statusTrigger).not.toHaveClass('text-primary')
    const detailMark = statusTrigger.querySelector('[data-status-mark="running"]')
    expect(detailMark).toBeTruthy()
    expect(detailMark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(detailMark?.querySelector('svg[data-running-spinner]')).toHaveClass(
      'animate-spin',
      'motion-reduce:animate-none'
    )
    const statusHistoryEvent = screen.getByTestId('bot-home-item-event-rich-item-e1')
    expect(statusHistoryEvent.querySelector('[data-status-mark="running"]')).toBeNull()
    expect(statusHistoryEvent.querySelector('.text-yellow-600.dark\\:text-yellow-400')).toBeTruthy()
  })
})
