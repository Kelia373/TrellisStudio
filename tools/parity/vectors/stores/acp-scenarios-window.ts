// The ACP store's live-window / byte-budget scenarios for `acp.ts`. Each
// restates a case of `transcript-window.test.ts` or the V1.0.3 R2 history
// safety integration suite. They set `context.transcriptBudget` (the renderer's
// test-only budget override) and use records large enough to actually cross
// the budget threshold, so trimming/eviction/probe effects are observable.
import type { Scenario } from '../record'
import { chunk, ev, idle, message, S, seeded, toolCall, toolUpdate } from './acp-fixtures'

/** `count` completed messages with `chars`-long text, ids m0..mN-1 with seq. */
function history(count: number, chars = 100, streaming = 0): Record<string, unknown>[] {
  return Array.from({ length: count + streaming }, (_, index) => ({
    id: `m${index}`,
    role: index % 2 === 0 ? 'user' : 'agent',
    blocks: [{ type: 'text', text: `${'x'.repeat(chars)}-${index}` }],
    streaming: index >= count,
    timestamp: index + 1,
    seq: index + 1
  }))
}

/** A cached host payload holding the same messages/tool calls as the live window. */
function hostPayload(
  messages: Record<string, unknown>[],
  toolCalls: Record<string, unknown>[] = []
): Record<string, unknown> {
  return {
    metadata: {
      id: S,
      lastSeq: messages.length + toolCalls.length + 10,
      durableSeq: messages.length + toolCalls.length + 10,
      logEpoch: 'epoch-1'
    },
    messages: messages.map((m) => ({ ...m, streaming: false })),
    toolCalls
  }
}

/** An agent chunk that starts a message of its own. */
const fresh = (id: string) => chunk(id, { messageId: id })

/** A large agent chunk crossing the byte budget on demand. */
const bigChunk = (id: string, chars = 1800) => chunk('Z'.repeat(chars), { messageId: id })

/** `count` small tool calls with `rawInput` payloads of `chars` bytes. */
function calls(
  count: number,
  status: (index: number) => string,
  chars = 300
): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => ({
    toolCallId: `c${index}`,
    title: 'Read',
    kind: 'read',
    status: status(index),
    seq: index + 1,
    rawInput: { blob: `c${index}-${'y'.repeat(chars)}` }
  }))
}

const finished = () => 'completed'

