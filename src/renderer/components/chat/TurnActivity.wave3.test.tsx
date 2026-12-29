import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ToolCall } from '@/lib/acp-api'
import type { ChatMessage } from '@/stores/acp-store'
import {
  buildTimeline,
  groupTurnActivity,
  type TimelineItem,
  type TurnActivityItem
} from './chat-timeline'
import { ThoughtGroup } from './ThoughtGroup'
import { TurnActivity } from './TurnActivity'
import type { EnterTracker } from './use-enter-tracker'

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return { ...actual, useReducedMotion: () => true }
})

const enter: EnterTracker = { animate: () => false, staggerIndex: () => 0 }

function tool(
  id: string,
  title: string,
  status: ToolCall['status'],
  overrides: Partial<ToolCall> = {}
): TimelineItem {
  return {
    kind: 'tool',
    key: id,
    tool: {
      toolCallId: id,
      title,
      kind: 'execute',
      status,
      rawInput: { command: title },
      timestamp: 1000,
      ...overrides
    }
  }
}

function thought(id: string, text: string, streaming: boolean): TimelineItem {
  return {
    kind: 'thought-group',
    key: id,
    messages: [
      {
        id,
        role: 'thought',
        blocks: [{ type: 'text', text }],
        streaming,
        timestamp: 1000
      }
    ]
  }
}

function narration(id: string, text: string): TimelineItem {
  const message: ChatMessage = {
    id,
    role: 'agent',
    blocks: [{ type: 'text', text }],
    streaming: false,
    timestamp: 1000
  }
  return { kind: 'message', key: id, message }
}

function turnUi(
  items: TimelineItem[],
  props: {
    active?: boolean
    attentionRequired?: boolean
    hasFinalResponse?: boolean
    durationMs?: number | null
    startedAt?: number | null
  } = {}
): React.JSX.Element {
  const active = props.active ?? true
  return (
    <TooltipProvider>
      <TurnActivity
        items={items}
        active={active}
        parentTurn={active ? 'active' : 'ended'}
        durationMs={props.durationMs ?? null}
        startedAt={props.startedAt ?? 1000}
        attentionRequired={props.attentionRequired ?? false}
        hasFinalResponse={props.hasFinalResponse ?? false}
        enter={enter}
      />
    </TooltipProvider>
  )
}

