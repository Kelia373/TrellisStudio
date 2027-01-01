import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useHomeNavigation } from '@/components/bots/home-navigation'
import type { ToolCall } from '@/lib/acp-api'
import { restoredToolCalls } from '@/lib/acp-history-persistence'
import { useAcpStore } from '@/stores/acp-store'
import { seedSession } from '@/stores/acp-store/testkit'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorktreeProgressStore } from '@/stores/worktree-progress-store'
import { ChatMessageList, FIRST_PAINT_TAIL_ROWS } from './ChatMessageList'
import { buildTimeline, type TimelineItem } from './chat-timeline'

const { mobileShellRef, virtualizerOverride } = vi.hoisted(() => ({
  mobileShellRef: { current: false as boolean },
  virtualizerOverride: { current: null as null | ((options: unknown) => unknown) }
}))

vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => mobileShellRef.current
}))

// Lets one suite force the windowed render path (jsdom has no layout, so the
// real virtualizer yields no items and the list falls back to normal flow).
vi.mock('@tanstack/react-virtual', async (importActual) => {
  const actual = await importActual<typeof import('@tanstack/react-virtual')>()
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      // Always run the real hook so the hook order never depends on the override.
      const real = actual.useVirtualizer(options)
      return virtualizerOverride.current ? virtualizerOverride.current(options) : real
    }
  }
})

vi.mock('./ChatMessage', () => ({
  AgentProse: ({
    text,
    filePathContext
  }: {
    text: string
    filePathContext?: { cwd?: string; projectRoot?: string }
  }) => (
    <div
      data-testid="agent-prose"
      data-cwd={filePathContext?.cwd}
      data-project-root={filePathContext?.projectRoot}
    >
      {text}
    </div>
  ),
  ChatMessage: ({
    message
  }: {
    message: { id: string; blocks: Array<{ type: string; text?: string; name?: string }> }
  }) => (
    <div data-testid={`message-${message.id}`}>
      {message.blocks.map((block) => block.text ?? block.name ?? block.type).join('')}
    </div>
  )
}))

const userItem: TimelineItem = {
  kind: 'message',
  key: 'user-1',
  message: {
    id: 'user-1',
    role: 'user',
    blocks: [{ type: 'text', text: 'Please investigate' }],
    streaming: false,
    timestamp: 1_000,
    seq: 1
  }
}

const streamingAgentItem: TimelineItem = {
  kind: 'message',
  key: 'agent-1',
  message: {
    id: 'agent-1',
    role: 'agent',
    blocks: [{ type: 'text', text: 'Working on it' }],
    streaming: true,
    timestamp: 2_000,
    seq: 3
  }
}

const finalAgentItem: TimelineItem = {
  kind: 'message',
  key: 'agent-final',
  message: {
    id: 'agent-final',
    role: 'agent',
    blocks: [{ type: 'text', text: 'Final response' }],
    streaming: false,
    timestamp: 4_200,
    seq: 4
  }
}

const toolItem: TimelineItem = {
  kind: 'tool',
  key: 'tool-1',
  tool: {
    toolCallId: 'tool-1',
    title: 'Reading files',
    kind: 'read',
    rawInput: { path: 'src/a.ts' },
    status: 'in_progress',
    timestamp: 1_500,
    seq: 2
  }
}

const completedToolItem: TimelineItem = {
  ...toolItem,
  tool: { ...toolItem.tool, status: 'completed' }
}

const failedToolItem: TimelineItem = {
  kind: 'tool',
  key: 'tool-failed',
  tool: {
    toolCallId: 'tool-failed',
    title: 'Run checks',
    kind: 'execute',
    rawInput: { command: 'bun run checks' },
    status: 'failed',
    timestamp: 2_000,
    seq: 2
  }
}

const thoughtItem: TimelineItem = {
  kind: 'thought-group',
  key: 'thought-1',
  messages: [
    {
      id: 'thought-1',
      role: 'thought',
      blocks: [{ type: 'text', text: 'Considering options' }],
      streaming: true,
      timestamp: 1_200,
      seq: 2
    }
  ]
}