export const windowScenarios: Scenario[] = [
  {
    name: 'live_window_trims_the_oldest_once_the_history_is_durable',
    context: {
      transcriptBudget: 5400,
      payloads: { [S]: hostPayload(history(18)) }
    },
    initial: seeded(idle, { messages: { [S]: history(18) }, activeSessionId: S }),
    steps: [bigChunk('tail')]
  },
  {
    name: 'live_window_keeps_a_streaming_tail_longer_than_the_bound',
    context: {
      transcriptBudget: 3200,
      payloads: { [S]: hostPayload(history(8, 100, 5)) }
    },
    initial: seeded(idle, {
      messages: { [S]: history(8, 100, 5) },
      activeSessionId: S
    }),
    steps: [bigChunk('tail', 1400)]
  },
  {
    name: 'live_window_never_trims_a_session_without_durable_history',
    context: { transcriptBudget: 4200, payloads: {} },
    initial: seeded(idle, { messages: { [S]: history(12) }, activeSessionId: S }),
    steps: [bigChunk('tail', 1600), fresh('b')]
  },
  {
    name: 'live_window_probes_again_after_a_failed_probe',
    context: {
      transcriptBudget: 4200,
      payloads: { [S]: { reject: 'disk gone' } }
    },
    initial: seeded(idle, { messages: { [S]: history(12) }, activeSessionId: S }),
    steps: [bigChunk('a', 1600), bigChunk('b', 1600)]
  },
  {
    name: 'live_window_probe_answered_after_the_chat_closed',
    context: {
      transcriptBudget: 4200,
      payloads: { [S]: { hold: true, release: null } }
    },
    initial: seeded(idle, { messages: { [S]: history(12) }, activeSessionId: S }),
    steps: [bigChunk('a', 1600), ev('closeSession', S), ev('releaseHeld')]
  },
  {
    name: 'live_window_failed_probe_answered_after_the_chat_closed_still_logs',
    context: {
      transcriptBudget: 4200,
      payloads: { [S]: { hold: true, release: { reject: 'disk gone' } } }
    },
    initial: seeded(idle, { messages: { [S]: history(12) }, activeSessionId: S }),
    steps: [bigChunk('a', 1600), ev('closeSession', S), ev('releaseHeld')]
  },
  {
    name: 'live_window_is_not_trimmed_during_a_replay',
    context: {
      transcriptBudget: 2200,
      payloads: { [S]: hostPayload(history(6, 100, 6)) }
    },
    initial: seeded(
      { replaying: 'streaming', ...idle },
      { messages: { [S]: history(6, 100, 6) }, activeSessionId: S }
    ),
    steps: [fresh('a')]
  },
  {
    name: 'live_window_trims_after_a_tool_event',
    context: {
      transcriptBudget: 3200,
      payloads: {
        [S]: hostPayload(history(10), [
          {
            toolCallId: 'old-read',
            kind: 'read',
            status: 'completed',
            seq: 2,
            rawInput: { blob: 'old' }
          }
        ])
      }
    },
    initial: seeded(idle, {
      messages: { [S]: history(10) },
      toolCalls: {
        [S]: [
          {
            toolCallId: 'old-read',
            kind: 'read',
            status: 'completed',
            seq: 2,
            rawInput: { blob: 'old' }
          }
        ]
      },
      activeSessionId: S
    }),
    steps: [
      toolCall(
        {
          toolCallId: 't1',
          title: 'Read',
          status: 'pending',
          seq: 9,
          rawInput: { blob: 'z'.repeat(2200) }
        },
        20
      ),
      toolUpdate({ toolCallId: 'missing', status: 'completed' }, 21)
    ]
  },
  {
    name: 'live_tool_calls_plateau_at_the_bound_keeping_in_flight_calls',
    context: {
      transcriptBudget: 5000,
      payloads: { [S]: hostPayload([], calls(14, finished, 180)) }
    },
    initial: seeded(idle, {
      toolCalls: { [S]: calls(14, (i) => (i < 2 ? 'pending' : 'completed'), 180) },
      activeSessionId: S
    }),
    steps: [
      toolCall(
        {
          toolCallId: 'n1',
          title: 'Run',
          status: 'in_progress',
          seq: 30,
          rawInput: { blob: 'n'.repeat(2500) }
        },
        120
      ),
      toolUpdate({ toolCallId: 'c3', status: 'completed', title: 'gone' }, 121)
    ]
  },
  {
    name: 'live_tool_calls_keep_a_finished_subagent_dispatch',
    context: {
      transcriptBudget: 5200,
      payloads: {
        [S]: hostPayload(
          [],
          [
            {
              toolCallId: 'd1',
              status: 'completed',
              seq: 0,
              subagent: { id: 'sub-1', title: 'Explore' }
            },
            ...calls(12, finished, 180)
          ]
        )
      }
    },
    initial: seeded(idle, {
      toolCalls: {
        [S]: [
          {
            toolCallId: 'd1',
            status: 'completed',
            seq: 0,
            subagent: { id: 'sub-1', title: 'Explore' }
          },
          ...calls(12, finished, 180)
        ]
      },
      activeSessionId: S
    }),
    steps: [
      toolCall(
        {
          toolCallId: 'n1',
          title: 'Run',
          status: 'completed',
          seq: 20,
          rawInput: { blob: 'n'.repeat(2200) }
        },
        120
      )
    ]
  },
  {
    name: 'live_tool_calls_leave_a_summary_of_a_dropped_file_change',
    context: {
      transcriptBudget: 4200,
      payloads: {
        [S]: hostPayload(
          [],
          [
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
                { type: 'diff', path: '/w/b.ts', oldText: null, newText: 'x\r\ny\n' }
              ]
            },
            {
              toolCallId: 'm1',
              kind: 'move',
              status: 'failed',
              seq: 1,
              locations: [{ path: '/w/old.ts' }, { path: '/w/new.ts' }]
            },
            {
              toolCallId: 'r1',
              kind: 'read',
              status: 'completed',
              seq: 2,
              locations: [{ path: '/w/r' }],
              rawInput: { blob: 'r' }
            },
            ...calls(8, finished, 180)
          ]
        )
      }
    },
    initial: seeded(idle, {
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
              { type: 'diff', path: '/w/b.ts', oldText: null, newText: 'x\r\ny\n' }
            ]
          },
          {
            toolCallId: 'm1',
            kind: 'move',
            status: 'failed',
            seq: 1,
            locations: [{ path: '/w/old.ts' }, { path: '/w/new.ts' }]
          },
          {
            toolCallId: 'r1',
            kind: 'read',
            status: 'completed',
            seq: 2,
            locations: [{ path: '/w/r' }],
            rawInput: { blob: 'r' }
          },
          ...calls(8, finished, 180)
        ]
      },
      activeSessionId: S
    }),
    steps: [
      toolCall(
        {
          toolCallId: 'n1',
          title: 'Run',
          status: 'completed',
          seq: 20,
          rawInput: { blob: 'n'.repeat(2000) }
        },
        120
      )
    ]
  },
  {
    name: 'live_tool_calls_over_the_bound_in_flight_keep_the_newest',
    context: {
      transcriptBudget: 4800,
      payloads: { [S]: hostPayload([], calls(10, finished, 180)) }
    },
    initial: seeded(idle, {
      toolCalls: {
        [S]: [
          ...calls(10, finished, 180),
          ...calls(2, () => 'pending', 180).map((c, i) => ({
            ...c,
            toolCallId: `p${i}`,
            seq: 100 + i
          }))
        ]
      },
      activeSessionId: S
    }),
    steps: [
      toolCall(
        {
          toolCallId: 'n1',
          title: 'Run',
          status: 'pending',
          seq: 200,
          rawInput: { blob: 'n'.repeat(1800) }
        },
        130
      )
    ]
  },
  {
    name: 'budget_cross_threshold_trims_host_confirmed_prefix',
    context: {
      transcriptBudget: 5200,
      payloads: { [S]: hostPayload(history(16)) }
    },
    initial: seeded(idle, { messages: { [S]: history(16) }, activeSessionId: S }),
    steps: [bigChunk('tail', 1800), fresh('b')]
  },
  {
    name: 'budget_live_only_never_evicts_or_probes',
    context: {
      transcriptBudget: 1500,
      historyMode: 'live_only',
      payloads: { [S]: hostPayload(history(12)) }
    },
    initial: seeded(idle, { messages: { [S]: history(12) } }),
    steps: [ev('clearSessionBackfill', S), fresh('tail')]
  },
  {
    name: 'budget_no_progress_probe_is_not_reissued_for_same_content',
    context: {
      transcriptBudget: 4200,
      payloads: {
        [S]: {
          metadata: { id: S, lastSeq: 0, durableSeq: 0, logEpoch: 'epoch-1' },
          messages: [],
          toolCalls: []
        }
      }
    },
    initial: seeded({}, { messages: { [S]: history(12) }, activeSessionId: S }),
    steps: [bigChunk('tail', 1800), ev('clearSessionBackfill', S)]
  },
  {
    name: 'budget_staggered_active_turns_read_host_once_each',
    context: {
      transcriptBudget: 6000,
      payloads: {
        s1: {
          hold: true,
          release: hostPayload(history(10, 80))
        },
        s2: {
          hold: true,
          release: hostPayload(history(10, 80))
        }
      }
    },
    initial: {
      sessions: {
        s1: {
          id: 's1',
          agentId: 'agent-1',
          cwd: '/work',
          projectId: 'p1',
          status: 'active',
          title: null,
          activeTurn: true,
          openTurnId: 'seed-turn',
          modes: null,
          models: null,
          configOptions: [],
          lastError: null,
          createdAt: 1
        },
        s2: {
          id: 's2',
          agentId: 'agent-1',
          cwd: '/work',
          projectId: 'p1',
          status: 'active',
          title: null,
          activeTurn: true,
          openTurnId: 'seed-turn',
          modes: null,
          models: null,
          configOptions: [],
          lastError: null,
          createdAt: 1
        }
      },
      messages: { s1: history(10, 80), s2: history(10, 80) },
      activeSessionId: null
    },
    steps: [
      ev('_onMessageChunk', {
        agentId: 'agent-1',
        sessionId: 's1',
        role: 'agent',
        content: { type: 'text', text: 'Z'.repeat(3200) },
        messageId: 'tail'
      }),
      ev('releaseHeld'),
      ev('releaseHeld')
    ]
  },
  {
    name: 'budget_evicts_cold_host_confirmed_session_and_hydrates_it_back',
    context: {
      transcriptBudget: 1400,
      agentReplies: [null],
      payloads: {
        s2: {
          metadata: { id: 's2', lastSeq: 12, durableSeq: 12, logEpoch: 'epoch-1' },
          messages: history(6, 120).map((m) => ({ ...m, streaming: false }))
        }
      }
    },
    initial: {
      sessions: {
        s1: {
          id: 's1',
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
        },
        s2: {
          id: 's2',
          agentId: 'agent-1',
          cwd: '/work',
          projectId: 'p7',
          status: 'closed',
          title: null,
          activeTurn: false,
          openTurnId: null,
          modes: null,
          models: null,
          configOptions: [],
          lastError: null,
          createdAt: 2
        }
      },
      messages: {
        s1: [message('s1-u', 'user', 'stay', { seq: 1 })],
        s2: history(6, 120)
      },
      activeSessionId: 's1'
    },
    steps: [
      ev('clearSessionBackfill', 's1'),
      ev('closeSession', 's1'),
      ev('setActiveSession', 's2'),
      ev('hydrateColdSession', 's2')
    ]
  }
]
