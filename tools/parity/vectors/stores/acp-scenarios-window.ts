// The ACP store's live window scenarios for `acp.ts`. Each restates a case
// of `transcript-window.test.ts` and the global byte-budget retention policy.
import type { Scenario } from '../record'
import { AGENT, chunk, ev, idle, S, seeded, toolCall, toolUpdate, watermark } from './acp-fixtures'

const DURABLE = { metadata: { id: S }, messages: [] }

function sized(id: string, role: string, seq: number, size = 500): Record<string, unknown> {
  return {
    id,
    role,
    blocks: [{ type: 'text', text: `${id} ${'x'.repeat(size)}` }],
    streaming: false,
    timestamp: seq,
    seq
  }
}

function durablePayload(
  messages: Array<Record<string, unknown>>,
  toolCalls?: Array<Record<string, unknown>>
) {
  const last = messages.reduce(
    (max, message) => Math.max(max, typeof message.seq === 'number' ? message.seq : 0),
    0
  )
  return {
    metadata: { id: S, lastSeq: last },
    messages,
    ...(toolCalls ? { toolCalls } : {})
  }
}

function sizedHistory(count: number, size = 500): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) =>
    sized(`m${index}`, index % 2 === 0 ? 'user' : 'agent', index + 1, size)
  )
}

/** Messages whose JSON escapes (`\"`, `\\`, `\n`, `\t`, `\u0001`) and UTF-8 emoji bytes dominate their footprint. */
function escapedHistory(count: number): Array<Record<string, unknown>> {
  const text = '"\\\n\t\u0001😀'.repeat(40)
  return Array.from({ length: count }, (_, index) => ({
    id: `m${index}`,
    role: index % 2 === 0 ? 'user' : 'agent',
    blocks: [{ type: 'text', text }],
    streaming: false,
    timestamp: index + 1,
    seq: index + 1
  }))
}

/** `count` finished messages, oldest first, then `streaming` streaming ones. */
function history(count: number, streaming = 0): Record<string, unknown>[] {
  return Array.from({ length: count + streaming }, (_, index) => ({
    id: `m${index}`,
    role: 'user',
    blocks: [],
    streaming: index >= count,
    timestamp: 1
  }))
}

/** An agent chunk that starts a message of its own. */
const fresh = (id: string) => chunk(id, { messageId: id })

/** `count` small tool calls, oldest first, with the status `status` gives. */
function calls(count: number, status: (index: number) => string): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    toolCallId: `c${index}`,
    status: status(index)
  }))
}

const finished = () => 'completed'