describe('TurnActivity manual collapse lock', () => {
  it('stays collapsed for the rest of the live turn even as new output and flags arrive', () => {
    const initial = [thought('t1', 'Look first', true), tool('c1', 'rg', 'completed')]
    const { rerender } = render(turnUi(initial))

    const trigger = screen.getByRole('button', { name: /^Working/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    rerender(
      turnUi(
        [...initial, tool('c2', 'Read', 'in_progress'), thought('t2', 'Another thought', true)],
        { attentionRequired: true, hasFinalResponse: true }
      )
    )
    expect(screen.getByRole('button', { name: /^Working/ })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    // Opening it again is an explicit choice and is remembered too.
    fireEvent.click(screen.getByRole('button', { name: /^Working/ }))
    expect(screen.getByRole('button', { name: /^Working/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    rerender(
      turnUi([...initial, tool('c3', 'Grep', 'in_progress')], {
        attentionRequired: true,
        hasFinalResponse: true
      })
    )
    expect(screen.getByRole('button', { name: /^Working/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })
})

describe('TurnActivity live detail hold', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps the Calling row mounted across tool switches instead of flashing off and on', () => {
    vi.useFakeTimers()
    vi.setSystemTime(5000)
    const { rerender } = render(turnUi([tool('c1', 'rg', 'in_progress')], { startedAt: 0 }))
    const detail = screen.getByTestId('turn-active-detail')
    expect(detail).toHaveTextContent('Calling rg…')

    // The previous call settles before the next one starts: the gap holds the row.
    rerender(turnUi([tool('c1', 'rg', 'completed')], { startedAt: 0 }))
    expect(screen.getByTestId('turn-active-detail')).toBe(detail)
    expect(detail).toHaveTextContent('Calling rg…')

    act(() => {
      vi.advanceTimersByTime(200)
    })
    rerender(
      turnUi([tool('c1', 'rg', 'completed'), tool('c2', 'Read', 'in_progress')], {
        startedAt: 0
      })
    )
    expect(screen.getByTestId('turn-active-detail')).toBe(detail)
    expect(detail).toHaveTextContent('Calling Read…')

    // Once the turn truly stops calling tools, the hold expires and the row goes away.
    rerender(
      turnUi([tool('c1', 'rg', 'completed'), tool('c2', 'Read', 'completed')], {
        startedAt: 0
      })
    )
    expect(screen.getByTestId('turn-active-detail')).toBe(detail)
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(screen.getByTestId('turn-active-detail')).toBe(detail)
    act(() => {
      vi.advanceTimersByTime(2)
    })
    expect(screen.queryByTestId('turn-active-detail')).toBeNull()
  })
})

describe('TurnActivity live rows stay stable across tool start and finish', () => {
  it('never adds or removes a separate spinner row under the steps body', () => {
    const running = [
      thought('stable-t', 'Plan', false),
      tool('stable-c', 'npm test', 'in_progress')
    ]
    const { rerender } = render(turnUi(running))
    const stepsBody = screen.getByTestId('turn-steps-body')
    const summaryRow = screen.getByRole('button', { name: /^Working/ })
    const detail = screen.getByTestId('turn-active-detail')
    expect(detail.parentElement).toBe(summaryRow)
    expect(stepsBody.contains(detail)).toBe(false)
    const rowsBefore = stepsBody.children.length

    rerender(turnUi([running[0]!, tool('stable-c', 'npm test', 'completed')]))
    expect(screen.getByTestId('turn-active-detail')).toBe(detail)
    expect(screen.getByRole('button', { name: /^Working/ })).toBe(summaryRow)
    expect(stepsBody.children.length).toBe(rowsBefore)
    expect(stepsBody.contains(detail)).toBe(false)
  })
})

describe('TurnActivity expanded steps stability', () => {
  it('keeps the top visible step and its DOM node when live steps append', () => {
    const steps = Array.from({ length: 45 }, (_, i) => narration(`wave3-step-${i}`, `Step ${i}`))
    const { rerender } = render(turnUi(steps))
    expect(screen.getByRole('button', { name: 'Show 5 earlier steps' })).toBeInTheDocument()
    const firstVisible = screen.getByText('Step 5')
    expect(screen.queryByText('Step 4')).toBeNull()

    rerender(turnUi([...steps, narration('wave3-step-45', 'Step 45')]))
    expect(screen.getByRole('button', { name: 'Show 5 earlier steps' })).toBeInTheDocument()
    expect(screen.getByText('Step 5')).toBe(firstVisible)
    expect(screen.getByText('Step 45')).toBeInTheDocument()
    expect(screen.queryByText('Step 4')).toBeNull()
  })

  it('keeps an opened work run open and its rows mounted as more calls join it', () => {
    const first = tool('run-a', 'npm test', 'completed')
    const { rerender } = render(turnUi([thought('run-t', 'Check', false), first]))
    const run = screen.getByRole('button', { name: 'Thought, ran 1 command' })
    fireEvent.click(run)
    expect(run).toHaveAttribute('aria-expanded', 'true')
    const firstRow = screen.getByText('npm test')

    rerender(
      turnUi([
        thought('run-t', 'Check', false),
        first,
        tool('run-b', 'npm run lint', 'completed'),
        tool('run-c', 'npm run build', 'in_progress')
      ])
    )
    const grown = screen.getByRole('button', { name: 'Thought, ran 3 commands' })
    expect(grown).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('npm test')).toBe(firstRow)
    expect(screen.getByText('npm run lint')).toBeInTheDocument()
    expect(screen.getAllByText(/npm run build/).length).toBeGreaterThan(0)
  })

  it('does not auto-collapse a streaming thought when the stream settles', () => {
    const message = (streaming: boolean): ChatMessage => ({
      id: 'tg-1',
      role: 'thought',
      blocks: [{ type: 'text', text: 'Checking the code' }],
      streaming,
      timestamp: 0
    })
    const { rerender } = render(<ThoughtGroup messages={[message(true)]} isLiveTail />)
    expect(screen.getByRole('button', { name: /Thinking/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    rerender(<ThoughtGroup messages={[message(false)]} isLiveTail={false} />)
    const settled = screen.getByRole('button', { name: /Thought/ })
    expect(settled).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('TurnActivity failure and diffstat semantics', () => {
  const failedFetch = tool('fetch-404', 'Fetch docs', 'failed', {
    kind: 'fetch',
    rawInput: { url: 'https://example.test/missing' },
    content: [
      {
        type: 'content',
        content: { type: 'text', text: 'HTTP 404 Not Found' }
      }
    ]
  })
  const edited = tool('edit-13', 'Edit a.ts', 'completed', {
    kind: 'edit',
    locations: [{ path: 'src/a.ts' }],
    diffStat: { added: 13, removed: 5 }
  })

  function input(role: ChatMessage['role'], id: string, text: string, seq: number): ChatMessage {
    return {
      id,
      role,
      blocks: [{ type: 'text', text }],
      streaming: false,
      timestamp: 1000 + seq,
      seq
    }
  }

  function activityFor(items: ReturnType<typeof buildTimeline>, active = false): TurnActivityItem {
    const grouped = groupTurnActivity(items, active)
    const activity = grouped.find((item): item is TurnActivityItem => item.kind === 'activity')
    expect(activity).toBeDefined()
    return activity!
  }

  it('drops the attention flag when an intermediate tool failed but the turn settled with a reply', () => {
    const items = buildTimeline(
      [input('user', 'u1', 'check docs', 1), input('agent', 'a1', 'Done via another route.', 3)],
      [
        { ...(failedFetch as { tool: ToolCall }).tool, seq: 2 },
        { ...(edited as { tool: ToolCall }).tool, seq: 2.5 }
      ]
    )
    const activity = activityFor(items)
    expect(activity.attentionRequired).toBe(false)
    expect(activity.hasFinalResponse).toBe(true)

    render(
      turnUi(activity.items, {
        active: false,
        attentionRequired: activity.attentionRequired,
        hasFinalResponse: activity.hasFinalResponse,
        durationMs: 429_000
      })
    )

    const trigger = screen.getByRole('button', { name: /^Worked for 7m 9s/ })
    expect(trigger).not.toHaveClass('text-destructive')
    expect(trigger).not.toHaveTextContent('needs attention')
    // The code-change stat belongs to the secondary summary, never the top title.
    expect(trigger).not.toHaveTextContent('+13')
    expect(trigger).not.toHaveTextContent('−5')

    fireEvent.click(trigger)
    const run = screen.getByRole('button', { name: /^Fetched 1 page, edited 1 file/ })
    expect(run).not.toHaveClass('text-destructive')
    const stat = within(run).getByTestId('turn-diff-stat')
    expect(stat).toHaveTextContent('+13')
    expect(stat).toHaveTextContent('−5')
    expect(stat).toHaveClass('tabular-nums')

    // The failed call stays legible inside its own row with a quiet hint.
    const failedRow = document.querySelector('[data-failure-tone="subtle"]') as HTMLElement
    expect(failedRow).not.toBeNull()
    expect(failedRow).toHaveAttribute('data-status', 'failed')
    expect(failedRow.querySelector('.text-destructive')).toBeNull()
    expect(failedRow).toHaveTextContent('failed')
  })

  it('keeps the top-level alert for a turn that genuinely failed', () => {
    const items = buildTimeline(
      [input('user', 'u1', 'check docs', 1)],
      [{ ...(failedFetch as { tool: ToolCall }).tool, seq: 2 }]
    )
    const activity = activityFor(items)
    expect(activity.attentionRequired).toBe(true)
    expect(activity.hasFinalResponse).toBe(false)

    render(
      turnUi(activity.items, {
        active: false,
        attentionRequired: activity.attentionRequired,
        hasFinalResponse: activity.hasFinalResponse,
        durationMs: 7000
      })
    )
    const trigger = screen.getByRole('button', { name: /^Worked for 7s/ })
    expect(trigger).toHaveClass('text-destructive')
    expect(trigger).toHaveTextContent('needs attention')
  })

  it('still flags a denied tool failure even when the turn produced a final reply', () => {
    const denied = tool('deny-1', 'Run command', 'failed', {
      content: [{ type: 'content', content: { type: 'text', text: 'Permission denied by user' } }]
    })
    const items = buildTimeline(
      [input('user', 'u1', 'do it', 1), input('agent', 'a1', 'I could not run it.', 3)],
      [{ ...(denied as { tool: ToolCall }).tool, seq: 2 }]
    )
    expect(activityFor(items).attentionRequired).toBe(true)
  })
})
