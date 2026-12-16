import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { itemApi, automationApi, mailApi } = vi.hoisted(() => ({
  itemApi: {
    answerBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    cancelBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    commentBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    doneBotItem: vi.fn(async () => ({ ok: true, data: {} })),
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
    listBotMail: vi.fn(async () => ({ ok: true, data: [] })),
    getBotMailThread: vi.fn(async () => ({
      ok: true,
      data: { threadId: 'thread-1', messages: [] }
    }))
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
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { BotHomePanel, type BotHomePanelData, BotHomePanelView } from './BotHomePanel'

beforeEach(() => {
  itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  automationApi.listBotAutomations.mockResolvedValue({ success: true, data: [] })
  automationApi.listAutomationRuns.mockResolvedValue({ success: true, data: [] })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] })
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 'thread-1', messages: [] }
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('BotHomePanel', () => {
  it('renders the four Home sections with clear empty states', async () => {
    render(<BotHomePanel botSlug="arch" />)
    expect(screen.getByTestId('bot-home-panel')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument()
    expect(await screen.findByText('Nothing needs you right now.')).toBeInTheDocument()
    expect(screen.getByText('Nothing in progress.')).toBeInTheDocument()
    expect(screen.getByText('Nothing closed yet.')).toBeInTheDocument()
    expect(screen.getByText('No automations yet.')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-needs-you')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-active')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-closed')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-automations')).toBeInTheDocument()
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
    fireEvent.change(screen.getByLabelText('Reply to Approve release'), {
      target: { value: 'Do it' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
    expect(onAnswer).toHaveBeenCalledWith(data.needsYou[0], { answer: 'Do it' })

    expect(screen.getByText('Nightly triage')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pause Nightly triage' }))
    expect(onToggleAutomation).toHaveBeenCalledWith(data.automations[0])
    fireEvent.click(screen.getByRole('button', { name: 'Run Nightly triage' }))
    expect(onRunAutomation).toHaveBeenCalledWith(data.automations[0])
    fireEvent.change(screen.getByLabelText('New automation name'), {
      target: { value: 'Morning triage' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'New automation' }))
    expect(onCreateAutomation).toHaveBeenCalledWith('Morning triage')

    // The active item expands to its comment trail and close controls.
    const active = screen.getByTestId('bot-home-item-active-1')
    active.querySelector('summary')?.dispatchEvent(new Event('toggle'))
    expect(active.querySelector('summary')?.textContent).toContain('Review build')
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
    expect(failed.className).toContain('border-destructive')
    const needsYou = screen.getByTestId('bot-home-run-run-needs-you')
    expect(needsYou).toHaveAttribute('data-attention', 'true')
    expect(needsYou).toHaveAttribute('data-status', 'needs_you')

    const routine = screen.getByTestId('bot-home-run-routine')
    expect(routine.tagName).toBe('DETAILS')
    expect(routine).not.toHaveAttribute('open')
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

  it('renders peer mail capsules and opens read-only replay', () => {
    const data: BotHomePanelData = {
      needsYou: [],
      active: [
        {
          id: 'active-1',
          title: 'Review build',
          status: 'in_progress',
          mails: [
            {
              id: 'mail-1',
              threadId: 'thread-1',
              itemId: 'active-1',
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
    expect(capsule).toHaveTextContent('arch → writer: Review build')
    fireEvent.click(capsule)
    expect(onOpenMailThread).toHaveBeenCalledWith(data.active[0].mails?.[0])
    fireEvent.click(screen.getByTestId('bot-home-task-session-active-1'))
    expect(onOpenTaskSession).toHaveBeenCalledWith('task-session-1')
  })

  it('shows a read-only replay drawer for a peer mail capsule', () => {
    const data: BotHomePanelData = {
      needsYou: [],
      active: [
        {
          id: 'active-1',
          title: 'Review build',
          status: 'in_progress',
          mails: [
            {
              id: 'mail-1',
              threadId: 'thread-1',
              itemId: 'active-1',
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
      closed: [],
      automations: []
    }
    render(<BotHomePanelView data={data} />)
    fireEvent.click(screen.getByTestId('bot-home-mail-capsule-mail-1'))
    expect(screen.getByTestId('bot-home-replay')).toBeInTheDocument()
    expect(screen.getByText(/Please review the diff\./)).toBeInTheDocument()
  })
})
