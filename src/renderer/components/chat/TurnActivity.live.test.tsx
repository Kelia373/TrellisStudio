import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ToolCall } from '@/lib/acp-api'
import type { TimelineItem } from './chat-timeline'
import { TurnActivity } from './TurnActivity'
import { describeActiveTurn, earliestTurnTimestamp } from './turn-activity-live'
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
  timestamp = 1000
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
      timestamp
    }
  }
}

function thought(id: string, text: string, streaming: boolean, timestamp = 1000): TimelineItem {
  return {
    kind: 'thought-group',
    key: id,
    messages: [
      {
        id,
        role: 'thought',
        blocks: [{ type: 'text', text }],
        streaming,
        timestamp
      }
    ]
  }
}

function renderActive(
  items: TimelineItem[],
  props: { startedAt?: number | null; durationMs?: number | null } = {}
): ReturnType<typeof render> {
  return render(
    <TooltipProvider>
      <TurnActivity
        items={items}
        active
        parentTurn="active"
        durationMs={props.durationMs ?? null}
        startedAt={props.startedAt ?? 1000}
        attentionRequired={false}
        hasFinalResponse={false}
        enter={enter}
      />
    </TooltipProvider>
  )
}

describe('turn activity live status helpers', () => {
  it('describes thinking, a running tool, streaming text and compaction', () => {
    expect(describeActiveTurn([thought('t1', 'hmm', true)])).toBe('Thinking…')
    expect(describeActiveTurn([tool('tool-1', 'Reading files', 'in_progress')])).toBe(
      'Calling Reading files…'
    )
    expect(
      describeActiveTurn([
        tool('tool-1', 'Reading files', 'in_progress'),
        thought('t2', 'done thought', false)
      ])
    ).toBe('Calling Reading files…')
    expect(describeActiveTurn([], 'Compacting context…')).toBe('Compacting context…')
    expect(describeActiveTurn([])).toBe('Working…')
  })

  it('finds the earliest positive timestamp without being fooled by zero', () => {
    const items = [
      thought('t', 'thinking', true, 1500),
      tool('tool', 'run', 'in_progress', 0),
      tool('tool-2', 'run', 'done', 1200)
    ]
    expect(earliestTurnTimestamp(items)).toBe(1200)
  })
})

describe('TurnActivity live clock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(5000)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders the running command inline on the fixed-height summary row instead of inserting a new row below the steps', () => {
    const longCmd =
      'gh issue list --repo org/repo --state all --limit 100 --json number,title,state,author,createdAt,updatedAt,labels,comments --jq ".[]"'
    const items = [tool('tool-1', longCmd, 'in_progress', 1000)]
    const { rerender } = renderActive(items, { startedAt: 0 })

    const trigger = screen.getByRole('button', { name: /^Working…/ })
    expect(trigger).toHaveTextContent('Working…')
    expect(trigger).toHaveTextContent('gh issue list')
    expect(trigger).toHaveClass('min-w-0', 'max-w-full', 'overflow-hidden')
    const duration = screen.getByTestId('turn-live-duration')
    expect(duration).toHaveTextContent('5s')
    expect(duration).toHaveClass('tabular-nums')

    // The live detail is inline in the summary row, never a separate row inside the steps body.
    const stepsBody = screen.getByTestId('turn-steps-body')
    expect(stepsBody).toHaveClass('min-w-0', 'max-w-full', 'overflow-hidden')
    const detailRow = screen.getByTestId('turn-active-detail')
    expect(trigger).toContainElement(detailRow)
    expect(stepsBody).not.toContainElement(detailRow)
    expect(detailRow).toHaveClass('min-w-0', 'max-w-full', 'flex-1', 'overflow-hidden')
    const detailText = screen.getByTestId('turn-active-detail-text')
    expect(detailText).toHaveTextContent(`Calling ${longCmd}…`)
    expect(detailText).toHaveClass('min-w-0', 'max-w-full', 'flex-1', 'fade-end')
    expect(detailText).toHaveAttribute('title', `Calling ${longCmd}…`)

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(trigger).toHaveTextContent('7s')
    expect(screen.getByTestId('turn-live-duration')).toHaveTextContent('7s')

    rerender(
      <TooltipProvider>
        <TurnActivity
          items={[tool('tool-1', longCmd, 'completed', 1000)]}
          active={false}
          parentTurn="ended"
          durationMs={7000}
          startedAt={0}
          attentionRequired={false}
          hasFinalResponse={false}
          enter={enter}
        />
      </TooltipProvider>
    )
    expect(screen.queryByTestId('turn-live-duration')).not.toBeInTheDocument()
    expect(screen.queryByTestId('turn-active-detail')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Worked for 7s' })).toBeInTheDocument()
  })

  it('keeps an active empty-step turn to one fixed-height row with statusLine inline and fade-end', () => {
    render(
      <TooltipProvider>
        <TurnActivity
          items={[]}
          active
          parentTurn="active"
          durationMs={null}
          startedAt={0}
          statusLine="Compacting context with a very long status line that should fade cleanly…"
          attentionRequired={false}
          hasFinalResponse={false}
          enter={enter}
        />
      </TooltipProvider>
    )

    const header = screen.getByTestId('turn-activity-empty')
    expect(header).toHaveTextContent('Working…')
    expect(header).toHaveTextContent('5s')
    expect(header).toHaveTextContent('Compacting context')
    const detailText = screen.getByTestId('turn-active-detail-text')
    expect(header).toContainElement(detailText)
    expect(detailText).toHaveTextContent('Compacting context')
    expect(detailText).toHaveClass('fade-end')
  })

  it('does not tick or look active on a settled turn with residual streaming flags', () => {
    const items = [thought('think-1', 'still flagged streaming', true, 1000)]
    render(
      <TooltipProvider>
        <TurnActivity
          items={items}
          active={false}
          parentTurn="ended"
          durationMs={7000}
          startedAt={0}
          attentionRequired={false}
          hasFinalResponse={false}
          enter={enter}
        />
      </TooltipProvider>
    )
    expect(screen.queryByTestId('turn-live-duration')).not.toBeInTheDocument()
    const trigger = screen.getByRole('button', { name: 'Worked for 7s' })
    expect(trigger).toHaveTextContent('Worked for 7s')
    expect(trigger).not.toHaveTextContent('Thinking')
  })
})
