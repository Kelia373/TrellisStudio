/**
 * Item #268 front-end multi-component integration: the REAL ChatInputBar,
 * REAL ContextUsageIndicator and REAL ACP store (plus the stores the composer
 * reads), with only the host IPC boundary scripted.
 *
 * Verifies the composer's context ring against the original full-scan rules:
 * - incremental streaming / tool pending→completed / edit / truncation /
 *   history replay / session switch stay exactly equal to the full estimator;
 * - real agent-reported usage always wins and repeated stream ticks do not
 *   re-serialize unchanged tool output or eagerly rebuild the breakdown.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => hostInvoke(command, args)
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() }
}))

const host = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args?: Record<string, unknown> }>
}))

async function hostInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  host.calls.push({ command, args })
  switch (command) {
    case 'model_pools_list':
    case 'list_model_pools':
      return [{ id: 'auto', name: 'Auto route', entries: [], builtIn: true }]
    case 'provider_cooldown_list':
      return []
    case 'account_availability_snapshot':
      return { generatedAt: 1, accounts: [], currentAccounts: {} }
    case 'connector_statuses_list':
    case 'bot_connectors_list_statuses':
      return []
    default:
      return null
  }
}

import { ChatInputBar } from '@/components/chat/ChatInputBar'
import { sessionModelSnapshot } from '@/components/chat/chat-input-bar-config'
import {
  computeContextTokenBreakdown,
  resolveEffectiveSessionUsage
} from '@/components/chat/context-usage-estimator'
import { displayedUsagePercent, formatTokenCount } from '@/components/chat/context-usage-utils'
import type { SessionUsage, ToolCall } from '@/lib/acp-api'
import { type AcpSession, type ChatMessage, useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

function makeSession(id: string): AcpSession {
  return {
    id,
    agentId: 'agent-1',
    cwd: '/work',
    projectId: 'p1',
    status: 'active',
    title: null,
    activeTurn: false,
    openTurnId: null,
    modes: null,
    models: null,
    configOptions: [],
    lastError: null,
    createdAt: 1
  } as AcpSession
}

function msg(id: string, role: ChatMessage['role'], text: string, seq: number): ChatMessage {
  return {
    id,
    role,
    blocks: [{ type: 'text', text }],
    streaming: false,
    timestamp: seq,
    seq
  }
}

function seedBase(messages: Record<string, ChatMessage[]>, toolCalls: Record<string, ToolCall[]>) {
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [],
    agentOptionsCache: {},
    sessions: { s1: makeSession('s1'), s2: makeSession('s2') },
    messages,
    toolCalls,
    sessionUsage: {}
  } as never)
  useModelPoolsStore.setState({
    pools: [{ id: 'auto', name: 'Auto route', entries: [], builtIn: true }],
    cooldowns: {},
    loaded: true,
    loading: false,
    error: null
  } as never)
  useQuotaStore.setState({
    availability: {
      snapshot: { generatedAt: 1, accounts: [], currentAccounts: {} },
      loaded: true,
      loading: false,
      error: null
    }
  } as never)
  useSessionBindingsStore.setState({
    bindings: {},
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
  useWorkspaceStore.setState({
    root: { type: 'leaf', id: 'pane-root', tabs: [], activeTabId: null },
    activePaneId: 'pane-root',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  } as never)
}

function composerElement(sessionId: string): React.JSX.Element {
  const session = useAcpStore.getState().sessions[sessionId]!
  return (
    <TooltipProvider>
      <MemoryRouter>
        <ChatInputBar
          session={session}
          busy={false}
          disabled={false}
          onSend={() => undefined}
          onSendBlocks={() => undefined}
          onCancel={() => undefined}
          commands={[]}
          configOptions={session.configOptions}
          modes={null}
          onSetConfig={() => undefined}
          onSetMode={() => undefined}
          onSetModel={() => undefined}
        />
      </MemoryRouter>
    </TooltipProvider>
  )
}

function expectedEffective(sessionId: string): SessionUsage | null {
  const state = useAcpStore.getState()
  const session = state.sessions[sessionId]!
  return resolveEffectiveSessionUsage({
    reportedUsage: state.sessionUsage[sessionId] ?? null,
    messages: state.messages[sessionId] ?? [],
    toolCalls: state.toolCalls[sessionId] ?? [],
    modelId: sessionModelSnapshot(session)?.modelId ?? null
  })
}

function expectedRingLabel(sessionId: string): string {
  const usage = expectedEffective(sessionId)
  if (!usage) throw new Error(`expected visible usage for ${sessionId}`)
  return `Context ${Math.round(displayedUsagePercent(usage))}%, ${formatTokenCount(
    Math.min(usage.used, usage.size)
  )} of ${formatTokenCount(usage.size)} tokens`
}

function assertRingMatchesFullEstimator(
  sessionId: string,
  expected: { estimated: boolean }
): HTMLElement {
  const button = screen.getAllByRole('button', { name: expectedRingLabel(sessionId) })[0]
  expect(button).toBeTruthy()
  if (expected.estimated) expect(button).toHaveAttribute('data-estimated', 'true')
  else expect(button).not.toHaveAttribute('data-estimated')
  return button
}

function updateSession(
  sessionId: string,
  patch: {
    messages?: ChatMessage[]
    toolCalls?: ToolCall[]
    usage?: SessionUsage | null
  }
): void {
  act(() => {
    useAcpStore.setState((state) => ({
      messages: patch.messages
        ? { ...state.messages, [sessionId]: patch.messages }
        : state.messages,
      toolCalls: patch.toolCalls
        ? { ...state.toolCalls, [sessionId]: patch.toolCalls }
        : state.toolCalls,
      sessionUsage:
        patch.usage !== undefined
          ? { ...state.sessionUsage, [sessionId]: patch.usage as SessionUsage }
          : state.sessionUsage
    }))
  })
}

function reportedUsage(overrides: Partial<SessionUsage> = {}): SessionUsage {
  return {
    used: 50_000,
    size: 200_000,
    baselineUsed: 10_000,
    updatedAt: 1,
    source: 'reported',
    ...overrides
  }
}

beforeEach(() => {
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  localStorage.clear()
  host.calls = []
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #268 real ChatInputBar incremental context usage', () => {
  it('matches the full estimator through streaming, tool completion, edits, truncation, replay and session switch', async () => {
    seedBase(
      {
        s1: [
          msg('s1-u1', 'user', '请检查这段代码', 1),
          msg('s1-a1', 'agent', '好的，我先读取文件。', 2)
        ],
        s2: [
          msg('s2-u1', 'user', '另一个会话的独立问题', 1),
          msg('s2-a1', 'agent', '另一个会话的回答，内容不一样。', 2)
        ]
      },
      {
        s1: [
          {
            toolCallId: 't1',
            title: 'read_file',
            status: 'pending',
            rawInput: { path: 'src/app.ts' }
          }
        ],
        s2: []
      }
    )
    const utils = render(composerElement('s1'))
    await waitFor(() => assertRingMatchesFullEstimator('s1', { estimated: true }))

    // Streaming tail append (immutable replacement like the store flush).
    let s1Messages = useAcpStore.getState().messages.s1!
    for (const chunk of [' 继续输出', ' more text', '\n```ts\nconst app = 1\n```']) {
      const last = s1Messages[s1Messages.length - 1]
      const lastBlock = last.blocks[last.blocks.length - 1]
      s1Messages = [
        ...s1Messages.slice(0, -1),
        {
          ...last,
          streaming: true,
          blocks: [
            ...last.blocks.slice(0, -1),
            { ...lastBlock, text: (lastBlock.text ?? '') + chunk }
          ]
        }
      ]
      updateSession('s1', { messages: s1Messages })
      assertRingMatchesFullEstimator('s1', { estimated: true })
    }

    // Tool result pending → completed.
    let s1Tools: ToolCall[] = [
      {
        ...useAcpStore.getState().toolCalls.s1![0],
        status: 'completed',
        rawOutput: 'line of output\n'.repeat(1024)
      }
    ]
    updateSession('s1', { toolCalls: s1Tools })
    assertRingMatchesFullEstimator('s1', { estimated: true })

    // Append another message and edit a middle message.
    s1Messages = [...s1Messages, msg('s1-a2', 'agent', '完成。', 3)]
    updateSession('s1', { messages: s1Messages })
    assertRingMatchesFullEstimator('s1', { estimated: true })
    s1Messages = s1Messages.map((message, index) =>
      index === 1
        ? { ...message, blocks: [{ type: 'text', text: '改写过中间消息 历史内容' }] }
        : message
    )
    updateSession('s1', { messages: s1Messages })
    assertRingMatchesFullEstimator('s1', { estimated: true })

    // Truncate the tail while keeping a real user turn.
    updateSession('s1', { messages: s1Messages.slice(0, 2) })
    assertRingMatchesFullEstimator('s1', { estimated: true })

    // History replay: brand-new message objects with the same content must not double count.
    const replayed = (useAcpStore.getState().messages.s1 ?? []).map((message) => ({
      ...message,
      blocks: message.blocks.map((block) => ({ ...block }))
    }))
    updateSession('s1', { messages: replayed })
    assertRingMatchesFullEstimator('s1', { estimated: true })
    updateSession('s1', {
      messages: replayed.map((message) => ({ ...message, blocks: [...message.blocks] }))
    })
    assertRingMatchesFullEstimator('s1', { estimated: true })

    // Swapping the session prop resets the estimator and shows s2's own totals.
    utils.rerender(composerElement('s2'))
    await waitFor(() => assertRingMatchesFullEstimator('s2', { estimated: true }))
    const s2Messages = [
      ...useAcpStore.getState().messages.s2!,
      msg('s2-a2', 'agent', '流式追加 s2 tail', 3)
    ]
    updateSession('s2', { messages: s2Messages })
    assertRingMatchesFullEstimator('s2', { estimated: true })

    // Switching back restores s1 without cross-session leakage.
    utils.rerender(composerElement('s1'))
    await waitFor(() => assertRingMatchesFullEstimator('s1', { estimated: true }))

    // Opening the details derives the breakdown on demand and matches full rules.
    const state = useAcpStore.getState()
    const effective = expectedEffective('s1')
    const expectedBreakdown = computeContextTokenBreakdown({
      usage: effective,
      messages: state.messages.s1 ?? [],
      toolCalls: state.toolCalls.s1 ?? [],
      modelId: null
    })
    fireEvent.click(assertRingMatchesFullEstimator('s1', { estimated: true }))
    const section = await screen.findByTestId('token-breakdown-section')
    expect(within(section).getByLabelText(/Token distribution, .* total/)).toBeInTheDocument()
    const activeSegments = expectedBreakdown.segments.filter((segment) => segment.tokens > 0)
    expect(section.querySelectorAll('[data-segment-arc]').length).toBe(activeSegments.length)
  })

  it('prefers real reported usage and avoids redundant full breakdown rescans on stream ticks', async () => {
    let serializations = 0
    const rawOutput = {
      toJSON: () => {
        serializations += 1
        return { output: 'tool output payload' }
      }
    }
    const tools: ToolCall[] = [
      { toolCallId: 't1', title: 'read_file', rawInput: { path: 'a.ts' }, rawOutput }
    ]
    let messages: ChatMessage[] = [
      msg('u1', 'user', '看看这个文件', 1),
      msg('a1', 'agent', '好的', 2)
    ]
    seedBase({ s1: messages, s2: [] }, { s1: tools, s2: [] })
    updateSession('s1', { usage: reportedUsage({ used: 60_000 }) })

    render(composerElement('s1'))
    await waitFor(() => assertRingMatchesFullEstimator('s1', { estimated: false }))
    // The initial cache build stringifies the changed tool call once; it is
    // reused for every later stream tick while the report is displayed.
    expect(serializations).toBe(1)

    for (let tick = 1; tick <= 5; tick += 1) {
      const last = messages[messages.length - 1]
      const lastBlock = last.blocks[0]
      messages = [
        ...messages.slice(0, -1),
        {
          ...last,
          streaming: true,
          blocks: [{ ...lastBlock, text: `${lastBlock.text ?? ''} tick ${tick}` }]
        }
      ]
      updateSession('s1', { messages })
      assertRingMatchesFullEstimator('s1', { estimated: false })
      expect(serializations).toBe(1)
    }

    // A newer real report is used directly, without touching the transcript cache.
    updateSession('s1', { usage: reportedUsage({ used: 72_000, updatedAt: 2 }) })
    assertRingMatchesFullEstimator('s1', { estimated: false })
    expect(serializations).toBe(1)

    // Opening details derives the breakdown from cached tokens — still no rescan.
    fireEvent.click(assertRingMatchesFullEstimator('s1', { estimated: false }))
    const section = await screen.findByTestId('token-breakdown-section')
    expect(section).toBeInTheDocument()
    expect(serializations).toBe(1)

    // If the report disappears, the local estimate takes over from the same
    // cache: the composer itself never re-serializes the unchanged tool call
    // (the +1 below comes from this test's full-scan expectation helper).
    const beforeFallback = serializations
    updateSession('s1', { usage: null })
    const fallbackLabel = expectedRingLabel('s1')
    expect(serializations).toBe(beforeFallback + 1)
    expect(screen.getAllByRole('button', { name: fallbackLabel })[0]).toHaveAttribute(
      'data-estimated',
      'true'
    )
    expect(serializations).toBe(beforeFallback + 1)
  })
})