describe('ChatMessageList', () => {
  beforeEach(() => {
    mobileShellRef.current = false
    virtualizerOverride.current = null
  })

  it.each([
    ['before content arrives', [userItem]],
    ['while a thought streams', [userItem, thoughtItem]],
    ['while a tool runs', [userItem, toolItem]],
    ['while an agent response streams', [userItem, streamingAgentItem]]
  ] satisfies Array<[string, TimelineItem[]]>)('shows live activity %s', (_, items) => {
    render(<ChatMessageList items={items} sessionId="session-1" showRunningIndicator />)
    expect(screen.getByTestId('turn-live-duration')).toBeVisible()
    if (items.includes(toolItem) || items.includes(thoughtItem)) {
      expect(screen.getByRole('button', { name: /^Working/ })).toHaveAttribute(
        'aria-expanded',
        'true'
      )
      if (items.includes(toolItem))
        expect(screen.getByRole('button', { name: 'Read 1 file' })).toBeVisible()
      else expect(screen.getByRole('button', { name: /^Thinking/ })).toBeVisible()
    } else {
      expect(screen.getByTestId('turn-activity-empty')).toHaveTextContent('Working')
      expect(screen.queryByRole('button', { name: /^Working/ })).toBeNull()
    }
  })

  it('shows the OpenCode status line on the active turn and drops it when the notice clears', () => {
    act(() => {
      seedSession('session-1', 'agent-1')
      useAcpStore.setState((s) => ({
        sessions: {
          ...s.sessions,
          'session-1': {
            ...s.sessions['session-1'],
            opencodeNotice: { compaction: 'started', retryAttempt: null }
          }
        }
      }))
    })
    const { rerender } = render(
      <ChatMessageList items={[userItem]} sessionId="session-1" showRunningIndicator />
    )
    expect(screen.getByTestId('turn-active-detail')).toHaveTextContent('Compacting context')

    act(() => {
      useAcpStore.setState((s) => ({
        sessions: {
          ...s.sessions,
          'session-1': {
            ...s.sessions['session-1'],
            opencodeNotice: { compaction: null, retryAttempt: 2 }
          }
        }
      }))
    })
    rerender(<ChatMessageList items={[userItem]} sessionId="session-1" showRunningIndicator />)
    expect(screen.getByTestId('turn-active-detail')).toHaveTextContent('Retrying, attempt 2')

    act(() => {
      useAcpStore.setState((s) => ({
        sessions: {
          ...s.sessions,
          'session-1': { ...s.sessions['session-1'], opencodeNotice: undefined }
        }
      }))
    })
    rerender(<ChatMessageList items={[userItem]} sessionId="session-1" showRunningIndicator />)
    expect(screen.queryByTestId('turn-active-detail')).toBeNull()
    expect(screen.getByTestId('turn-activity-empty')).toHaveTextContent('Working')
  })

  it('collapses completed activity while keeping the final response visible', async () => {
    const { rerender } = render(
      <ChatMessageList
        items={[userItem, toolItem, streamingAgentItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )

    rerender(
      <ChatMessageList
        items={[userItem, completedToolItem, streamingAgentItem, finalAgentItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Worked for 3s' })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    })
    expect(screen.getByText('Final response')).toBeInTheDocument()
  })

  it('keeps an expanded processed turn open when older history prepends its user prompt', () => {
    const tailOnly = buildTimeline([finalAgentItem.message], [completedToolItem.tool])
    const withPrompt = buildTimeline(
      [userItem.message, finalAgentItem.message],
      [completedToolItem.tool]
    )
    const { rerender } = render(
      <ChatMessageList items={tailOnly} sessionId="session-1" showRunningIndicator={false} />
    )
    const trigger = screen.getByRole('button', { name: /Worked/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    rerender(
      <ChatMessageList items={withPrompt} sessionId="session-1" showRunningIndicator={false} />
    )
    const after = screen.getByRole('button', { name: /Worked/ })
    expect(after).toBe(trigger)
    expect(after).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('message-user-1')).toBeInTheDocument()
  })

  it("rolls the turn's tool calls into one nested disclosure", () => {
    render(
      <ChatMessageList
        items={[userItem, completedToolItem, finalAgentItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    // The rollup lives one level deep: it mounts only once the turn row opens.
    expect(screen.queryByRole('button', { name: 'Read 1 file' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Worked for 3s' }))

    const group = screen.getByRole('button', { name: 'Read 1 file' })
    expect(group).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('a.ts')).not.toBeInTheDocument()

    fireEvent.click(group)
    expect(group).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('a.ts')).toBeInTheDocument()
  })

  it('starts a live run with an unfinished call collapsed', () => {
    render(
      <ChatMessageList items={[userItem, toolItem]} sessionId="session-1" showRunningIndicator />
    )

    expect(screen.getByRole('button', { name: 'Read 1 file' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.queryByText('Reading a.ts…')).toBeNull()
  })

  it('keeps a run collapsed as a thought joins it and narration lands', () => {
    const { rerender } = render(
      <ChatMessageList
        items={[userItem, completedToolItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(screen.getByRole('button', { name: 'Read 1 file' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    rerender(
      <ChatMessageList
        items={[userItem, completedToolItem, thoughtItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(screen.getByRole('button', { name: 'Thought, read 1 file' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )

    rerender(
      <ChatMessageList
        items={[userItem, completedToolItem, thoughtItem, streamingAgentItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(screen.getByRole('button', { name: 'Thought, read 1 file' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('keeps both an earlier run and the live run collapsed', () => {
    const midReply: TimelineItem = {
      kind: 'message',
      key: 'mid-1',
      message: {
        id: 'mid-1',
        role: 'agent',
        blocks: [{ type: 'text', text: 'Read it, now building' }],
        streaming: true,
        timestamp: 1_600,
        seq: 3
      }
    }
    const buildTool: TimelineItem = {
      kind: 'tool',
      key: 'tool-2',
      tool: {
        toolCallId: 'tool-2',
        title: 'Build',
        kind: 'execute',
        rawInput: { command: 'bun run build' },
        status: 'in_progress',
        timestamp: 1_700,
        seq: 4
      }
    }
    render(
      <ChatMessageList
        items={[userItem, completedToolItem, midReply, buildTool]}
        sessionId="session-1"
        showRunningIndicator
      />
    )

    expect(screen.getByRole('button', { name: 'Read 1 file' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(screen.getByRole('button', { name: 'Ran 1 command' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('updates a growing run label in place without animating the old label out', () => {
    const secondRead: TimelineItem = {
      kind: 'tool',
      key: 'tool-2',
      tool: {
        toolCallId: 'tool-2',
        title: 'Read b',
        kind: 'read',
        rawInput: { path: 'src/b.ts' },
        status: 'completed',
        timestamp: 1_600,
        seq: 3
      }
    }
    const { rerender } = render(
      <ChatMessageList
        items={[userItem, completedToolItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(screen.getByText('Read 1 file')).toBeInTheDocument()

    rerender(
      <ChatMessageList
        items={[userItem, completedToolItem, secondRead]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(screen.queryByText('Read 1 file')).toBeNull()
    expect(screen.getAllByText('Read 2 files')).toHaveLength(1)
  })

  it('shimmers the live run label until narration lands', () => {
    const { rerender } = render(
      <ChatMessageList
        items={[userItem, completedToolItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    const label = (): Element | null =>
      screen.getByRole('button', { name: 'Read 1 file' }).querySelector('.t-think')
    expect(label()).not.toHaveClass('is-settled')

    rerender(
      <ChatMessageList
        items={[userItem, completedToolItem, streamingAgentItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(label()).toHaveClass('is-settled')
  })

  it('keeps a manually opened live run open as more calls join it', () => {
    const secondRead: TimelineItem = {
      kind: 'tool',
      key: 'tool-2',
      tool: {
        toolCallId: 'tool-2',
        title: 'Read b',
        kind: 'read',
        rawInput: { path: 'src/b.ts' },
        status: 'in_progress',
        timestamp: 1_600,
        seq: 3
      }
    }
    const { rerender } = render(
      <ChatMessageList items={[userItem, toolItem]} sessionId="session-1" showRunningIndicator />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Read 1 file' }))
    expect(screen.getByRole('button', { name: 'Read 1 file' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )

    rerender(
      <ChatMessageList
        items={[userItem, toolItem, secondRead]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    expect(screen.getByRole('button', { name: 'Read 2 files' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByText('Reading b.ts…')).toBeInTheDocument()
  })

  it('opens a failed run expanded and flags it red', () => {
    render(
      <ChatMessageList
        items={[userItem, failedToolItem, streamingAgentItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )

    const trigger = screen.getByRole('button', { name: 'Ran 1 command' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveClass('text-destructive')
  })

  it('splits tool calls into per-run groups around an in-turn reply', () => {
    const buildTool: TimelineItem = {
      kind: 'tool',
      key: 'tool-2',
      tool: {
        toolCallId: 'tool-2',
        title: 'Build',
        kind: 'execute',
        rawInput: { command: 'bun run build' },
        status: 'completed',
        timestamp: 1_600,
        seq: 3
      }
    }
    const midReply: TimelineItem = {
      kind: 'message',
      key: 'mid-1',
      message: {
        id: 'mid-1',
        role: 'agent',
        blocks: [{ type: 'text', text: 'Build failed, checking the file' }],
        streaming: false,
        timestamp: 1_700,
        seq: 4
      }
    }
    const searchTool: TimelineItem = {
      kind: 'tool',
      key: 'tool-3',
      tool: {
        toolCallId: 'tool-3',
        title: 'Search',
        kind: 'search',
        rawInput: { query: 'tsconfig' },
        status: 'completed',
        timestamp: 1_800,
        seq: 5
      }
    }
    render(
      <ChatMessageList
        items={[userItem, completedToolItem, buildTool, midReply, searchTool, finalAgentItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Worked for 3s' }))

    const firstRun = screen.getByRole('button', { name: 'Read 1 file, ran 1 command' })
    const secondRun = screen.getByRole('button', { name: 'Ran 1 search' })
    const reply = screen.getByText('Build failed, checking the file')
    // The in-turn reply keeps its seat: run, reply, run.
    expect(firstRun.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(reply.compareDocumentPosition(secondRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // Each group expands to only its own calls.
    fireEvent.click(firstRun)
    expect(screen.getByText('a.ts')).toBeInTheDocument()
    expect(screen.getByText('bun run build')).toBeInTheDocument()
    expect(screen.queryByText('tsconfig')).not.toBeInTheDocument()

    fireEvent.click(secondRun)
    expect(screen.getByText('tsconfig')).toBeInTheDocument()
  })

  it('allows keyboard-accessible reopening after completion', () => {
    render(
      <ChatMessageList
        items={[userItem, completedToolItem, finalAgentItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    const trigger = screen.getByRole('button', { name: 'Worked for 3s' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    trigger.focus()
    // jsdom does not synthesize the click a real browser fires on Enter, so
    // dispatch the key sequence then the keyboard-generated click (detail 0).
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.keyUp(trigger, { key: 'Enter' })
    fireEvent.click(trigger, { detail: 0 })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
  })

  it('keeps attachment responses visible when later text and an empty tail arrive', async () => {
    const attachmentItem: TimelineItem = {
      kind: 'message',
      key: 'agent-attachment',
      message: {
        id: 'agent-attachment',
        role: 'agent',
        blocks: [{ type: 'resource_link', name: 'report.pdf', uri: 'file:///tmp/report.pdf' }],
        streaming: false,
        timestamp: 2_200,
        seq: 3
      }
    }
    const emptyTailItem: TimelineItem = {
      kind: 'message',
      key: 'agent-empty',
      message: {
        id: 'agent-empty',
        role: 'agent',
        blocks: [{ type: 'text', text: '  ' }],
        streaming: false,
        timestamp: 4_300,
        seq: 5
      }
    }

    render(
      <ChatMessageList
        items={[userItem, completedToolItem, attachmentItem, finalAgentItem, emptyTailItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Worked for 3s' })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    })
    expect(screen.getByTestId('message-agent-attachment')).toHaveTextContent('report.pdf')
    expect(screen.getByTestId('message-agent-final')).toHaveTextContent('Final response')
    expect(screen.queryByTestId('message-agent-empty')).not.toBeInTheDocument()
  })

  it('folds the live response into activity when a later tool makes it narration', () => {
    const { rerender } = render(
      <ChatMessageList
        items={[userItem, streamingAgentItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )
    // The trailing streaming response is a top-level visible row.
    const liveNode = screen.getByTestId('message-agent-1')
    expect(liveNode).toBeInTheDocument()

    rerender(
      <ChatMessageList
        items={[userItem, streamingAgentItem, toolItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )

    // A later tool makes the reply mid-turn narration: it moves into the
    // activity disclosure while its content stays readable.
    expect(screen.getByTestId('message-agent-1')).not.toBe(liveNode)
    expect(screen.getByTestId('message-agent-1')).toHaveTextContent('Working on it')
    expect(screen.getByRole('button', { name: 'Read 1 file' })).toBeInTheDocument()
  })

  it('collapses a failed tool-only turn but flags it for attention', () => {
    render(
      <ChatMessageList
        items={[userItem, failedToolItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    const trigger = screen.getByRole('button', { name: /Worked.*needs attention/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(trigger)
    const run = screen.getByRole('button', { name: 'Ran 1 command' })
    expect(run).toHaveAttribute('aria-expanded', 'true')
    expect(run).toHaveClass('text-destructive')
    expect(screen.getByText('bun run checks')).toBeInTheDocument()
  })
})

describe('ChatMessageList worktree progress row', () => {
  beforeEach(() => {
    useWorktreeProgressStore.setState({ ops: {} })
  })

  it('renders a worktree-kind item as a progress row after the user message', () => {
    useWorktreeProgressStore.getState().begin('wt-list-1', 'feat/row')
    render(
      <ChatMessageList
        items={[userItem, { kind: 'worktree', key: 'worktree:wt-list-1', progressId: 'wt-list-1' }]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )

    // The 'worktree' render branch mounts WorktreeCreationCard for the op.
    const title = screen.getByText('Creating worktree..')
    expect(title).toBeInTheDocument()
    expect(screen.getByText('Preparing workspace')).toBeInTheDocument()
    // Top-level position: the row lands between the user message and any
    // agent activity (never inside the turn-activity disclosure).
    const userEl = screen.getByTestId('message-user-1')
    expect(userEl.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('ChatMessageList log live semantics', () => {
  beforeEach(() => {
    mobileShellRef.current = false
    virtualizerOverride.current = null
  })

  afterEach(() => {
    mobileShellRef.current = false
    virtualizerOverride.current = null
  })

  const items = [userItem, finalAgentItem]

  function renderList(): void {
    render(
      <ChatMessageList
        items={items}
        sessionId="session-1"
        agentId="agent-1"
        showRunningIndicator={false}
      />
    )
  }

  it('keeps the polite log with additions relevance outside the mobile shell', () => {
    mobileShellRef.current = false
    renderList()

    const log = screen.getByRole('log')
    expect(log).toHaveAttribute('aria-live', 'polite')
    expect(log).toHaveAttribute('aria-relevant', 'additions')
  })

  it('turns the log off on the mobile shell: role stays, aria-live is off, no aria-relevant', () => {
    mobileShellRef.current = true
    renderList()

    const log = screen.getByRole('log')
    expect(log).toHaveAttribute('role', 'log')
    expect(log).toHaveAttribute('aria-live', 'off')
    expect(log).not.toHaveAttribute('aria-relevant')
    // The rows are still all there; only the announcements stopped.
    expect(screen.getByTestId('message-user-1')).toBeInTheDocument()
    expect(screen.getByTestId('message-agent-final')).toBeInTheDocument()
  })

  it.each([
    ['mobile shell', true, 'off', null],
    ['desktop', false, 'polite', 'additions']
  ])('applies the same semantics on the windowed path (%s)', (_, mobile, live, relevant) => {
    mobileShellRef.current = mobile
    virtualizerOverride.current = () => ({
      getVirtualItems: () => [
        { index: 0, key: 'user-1', start: 0, end: 100, size: 100, lane: 0 },
        { index: 1, key: 'agent-final', start: 100, end: 200, size: 100, lane: 0 }
      ],
      getTotalSize: () => 200,
      measureElement: () => undefined,
      scrollToIndex: () => undefined,
      scrollToEnd: () => undefined,
      range: { startIndex: 0, endIndex: 1 }
    })
    renderList()

    const log = screen.getByRole('log')
    // The windowed branch positions rows absolutely inside a fixed-height log.
    expect(log.style.position).toBe('relative')
    expect(log).toHaveAttribute('aria-live', live)
    if (relevant === null) expect(log).not.toHaveAttribute('aria-relevant')
    else expect(log).toHaveAttribute('aria-relevant', relevant)
  })

  it('still renders the empty state without a log (hook order is stable across the early return)', () => {
    mobileShellRef.current = true
    const { rerender } = render(
      <ChatMessageList
        items={[]}
        sessionId="session-1"
        agentId="agent-1"
        showRunningIndicator={false}
      />
    )
    expect(screen.queryByRole('log')).not.toBeInTheDocument()

    rerender(
      <ChatMessageList
        items={items}
        sessionId="session-1"
        agentId="agent-1"
        showRunningIndicator={false}
      />
    )
    expect(screen.getByRole('log')).toHaveAttribute('aria-live', 'off')
  })
})

describe('ChatMessageList scroll ownership', () => {
  afterEach(() => {
    virtualizerOverride.current = null
  })

  const items = [userItem, finalAgentItem]

  function windowedVirtualizer(
    seen: Array<Record<string, unknown>>,
    scrollToEnd: (options?: { behavior?: string }) => void
  ): (options: unknown) => unknown {
    // One stable object, like the real hook returns across renders.
    const instance = {
      getVirtualItems: () => [
        { index: 0, key: 'user-1', start: 16, end: 116, size: 100, lane: 0 },
        { index: 1, key: 'agent-final', start: 116, end: 216, size: 100, lane: 0 }
      ],
      getTotalSize: () => 232,
      measureElement: () => undefined,
      scrollToIndex: () => undefined,
      scrollToEnd,
      range: { startIndex: 0, endIndex: 1 }
    }
    return (options) => {
      seen.push(options as Record<string, unknown>)
      return instance
    }
  }

  it('lets an end-anchored virtualizer own the live edge and the list padding', () => {
    const seen: Array<Record<string, unknown>> = []
    virtualizerOverride.current = windowedVirtualizer(seen, () => undefined)
    render(<ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />)

    expect(seen.at(-1)).toMatchObject({
      anchorTo: 'end',
      followOnAppend: true,
      scrollEndThreshold: 48,
      paddingStart: 24,
      paddingEnd: 24
    })
    // The padding is the virtualizer's alone: CSS padding on the viewport
    // would move the DOM end away from the virtualizer's end.
    const viewport = document.querySelector('[data-slot="message-scroller-viewport"]')
    expect(viewport?.className).not.toMatch(/\bpy-4\b/)
  })

  it('opens each session at its live edge through the virtualizer', () => {
    const scrollToEnd = vi.fn()
    virtualizerOverride.current = windowedVirtualizer([], scrollToEnd)
    const { rerender } = render(
      <ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />
    )
    expect(scrollToEnd).toHaveBeenCalledTimes(1)

    rerender(<ChatMessageList items={items} sessionId="session-2" showRunningIndicator={false} />)
    expect(scrollToEnd).toHaveBeenCalledTimes(2)
  })
  it('follows a flush that trims the head and appends as many rows (count unchanged)', () => {
    const scrollToEnd = vi.fn()
    virtualizerOverride.current = windowedVirtualizer([], scrollToEnd)
    const { rerender } = render(
      <ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />
    )
    expect(scrollToEnd).toHaveBeenCalledTimes(1)

    const appended: TimelineItem = {
      kind: 'message',
      key: 'agent-next',
      message: { ...(finalAgentItem as { message: object }).message, id: 'agent-next', seq: 5 }
    } as TimelineItem
    // The live window dropped `user-1` and gained `agent-next`: still 2 rows.
    rerender(
      <ChatMessageList
        items={[finalAgentItem, appended]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )
    expect(scrollToEnd).toHaveBeenCalledTimes(2)

    // A plain append (a new user row) grows the count: `followOnAppend` owns that case.
    const grown: TimelineItem = {
      ...userItem,
      key: 'user-2',
      message: { ...(userItem as { message: object }).message, id: 'user-2', seq: 6 }
    } as TimelineItem
    rerender(
      <ChatMessageList
        items={[finalAgentItem, appended, grown]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )
    expect(scrollToEnd).toHaveBeenCalledTimes(2)
  })

  it('hands the stream follow to native scroll anchoring when the browser supports it', () => {
    vi.stubGlobal('CSS', { supports: (property: string) => property === 'overflow-anchor' })
    try {
      const seen: Array<Record<string, unknown>> = []
      virtualizerOverride.current = windowedVirtualizer(seen, () => undefined)
      render(<ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />)

      // Still end-anchored, so a history prepend keeps the reading position,
      // but the virtualizer no longer writes scrollTop as the tail grows.
      expect(seen.at(-1)).toMatchObject({ anchorTo: 'end', followOnAppend: false })
      expect(seen.at(-1)?.scrollEndThreshold).toBeLessThan(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('ChatMessageList first paint', () => {
  beforeEach(() => {
    useAcpStore.setState({ sessions: {}, messages: {}, toolCalls: {} })
  })

  function manyMessages(count: number): TimelineItem[] {
    return Array.from({ length: count }, (_, i) => ({
      kind: 'message',
      key: `m-${i}`,
      message: {
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' : 'agent',
        blocks: [{ type: 'text', text: `message ${i}` }],
        streaming: false,
        timestamp: i,
        seq: i
      }
    })) as TimelineItem[]
  }

  it('mounts only the tail before the virtualizer has measured a real viewport', () => {
    // A laid-out viewport (clientHeight > 0) whose virtualizer has not measured
    // yet: the opening commit of a chat in the app.
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 600
    })
    try {
      render(
        <ChatMessageList
          items={manyMessages(80)}
          sessionId="session-1"
          showRunningIndicator={false}
        />
      )
      expect(screen.queryByTestId('message-m-0')).not.toBeInTheDocument()
      expect(
        screen.queryByTestId(`message-m-${79 - FIRST_PAINT_TAIL_ROWS}`)
      ).not.toBeInTheDocument()
      expect(screen.getByTestId(`message-m-${80 - FIRST_PAINT_TAIL_ROWS}`)).toBeInTheDocument()
      expect(screen.getByTestId('message-m-79')).toBeInTheDocument()
    } finally {
      // clientHeight lives on Element.prototype; drop the own override.
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'clientHeight', descriptor)
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    }
  })

  it('keeps every row in normal flow when the viewport has no layout (jsdom)', () => {
    render(
      <ChatMessageList
        items={manyMessages(30)}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )
    expect(screen.getByTestId('message-m-0')).toBeInTheDocument()
    expect(screen.getByTestId('message-m-29')).toBeInTheDocument()
  })
})

describe('ChatMessage three-part layout: fold, exposed bot status rows, reply', () => {
  const botTool = (
    overrides: Partial<ToolCall> & Pick<ToolCall, 'toolCallId' | 'title'>
  ): ToolCall => ({
    kind: 'other',
    status: 'completed',
    timestamp: 1_500,
    seq: 2,
    ...overrides
  })

  function precedes(a: Node, b: Node): boolean {
    return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
  }

  it('lifts bot_send/bot_memory/bot_item rows out of the fold, above the final reply', () => {
    const items: TimelineItem[] = [
      userItem,
      completedToolItem,
      {
        kind: 'tool',
        key: 'tool-bot-send',
        tool: botTool({
          toolCallId: 'tool-bot-send',
          title: 'bot_send',
          rawInput: {
            to_bot_slug: 'writer',
            msg_type: 'question',
            subject: 'Check the build',
            body: 'Please check'
          },
          rawOutput: { mail_id: 'mail-1', thread_id: 'thread-1', status: 'replied' }
        })
      },
      {
        kind: 'tool',
        key: 'tool-bot-memory',
        tool: botTool({
          toolCallId: 'tool-bot-memory',
          title: 'bot_memory_save',
          rawInput: { fact: 'Ships on Fridays', topic: 'release' }
        })
      },
      {
        kind: 'tool',
        key: 'tool-bot-item',
        tool: botTool({
          toolCallId: 'tool-bot-item',
          title: 'bot_item_add',
          rawInput: { title: 'Ship release' },
          rawOutput: { id: '154', title: 'Ship release', status: 'planned', botSlug: 'dev' }
        })
      },
      finalAgentItem
    ]

    render(<ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />)

    const fold = screen.getByRole('button', { name: 'Worked for 3s' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    const section = document.querySelector('[data-bot-activity-rows]') as HTMLElement
    expect(section).toBeInTheDocument()
    expect(section).toHaveTextContent('已回复')
    expect(section).toHaveTextContent('writer')
    expect(section).toHaveTextContent('Check the build')
    expect(section).toHaveTextContent('已记住')
    expect(section).toHaveTextContent('Ships on Fridays')
    expect(section).toHaveTextContent('已创建事项')
    expect(section).toHaveTextContent('#154')
    expect(section).toHaveTextContent('Ship release')

    // The exposed rows sit below the fold and above the final agent reply.
    expect(precedes(fold, section)).toBe(true)
    expect(precedes(section, screen.getByTestId('message-agent-final'))).toBe(true)
    // The ordinary tool card still belongs to the fold, not the exposed section.
    expect(section.querySelector('[data-testid="message-agent-final"]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Read 1 file' })).not.toBeInTheDocument()

    // Collapsing/expanding the fold never hides the exposed rows.
    fireEvent.click(fold)
    expect(screen.getByRole('button', { name: 'Read 1 file' })).toBeInTheDocument()
    expect(section).toBeInTheDocument()
    expect(section.querySelectorAll('[data-activity-row]')).toHaveLength(3)
    expect(screen.getAllByTestId('activity-row-tool-bot-memory')).toHaveLength(1)
    fireEvent.click(fold)
    expect(section.querySelectorAll('[data-activity-row]')).toHaveLength(3)
  })

  it('restores bot rows from persisted history (prefixed titles, string inputs, no rawOutput)', () => {
    const restoredPayload = {
      messages: [
        {
          id: 'user-restored',
          role: 'user' as const,
          blocks: [{ type: 'text' as const, text: 'Restore this chat' }],
          streaming: false,
          timestamp: 1_000,
          seq: 1
        },
        {
          id: 'agent-restored',
          role: 'agent' as const,
          blocks: [{ type: 'text' as const, text: 'Restored final reply' }],
          streaming: false,
          timestamp: 4_000,
          seq: 5
        }
      ],
      toolCalls: [
        botTool({
          toolCallId: 'restored-send',
          title: 'mcp__troupe__bot_send',
          rawInput: JSON.stringify({
            to_bot_slug: 'writer',
            msg_type: 'status',
            subject: 'Restored dispatch',
            body: 'Did work'
          }),
          rawOutput: { mail_id: 'mail-restored', thread_id: 'thread-restored', status: 'replied' },
          content: [
            {
              type: 'content' as const,
              content: {
                type: 'text' as const,
                text: JSON.stringify({
                  mail_id: 'mail-restored',
                  thread_id: 'thread-restored',
                  status: 'replied'
                })
              }
            }
          ],
          timestamp: 1_500,
          seq: 2
        }),
        botTool({
          toolCallId: 'restored-memory',
          title: 'mcp__troupe__bot_memory_save',
          rawInput: JSON.stringify({ fact: 'Release on Fridays', topic: 'release' }),
          timestamp: 2_000,
          seq: 3
        }),
        botTool({
          toolCallId: 'restored-item',
          title: 'mcp__troupe__bot_item_add',
          rawInput: JSON.stringify({ title: 'Restored item title' }),
          content: [
            {
              type: 'content' as const,
              content: {
                type: 'text' as const,
                text: JSON.stringify({
                  id: '154',
                  title: 'Restored item title',
                  status: 'planned',
                  botSlug: 'dev'
                })
              }
            }
          ],
          timestamp: 2_500,
          seq: 4
        })
      ]
    }
    // Host-projected durable tool calls keep rawInput/content/rawOutput; the
    // restored calls must still render after unmounting/remounting the list.
    const restored = restoredToolCalls({ toolCalls: restoredPayload.toolCalls as ToolCall[] })
    expect(restored.find((tool) => tool.toolCallId === 'restored-send')?.rawOutput).toEqual({
      mail_id: 'mail-restored',
      thread_id: 'thread-restored',
      status: 'replied'
    })
    expect(
      restored.every(
        (tool) => tool.toolCallId !== 'restored-memory' || tool.rawOutput === undefined
      )
    ).toBe(true)
    const items = buildTimeline(restoredPayload.messages, restored)
    const renderList = (): React.JSX.Element => (
      <ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />
    )

    const first = render(renderList())
    const section = document.querySelector('[data-bot-activity-rows]') as HTMLElement
    expect(section.querySelectorAll('[data-activity-row]')).toHaveLength(3)
    expect(section).toHaveTextContent('Restored dispatch')
    expect(section).toHaveTextContent('Release on Fridays')
    expect(section).toHaveTextContent('已创建事项')
    expect(section).toHaveTextContent('Restored item title')
    // All three calls are exposed Bot rows. There is no hidden activity to expand.
    expect(screen.queryByRole('button', { name: /^Worked/ })).toBeNull()
    expect(screen.getByText('Restored final reply')).toBeVisible()
    first.unmount()

    render(renderList())
    const again = document.querySelector('[data-bot-activity-rows]') as HTMLElement
    expect(again.querySelectorAll('[data-activity-row]')).toHaveLength(3)
    expect(again).toHaveTextContent('Restored dispatch')
    expect(again).toHaveTextContent('Release on Fridays')
    expect(again).toHaveTextContent('Restored item title')
  })

  it('keeps an ordinary quick-chat tool call as a normal card while a real bot_send renders a dispatch row', () => {
    const ordinary: TimelineItem = {
      kind: 'tool',
      key: 'tool-ordinary',
      tool: botTool({
        toolCallId: 'tool-ordinary',
        title: 'send_message',
        rawInput: { to: 'team', type: 'status', body: 'Greeting complete' }
      })
    }
    const first = render(
      <ChatMessageList
        items={[userItem, ordinary, finalAgentItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )
    expect(document.querySelector('[data-bot-activity-rows]')).toBeNull()
    expect(screen.queryByText('已交给')).toBeNull()
    expect(screen.queryByText('目标 Bot')).toBeNull()
    expect(screen.queryByText('派发任务')).toBeNull()
    first.unmount()

    const real: TimelineItem = {
      kind: 'tool',
      key: 'tool-real-send',
      tool: botTool({
        toolCallId: 'tool-real-send',
        title: 'mcp__troupe__bot_send',
        rawInput: {
          to_bot_slug: 'writer',
          msg_type: 'handoff',
          subject: 'Check the build',
          body: 'Please check'
        },
        rawOutput: { mail_id: 'mail-1', thread_id: 'thread-1', status: 'replied' }
      })
    }
    render(
      <ChatMessageList
        items={[userItem, real, finalAgentItem]}
        sessionId="session-1"
        showRunningIndicator={false}
      />
    )
    const section = document.querySelector('[data-bot-activity-rows]') as HTMLElement
    expect(section).toBeInTheDocument()
    expect(section.querySelectorAll('[data-activity-row]')).toHaveLength(1)
    expect(section).toHaveTextContent('writer')
    expect(section).toHaveTextContent('Check the build')
  })
})

describe('ChatMessageList item wake capsule', () => {
  it('renders the compact capsule below the prior reply and opens the item detail', async () => {
    act(() => {
      seedSession('session-1', 'agent-1')
      useAcpStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          'session-1': { ...state.sessions['session-1'], botSlug: 'arch' }
        }
      }))
      useBotItemsStore.setState({
        itemsBySlug: {
          arch: [
            {
              id: 'item-7',
              number: 7,
              botSlug: 'arch',
              title: 'Ship release',
              doneMeans: '',
              description: '',
              status: 'waiting',
              links: [],
              createdAt: 1,
              updatedAt: 2
            }
          ]
        }
      })
      useShellLayoutStore.setState({
        status: 'ready',
        sidePanelVisible: false,
        lastColumnTabByProject: {}
      })
      useHomeNavigation.getState().reset()
    })
    const wakePrompt = [
      '[Orca:ITEMS] Host system notification, not peer mail.',
      'Item: #item-7',
      'Subject: Item #item-7: Ship release',
      '',
      '[Orca:ITEMS] Owner action on item',
      'item: #item-7',
      'title: Ship release',
      'action: comment'
    ].join('\n')
    const wakeMessage = {
      id: 'wake-1',
      role: 'user' as const,
      blocks: [{ type: 'text' as const, text: wakePrompt }],
      streaming: false,
      timestamp: 5_000,
      seq: 5
    }
    const items = [userItem, finalAgentItem, ...buildTimeline([wakeMessage], [])]
    render(<ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />)

    const capsule = screen.getByTestId('item-wake-capsule-item-7')
    expect(capsule).toHaveTextContent('更新了')
    expect(capsule).toHaveTextContent('#7')
    expect(capsule).toHaveTextContent('Ship release')
    expect(screen.queryByTestId('message-wake-1')).toBeNull()
    const priorReply = screen.getByTestId('message-agent-final')
    expect(
      priorReply.compareDocumentPosition(capsule) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    fireEvent.click(capsule)
    await waitFor(() =>
      expect(useHomeNavigation.getState().homeItemRequests['bot:arch']?.itemId).toBe('item-7')
    )
    expect(useShellLayoutStore.getState().lastColumnTabByProject['bot:arch']).toBe('home')
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject['bot:arch']).toBe(true)
  })
})

describe('ChatMessageList scroll anchor while reading up', () => {
  it('leaves the reader scroll position alone when live activity appends below', () => {
    const { rerender } = render(
      <ChatMessageList items={[userItem, thoughtItem]} sessionId="session-1" showRunningIndicator />
    )
    const viewport = document.querySelector(
      '[data-slot="message-scroller-viewport"]'
    ) as HTMLDivElement
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => 1200 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 400 })
    viewport.scrollTop = 200
    fireEvent.scroll(viewport)
    const scrollTo = vi.fn()
    viewport.scrollTo = scrollTo as unknown as typeof viewport.scrollTo
    const userNode = screen.getByTestId('message-user-1')

    rerender(
      <ChatMessageList
        items={[userItem, thoughtItem, toolItem, streamingAgentItem]}
        sessionId="session-1"
        showRunningIndicator
      />
    )

    expect(viewport.scrollTop).toBe(200)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(screen.getByTestId('message-user-1')).toBe(userNode)
    expect(screen.getByRole('button', { name: /^Thought, read 1 file/ })).toBeInTheDocument()
  })
})

describe('ChatMessageList virtual row measurement', () => {
  afterEach(() => {
    virtualizerOverride.current = null
  })

  it('re-measures on content growth and keeps absolute row positions in sync', () => {
    const starts = [0, 100, 200]
    const measureElement = vi.fn()
    const scrollToEnd = vi.fn()
    const instance = {
      getVirtualItems: () => [
        { index: 0, key: 'user-1', start: starts[0], end: starts[0] + 100, size: 100, lane: 0 },
        { index: 1, key: 'peer-1', start: starts[1], end: starts[1] + 100, size: 100, lane: 0 },
        {
          index: 2,
          key: 'agent-final',
          start: starts[2],
          end: starts[2] + 100,
          size: 100,
          lane: 0
        }
      ],
      getTotalSize: () => starts[2]! + 100,
      measureElement,
      scrollToIndex: () => undefined,
      scrollToEnd,
      range: { startIndex: 0, endIndex: 2 }
    }
    virtualizerOverride.current = () => instance

    const observers: TestResizeObserver[] = []
    class TestResizeObserver {
      private readonly targets = new Set<Element>()
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.push(this)
      }
      observe(target: Element): void {
        this.targets.add(target)
      }
      unobserve(target: Element): void {
        this.targets.delete(target)
      }
      disconnect(): void {
        this.targets.clear()
      }
      observes(target: Element): boolean {
        return this.targets.has(target)
      }
      trigger(target: Element): void {
        this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver)
      }
    }
    const originalGlobal = globalThis.ResizeObserver
    const originalWindow = window.ResizeObserver
    globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver
    window.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver
    try {
      const peerPrompt = [
        'Peer mail received. Type: handoff. From bot: arch. To bot: dev. Thread: t-1. Subject: Review release.',
        '',
        'Line one',
        'Line two',
        'Line three',
        'Line four'
      ].join('\n')
      const peerItems = buildTimeline(
        [
          {
            id: 'peer-1',
            role: 'user',
            blocks: [{ type: 'text', text: peerPrompt }],
            streaming: false,
            timestamp: 6_000,
            seq: 2
          }
        ],
        []
      )
      const items = [userItem, ...peerItems, finalAgentItem]
      const { rerender } = render(
        <ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />
      )

      const peerRow = document.querySelector('[data-timeline-row="peer-1"]') as HTMLElement
      const agentRow = document.querySelector('[data-timeline-row="agent-final"]') as HTMLElement
      expect(peerRow).not.toBeNull()
      expect(peerRow.style.position).toBe('absolute')
      expect(peerRow.style.top).toBe('100px')
      expect(agentRow.style.top).toBe('200px')
      expect(peerRow).toHaveAttribute('data-index', '1')

      // Expanding the peer mail bubble changes its height without the list re-rendering.
      fireEvent.click(screen.getByRole('button', { name: /来自 arch 的协作消息/ }))
      expect(screen.getByTestId('peer-mail-peer-1')).toHaveAttribute('data-state', 'preview')
      measureElement.mockClear()
      const peerObserver = observers.find((observer) => observer.observes(peerRow))
      expect(peerObserver).toBeDefined()
      act(() => {
        peerObserver!.trigger(peerRow)
      })
      expect(measureElement).toHaveBeenCalledWith(peerRow)

      // The virtualizer advances the row starts; the rendered wrappers follow,
      // and a changed row content is re-measured before paint.
      starts[1] = 140
      starts[2] = 260
      measureElement.mockClear()
      const updatedAgent = {
        ...finalAgentItem,
        message: {
          ...(
            finalAgentItem as {
              message: {
                id: string
                role: 'agent'
                blocks: { type: 'text'; text: string }[]
                streaming: boolean
                timestamp: number
                seq: number
              }
            }
          ).message,
          blocks: [{ type: 'text' as const, text: 'Updated response' }]
        }
      } as TimelineItem
      rerender(
        <ChatMessageList
          items={[userItem, ...peerItems, updatedAgent]}
          sessionId="session-1"
          showRunningIndicator={false}
        />
      )
      expect(document.querySelector('[data-timeline-row="peer-1"]')).toBe(peerRow)
      expect(peerRow.style.top).toBe('140px')
      expect(agentRow.style.top).toBe('260px')
      expect(measureElement).toHaveBeenCalledWith(agentRow)
    } finally {
      globalThis.ResizeObserver = originalGlobal
      window.ResizeObserver = originalWindow
    }
  })
})

describe('ChatMessageList peer mail', () => {
  it('links the compact peer card, clean bubble, full body and collapse back in place', () => {
    const peerPrompt = [
      'Peer mail received. Type: handoff. From bot: arch. To bot: dev. Thread: t-1. Subject: Review release.',
      '',
      'Please review the release branch.',
      'Line two.',
      'Line three.',
      'Line four.',
      '',
      'Related item id: item-9',
      '',
      'Reply to the sender with the `bot_reply` tool using mail_id `mail-3` when done.'
    ].join('\n')
    const peerMessage = {
      id: 'peer-1',
      role: 'user' as const,
      blocks: [{ type: 'text' as const, text: peerPrompt }],
      streaming: false,
      timestamp: 6_000,
      seq: 6
    }
    const items = [userItem, finalAgentItem, ...buildTimeline([peerMessage], [])]
    render(<ChatMessageList items={items} sessionId="session-1" showRunningIndicator={false} />)

    const peer = screen.getByTestId('peer-mail-peer-1')
    expect(peer).toHaveAttribute('data-state', 'collapsed')
    expect(peer).toHaveTextContent('来自 arch')
    expect(peer).toHaveTextContent('Review release')
    expect(peer).not.toHaveTextContent('Please review the release branch.')
    expect(screen.queryByText(/Peer mail received|bot_reply|Related item id/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /来自 arch 的协作消息：Review release/ }))
    expect(peer).toHaveAttribute('data-state', 'preview')
    expect(peer).toHaveTextContent('来自 arch')
    expect(peer).toHaveTextContent('Please review the release branch.')
    expect(peer).not.toHaveTextContent('Line four.')

    fireEvent.click(screen.getByRole('button', { name: '展开全文' }))
    expect(peer).toHaveAttribute('data-state', 'expanded')
    expect(peer).toHaveTextContent('Line four.')

    fireEvent.click(screen.getByRole('button', { name: '折叠为卡片' }))
    expect(peer).toHaveAttribute('data-state', 'collapsed')
    expect(peer).not.toHaveTextContent('Please review the release branch.')
    fireEvent.click(screen.getByRole('button', { name: /来自 arch 的协作消息：Review release/ }))
    expect(peer).toHaveAttribute('data-state', 'preview')
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(peer).toHaveAttribute('data-state', 'collapsed')

    // The owner's ordinary message renders through the normal user bubble.
    expect(screen.getByTestId('message-user-1')).toHaveTextContent('Please investigate')
  })
})