export const windowScenarios: Scenario[] = [
  {
    name: 'live_window_trims_the_oldest_once_the_history_is_durable',
    context: { payloads: { [S]: DURABLE } },
    initial: seeded({}, { messages: { [S]: history(300) } }),
    // The reader back at the live edge trims at once, without a flush.
    steps: [fresh('a'), ev('clearSessionBackfill', S), fresh('b')]
  },
  {
    name: 'live_window_keeps_a_streaming_tail_longer_than_the_bound',
    context: { payloads: { [S]: DURABLE } },
    initial: seeded({}, { messages: { [S]: history(0, 301) } }),
    steps: [fresh('a'), fresh('b')]
  },
  {
    name: 'live_window_never_trims_a_session_without_durable_history',
    initial: seeded({}, { messages: { [S]: history(300) } }),
    steps: [fresh('a'), fresh('b')]
  },
  {
    name: 'live_window_probes_again_after_a_failed_probe',
    context: { payloads: { [S]: { reject: 'disk gone' } } },
    initial: seeded({}, { messages: { [S]: history(301) } }),
    steps: [fresh('a'), fresh('b')]
  },
  {
    // A close drops the transcript while the probe is in flight: its answer
    // marks nothing and logs nothing for a session that is gone.
    name: 'live_window_probe_answered_after_the_chat_closed',
    context: { payloads: { [S]: { hold: true, release: null } }, agentReplies: [null] },
    initial: seeded({}, { messages: { [S]: history(300) } }),
    steps: [fresh('a'), ev('closeSession', S), ev('releaseHeld')]
  },
  {
    name: 'live_window_failed_probe_answered_after_the_chat_closed_still_logs',
    context: {
      payloads: { [S]: { hold: true, release: { reject: 'disk gone' } } },
      agentReplies: [null]
    },
    initial: seeded({}, { messages: { [S]: history(300) } }),
    steps: [fresh('a'), ev('closeSession', S), ev('releaseHeld')]
  },
  {
    name: 'live_window_is_not_trimmed_during_a_replay',
    context: { payloads: { [S]: DURABLE } },
    initial: seeded({ replaying: 'streaming' }, { messages: { [S]: history(301) } }),
    steps: [fresh('a')]
  },
  {
    name: 'live_window_trims_after_a_tool_event',
    context: { payloads: { [S]: DURABLE } },
    initial: seeded({}, { messages: { [S]: history(301) } }),
    steps: [
      toolCall({ toolCallId: 't1', title: 'Read', status: 'pending' }),
      toolUpdate({ toolCallId: 'missing', status: 'completed' })
    ]
  },
  {
    name: 'live_tool_calls_plateau_at_the_bound_keeping_in_flight_calls',
    initial: seeded(
      {},
      { toolCalls: { [S]: calls(500, (i) => (i < 3 ? 'pending' : 'completed')) } }
    ),
    steps: [
      toolCall({ toolCallId: 'n1', title: 'Run', status: 'in_progress' }),
      toolUpdate({ toolCallId: 'c3', status: 'completed', title: 'gone' })
    ]
  },
  {
    name: 'live_tool_calls_keep_a_finished_subagent_dispatch',
    initial: seeded(
      {},
      {
        toolCalls: {
          [S]: [
            {
              toolCallId: 'd1',
              status: 'completed',
              seq: 0,
              subagent: { id: 'sub-1', title: 'Explore' }
            },
            ...calls(500, finished)
          ]
        }
      }
    ),
    steps: [toolCall({ toolCallId: 'n1', title: 'Run', status: 'completed' })]
  },
  {
    name: 'live_tool_calls_leave_a_summary_of_a_dropped_file_change',
    initial: seeded(
      {},
      {
        toolCalls: {
          [S]: [
            {
              toolCallId: 'e1',
              kind: 'edit',
              status: 'completed',
              seq: 0,
              timestamp: 1,
              locations: [{ path: ' /w/a.ts ' }],
              rawInput: { path: '/w/a.ts' },
              content: [
                { type: 'diff', path: '/w/a.ts', oldText: 'a\nb\nc\n', newText: 'a\nB\nc\nd\n' },
                { type: 'diff', path: '/w/b.ts', oldText: null, newText: 'x\r\ny\n' },
                { type: 'diff', path: '/w/a.ts', oldText: 'p\r\nq\r\n', newText: 'p\nq\nr\n' }
              ]
            },
            {
              toolCallId: 'm1',
              kind: 'move',
              status: 'failed',
              locations: [{ path: '/w/old.ts' }, { path: '/w/new.ts' }]
            },
            {
              toolCallId: 'e2',
              kind: 'edit',
              status: 'completed',
              rawInput: { file_path: '  /w/c.ts' },
              diffStat: { added: 4, removed: 2 }
            },
            {
              toolCallId: 'e3',
              kind: 'edit',
              status: 'completed',
              content: [{ type: 'diff', path: '/w/d.ts', oldText: 'gone\n', newText: '' }]
            },
            { toolCallId: 'r1', kind: 'read', status: 'completed', locations: [{ path: '/w/r' }] },
            {
              toolCallId: 'x1',
              kind: 'delete',
              status: 'completed',
              content: [{ type: 'diff', path: '/w/x.ts', oldText: 'x\n', newText: '' }]
            },
            {
              toolCallId: 'e4',
              kind: 'edit',
              status: 'completed',
              locations: [{ path: '/w/e.ts' }],
              diffStat: { added: 1.5, removed: 0 }
            },
            ...calls(499, finished)
          ]
        }
      }
    ),
    // 507 calls: the seven above drop, and the file changes leave summaries.
    steps: [toolCall({ toolCallId: 'n1', title: 'Run', status: 'completed' })]
  },
  {
    name: 'live_tool_calls_over_the_bound_in_flight_keep_the_newest',
    initial: seeded({}, { toolCalls: { [S]: calls(500, () => 'pending') } }),
    steps: [toolCall({ toolCallId: 'n1', title: 'Run', status: 'pending' })]
  },
  {
    name: 'byte_budget_trims_confirmed_prefix_and_keeps_streaming_tail',
    context: {
      transcriptByteBudget: 4000,
      payloads: { [S]: durablePayload(sizedHistory(6)) }
    },
    initial: seeded(
      { ...idle },
      {
        activeSessionId: S,
        messages: { [S]: sizedHistory(6) }
      }
    ),
    steps: [watermark(6, sizedHistory(6)), fresh('x'.repeat(500))]
  },
  {
    name: 'byte_budget_evicts_cold_host_confirmed_session',
    context: {
      transcriptByteBudget: 1900,
      payloads: { [S]: durablePayload(sizedHistory(4, 300)) }
    },
    initial: (() => {
      const base = seeded({ ...idle, title: 'Cold', createdAt: 1 })
      const sessions = base.sessions as Record<string, Record<string, unknown>>
      return {
        ...base,
        activeSessionId: 's9',
        sessions: {
          [S]: { ...sessions[S], createdAt: 1 },
          s9: { ...sessions[S], id: 's9', title: 'View', createdAt: 2 }
        },
        messages: {
          [S]: sizedHistory(4, 300),
          s9: [sized('v0', 'user', 1, 100)]
        }
      }
    })(),
    steps: [
      watermark(4, sizedHistory(4, 300)),
      ev('_onMessageChunk', {
        agentId: AGENT,
        sessionId: 's9',
        role: 'agent',
        content: { type: 'text', text: 'y'.repeat(300) }
      })
    ]
  },
  {
    name: 'byte_budget_never_evicts_without_host_persistence',
    context: {
      transcriptByteBudget: 1500,
      hostHistory: false,
      payloads: { [S]: durablePayload(sizedHistory(4)) }
    },
    initial: seeded(
      { ...idle },
      {
        messages: { [S]: sizedHistory(4) },
        sessionIndex: [
          {
            id: S,
            agentId: AGENT,
            title: 'Local row',
            cwd: '/work',
            projectId: 'p1',
            createdAt: 1,
            lastActivityAt: 1,
            messageCount: 4,
            status: 'active'
          }
        ]
      }
    ),
    steps: [ev('clearSessionBackfill', S), fresh('x')]
  },
  {
    name: 'byte_budget_stale_cache_keeps_new_turn_and_terminal_tool',
    context: {
      transcriptByteBudget: 2800,
      payloads: { [S]: durablePayload(sizedHistory(4)) }
    },
    initial: seeded(
      { ...idle },
      {
        activeSessionId: S,
        messages: { [S]: sizedHistory(4) }
      }
    ),
    steps: [
      fresh('a'.repeat(500)),
      toolCall({
        toolCallId: 'new-tool',
        title: 'Edit',
        status: 'completed',
        rawInput: { blob: 't'.repeat(1000) }
      })
    ]
  },
  {
    name: 'byte_budget_counts_escaped_json_string_bytes',
    context: {
      transcriptByteBudget: 5200,
      payloads: { [S]: durablePayload(escapedHistory(6)) }
    },
    initial: seeded(
      { ...idle },
      {
        activeSessionId: S,
        messages: { [S]: escapedHistory(6) }
      }
    ),
    steps: [watermark(6, escapedHistory(6)), fresh('e'.repeat(400))]
  },
  {
    name: 'byte_budget_keeps_pending_approval_and_question_transcript',
    context: {
      transcriptByteBudget: 100,
      payloads: { [S]: durablePayload(sizedHistory(2)) }
    },
    initial: seeded(
      { ...idle },
      {
        messages: { [S]: sizedHistory(2) },
        pendingPermissions: {
          'perm-1': {
            requestId: 'perm-1',
            agentId: AGENT,
            sessionId: S,
            options: [],
            toolCall: null
          }
        },
        pendingQuestions: {
          'q-1': {
            questionId: 'q-1',
            agentId: AGENT,
            sessionId: S,
            question: 'q',
            options: []
          }
        }
      }
    ),
    steps: [ev('clearSessionBackfill', S)]
  }
]
