import { describe, expect, it } from 'vitest'
import type { ContentBlock, ToolCall } from '@/lib/acp-api'
import type { AgentSwitchRecord } from '@/lib/acp-history-persistence'
import { subagentToolCall } from '@/lib/test-utils/subagent'
import type { ChatMessage } from '@/stores/acp-store'
import {
  activityParentTurn,
  buildTimeline,
  consolidateThoughtGroups,
  groupTurnActivity,
  parseItemWake,
  spliceReloadMarker,
  type TimelineItem
} from './chat-timeline'

function msg(
  id: string,
  role: ChatMessage['role'],
  timestamp: number,
  seq?: number,
  text = id
): ChatMessage {
  return { id, role, blocks: [{ type: 'text', text }], streaming: false, timestamp, seq }
}

function agentBlocks(
  id: string,
  timestamp: number,
  seq: number,
  blocks: ContentBlock[],
  streaming = false
): ChatMessage {
  return { id, role: 'agent', blocks, streaming, timestamp, seq }
}

function tool(
  id: string,
  timestamp: number,
  seq?: number,
  status: ToolCall['status'] = 'completed'
): ToolCall {
  return { toolCallId: id, title: id, status, timestamp, seq }
}

function timelineItemId(i: TimelineItem): string {
  if (i.kind === 'tool') return i.tool.toolCallId
  if (i.kind === 'thought-group') return i.key
  if (i.kind === 'switch') return i.switch.id
  if (i.kind === 'worktree') return i.key
  return i.message.id
}

function sw(seq: number, fromConfigId = 'omp', toConfigId = 'claude'): AgentSwitchRecord {
  return {
    id: `switch:seq-${seq}`,
    fromConfigId,
    toConfigId,
    newSessionId: `session-${seq}-new`,
    summaryText: `Handoff ${seq}`,
    timestamp: 100 + seq,
    seq
  }
}

describe('buildTimeline', () => {
  it('interleaves text and tool calls in arrival (seq) order', () => {
    const messages = [
      msg('user', 'user', 100, 1),
      msg('a1', 'agent', 110, 2),
      msg('a2', 'agent', 130, 5)
    ]
    const tools = [tool('t1', 115, 3), tool('t2', 120, 4)]
    const order = buildTimeline(messages, tools).map(timelineItemId)
    expect(order).toEqual(['user', 'a1', 't1', 't2', 'a2'])
  })

  it('orders thinking, tools, and text strictly by seq', () => {
    const messages = [
      msg('user', 'user', 100, 1),
      msg('thought', 'thought', 110, 2),
      msg('agent', 'agent', 110, 4)
    ]
    const tools = [tool('t1', 110, 3), tool('t2', 115, 5)]
    const order = buildTimeline(messages, tools).map(timelineItemId)
    expect(order).toEqual(['user', 'thought', 't1', 'agent', 't2'])
  })

  it('keeps multiple turns in chronological order', () => {
    const messages = [
      msg('u1', 'user', 10, 1),
      msg('a1', 'agent', 20, 2),
      msg('u2', 'user', 30, 3),
      msg('a2', 'agent', 50, 5)
    ]
    const tools = [tool('t1', 40, 4)]
    const order = buildTimeline(messages, tools).map(timelineItemId)
    expect(order).toEqual(['u1', 'a1', 'u2', 't1', 'a2'])
  })

  it('sorts seqless history before seq-stamped items, by timestamp', () => {
    const messages = [msg('h1', 'user', 10), msg('h2', 'agent', 20)]
    const tools = [tool('t1', 5, 1)]
    const order = buildTimeline(messages, tools).map(timelineItemId)
    expect(order).toEqual(['h1', 'h2', 't1'])
  })

  it('skips restored file-change summaries (no timeline cards)', () => {
    const messages = [msg('u1', 'user', 10, 1), msg('a1', 'agent', 30, 4)]
    const restored: ToolCall = {
      toolCallId: 'r1',
      kind: 'edit',
      status: 'completed',
      locations: [{ path: 'src/a.ts' }],
      diffStat: { added: 3, removed: 1 },
      seq: 2,
      timestamp: 20,
      restoredSummary: true
    }
    const tools = [restored, tool('t1', 25, 3)]
    const order = buildTimeline(messages, tools).map(timelineItemId)
    expect(order).toEqual(['u1', 't1', 'a1'])
  })

  it('renders a restored transcript identically with or without summaries', () => {
    const messages = [msg('u1', 'user', 10, 1), msg('a1', 'agent', 30, 3)]
    const summaries: ToolCall[] = [
      { toolCallId: 's1', kind: 'edit', seq: 2, timestamp: 20, restoredSummary: true },
      { toolCallId: 's2', kind: 'delete', seq: 5, timestamp: 50, restoredSummary: true }
    ]
    expect(buildTimeline(messages, summaries)).toEqual(buildTimeline(messages, []))
  })

  it('omits plan tool calls and does not treat a plan fence as reply text', () => {
    const fence = '```termul-plan\n[{"content":"Ship it","status":"completed"}]\n```'
    const messages = [
      msg('u1', 'user', 10, 1, 'do the work'),
      agentBlocks('a1', 30, 4, [
        { type: 'text', text: 'Done.\n' },
        { type: 'text', text: fence }
      ])
    ]
    const tools: ToolCall[] = [
      { toolCallId: 'plan-1', title: 'TodoWrite', status: 'completed', seq: 2, timestamp: 20 },
      {
        toolCallId: 'read-1',
        title: 'Read',
        kind: 'read',
        status: 'completed',
        seq: 3,
        timestamp: 25
      }
    ]
    const items = buildTimeline(messages, tools)
    expect(items.map(timelineItemId)).toEqual(['u1', 'read-1', 'a1'])
    const grouped = groupTurnActivity(items, false)
    const reply = grouped.find((item) => item.kind === 'message' && item.message.id === 'a1')
    expect(reply?.kind === 'message' ? reply.turnText : '').toContain('Done.')
    expect(reply?.kind === 'message' ? reply.turnText : '').not.toContain('termul-plan')
    expect(reply?.kind === 'message' ? reply.turnText : '').not.toContain('Ship it')
  })

  it('drops a historical message that is only a plan fence', () => {
    const fence = '```termul-plan\n[{"content":"Only the plan","status":"pending"}]\n```'
    const items = buildTimeline(
      [msg('u1', 'user', 10, 1, 'go'), agentBlocks('a1', 20, 3, [{ type: 'text', text: fence }])],
      [{ toolCallId: 'p1', planTool: true, status: 'completed', seq: 2, timestamp: 15 }]
    )
    const grouped = groupTurnActivity(items, false)
    expect(grouped.some((item) => item.kind === 'message' && item.message.id === 'a1')).toBe(false)
    expect(grouped.some((item) => item.kind === 'tool')).toBe(false)
  })

  it('keeps a tool call whose restoredSummary flag is not strictly true', () => {
    const tools = [{ ...tool('t1', 10, 1), restoredSummary: false }]
    expect(buildTimeline([], tools).map(timelineItemId)).toEqual(['t1'])
  })

  it('returns an empty timeline when there is nothing', () => {
    expect(buildTimeline([], [])).toEqual([])
  })

  it('hides subagent tool calls whose dispatch card is listed', () => {
    const tools = [
      tool('dispatch', 10, 1),
      { ...tool('child', 11, 2), parentToolCallId: 'dispatch' },
      { ...tool('orphan', 12, 3), parentToolCallId: 'trimmed-dispatch' },
      tool('main', 13, 4)
    ]
    expect(buildTimeline([], tools).map(timelineItemId)).toEqual(['dispatch', 'orphan', 'main'])
  })
})

describe('consolidateThoughtGroups', () => {
  it('merges consecutive thoughts into one group', () => {
    const items = buildTimeline(
      [
        msg('user', 'user', 100, 1),
        msg('t1', 'thought', 110, 2),
        msg('t2', 'thought', 115, 3),
        msg('agent', 'agent', 120, 4)
      ],
      []
    )
    const consolidated = consolidateThoughtGroups(items)
    expect(consolidated.map((i) => i.kind)).toEqual(['message', 'thought-group', 'message'])
    const group = consolidated[1]
    expect(group.kind).toBe('thought-group')
    if (group.kind === 'thought-group') {
      expect(group.messages.map((m) => m.id)).toEqual(['t1', 't2'])
      expect(group.key).toBe('t1')
    }
  })

  it('splits thoughts separated by tools into distinct groups', () => {
    const items = buildTimeline(
      [msg('user', 'user', 100, 1), msg('t1', 'thought', 110, 2), msg('agent', 'agent', 130, 4)],
      [tool('tc', 120, 3)]
    )
    const consolidated = consolidateThoughtGroups(items)
    expect(consolidated.map((i) => i.kind)).toEqual(['message', 'thought-group', 'tool', 'message'])
  })

  it('passes non-thought items through unchanged', () => {
    const items = buildTimeline([msg('user', 'user', 100, 1), msg('a1', 'agent', 110, 2)], [])
    expect(consolidateThoughtGroups(items)).toEqual(items)
  })
})

describe('groupTurnActivity', () => {
  it('keeps an activity key stable when older history prepends its user prompt', () => {
    const tailOnly = groupTurnActivity(
      buildTimeline([msg('live-agent', 'agent', 200, 2, 'Answer')], [tool('read', 210, 3)]),
      false
    )
    const withPrompt = groupTurnActivity(
      buildTimeline(
        [
          msg('older-user', 'user', 100, 1, 'Question'),
          msg('live-agent', 'agent', 200, 2, 'Answer')
        ],
        [tool('read', 210, 3)]
      ),
      false
    )
    const tailActivity = tailOnly.find((item) => item.kind === 'activity')
    const fullActivity = withPrompt.find((item) => item.kind === 'activity')
    expect(tailActivity?.key).toBe('activity:live-agent')
    expect(fullActivity?.key).toBe(tailActivity?.key)
  })

  it('groups each user turn and leaves the final substantive reply outside activity', () => {
    const items = consolidateThoughtGroups(
      buildTimeline(
        [
          msg('u1', 'user', 1_000, 1),
          msg('thought', 'thought', 1_200, 2),
          msg('narration', 'agent', 1_500, 3, 'Checking files'),
          msg('final', 'agent', 4_200, 5, 'Final answer'),
          msg('u2', 'user', 5_000, 6),
          msg('final-2', 'agent', 6_000, 7, 'Second answer')
        ],
        [tool('read', 2_000, 4)]
      )
    )

    const grouped = groupTurnActivity(items, false)
    expect(grouped.map((item) => item.kind)).toEqual([
      'message',
      'activity',
      'message',
      'message',
      'message'
    ])
    const activity = grouped[1]
    expect(activity.kind).toBe('activity')
    if (activity.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['thought', 'narration', 'read'])
      expect(activity.durationMs).toBe(3_200)
    }
    const final = grouped[2]
    expect(final.kind).toBe('message')
    if (final.kind === 'message') {
      expect(final.message.id).toBe('final')
      expect(final.turnText).toBe('Checking files\n\nFinal answer')
    }
  })

  it('moves narration into activity when a later tool means it is not final', () => {
    const items = buildTimeline(
      [msg('user', 'user', 100, 1), msg('narration', 'agent', 110, 2, 'Trying this')],
      [tool('failed', 120, 3, 'failed')]
    )
    const grouped = groupTurnActivity(items, false)
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'activity'])
    const activity = grouped[1]
    expect(activity.kind).toBe('activity')
    if (activity.kind === 'activity') {
      expect(activity.attentionRequired).toBe(true)
      expect(activity.hasFinalResponse).toBe(false)
      expect(activity.items.map(timelineItemId)).toEqual(['narration', 'failed'])
    }
  })

  it('does not flag a turn whose background subagent is still running', () => {
    const items = buildTimeline(
      [msg('user', 'user', 100, 1), msg('final', 'agent', 130, 4, 'Waiting for them')],
      [
        subagentToolCall(
          { background: true },
          { toolCallId: 'bg', status: 'in_progress', timestamp: 120, seq: 3 }
        )
      ]
    )
    const activity = groupTurnActivity(items, false).find((item) => item.kind === 'activity')
    expect(activity?.kind === 'activity' && activity.attentionRequired).toBe(false)
  })

  it('keeps every media-bearing reply visible when later text and an empty tail arrive', () => {
    const items = buildTimeline(
      [
        msg('user', 'user', 100, 1),
        agentBlocks('attachment-only', 110, 2, [
          { type: 'resource_link', uri: 'file:///tmp/report.pdf', name: 'report.pdf' }
        ]),
        msg('narration', 'agent', 120, 3, 'Preparing the summary'),
        agentBlocks('image-and-caption', 130, 4, [
          { type: 'image', data: 'base64-image', mimeType: 'image/png' },
          { type: 'text', text: 'Chart preview' }
        ]),
        msg('final', 'agent', 150, 6, 'Final answer'),
        msg('empty-tail', 'agent', 160, 7, '   ')
      ],
      [tool('read', 140, 5)]
    )

    const grouped = groupTurnActivity(items, false)
    expect(grouped.map((item) => item.kind)).toEqual([
      'message',
      'activity',
      'message',
      'message',
      'message'
    ])
    const activity = grouped[1]
    expect(activity.kind).toBe('activity')
    if (activity.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['narration', 'read'])
      expect(activity.hasFinalResponse).toBe(true)
    }
    expect(
      grouped
        .filter((item) => item.kind === 'message' && item.message.role === 'agent')
        .map((item) => (item.kind === 'message' ? item.message.id : ''))
    ).toEqual(['attachment-only', 'image-and-caption', 'final'])
    expect(grouped.some((item) => item.key === 'empty-tail')).toBe(false)
  })

  it('keeps the last substantive text visible when a media-only response follows it', () => {
    const items = buildTimeline(
      [
        msg('user', 'user', 100, 1),
        msg('final-text', 'agent', 120, 2, 'Final answer'),
        agentBlocks('attachment-tail', 130, 3, [
          { type: 'resource_link', uri: 'file:///tmp/report.pdf', name: 'report.pdf' }
        ])
      ],
      []
    )

    const grouped = groupTurnActivity(items, false)
    expect(
      grouped
        .filter((item) => item.kind === 'message' && item.message.role === 'agent')
        .map((item) => (item.kind === 'message' ? item.message.id : ''))
    ).toEqual(['final-text', 'attachment-tail'])

    const finalTextItem = grouped.find(
      (item) => item.kind === 'message' && item.message.id === 'final-text'
    )
    expect(finalTextItem?.kind).toBe('message')
    if (finalTextItem?.kind === 'message') {
      expect(finalTextItem.isTurnTail).toBe(true)
      expect(finalTextItem.turnText).toBe('Final answer')
    }
    const attachmentItem = grouped.find(
      (item) => item.kind === 'message' && item.message.id === 'attachment-tail'
    )
    expect(attachmentItem?.kind).toBe('message')
    if (attachmentItem?.kind === 'message') {
      expect(attachmentItem.isTurnTail).toBe(false)
      expect(attachmentItem.turnText).toBeUndefined()
    }
  })

  it('lifts a live trailing response out of activity until a later tool folds it back', () => {
    const liveResponse = msg('live-response', 'agent', 120, 2, 'Readable live answer')
    liveResponse.streaming = true
    const beforeTool = groupTurnActivity(
      buildTimeline([msg('user', 'user', 100, 1), liveResponse], []),
      true
    )
    const afterTool = groupTurnActivity(
      buildTimeline([msg('user', 'user', 100, 1), liveResponse], [tool('read', 130, 3)]),
      true
    )

    // While the trailing substantive response is streaming, it renders outside
    // the activity collapsible as a top-level visible response.
    expect(beforeTool.map((item) => item.kind)).toEqual(['message', 'activity', 'message'])
    expect(beforeTool.map((item) => item.key)).toEqual([
      'user',
      'activity:live-response',
      'live-response'
    ])
    const beforeActivity = beforeTool[1]
    expect(beforeActivity?.kind).toBe('activity')
    if (beforeActivity?.kind === 'activity') {
      expect(beforeActivity.items).toEqual([])
    }

    // A later tool makes the prior text a mid-turn narration: it folds back
    // into the same activity group without remounting it.
    expect(afterTool.map((item) => item.key)).toEqual(['user', 'activity:live-response'])
    const afterActivity = afterTool[1]
    expect(afterActivity?.kind).toBe('activity')
    if (afterActivity?.kind === 'activity') {
      expect(afterActivity.items.map(timelineItemId)).toEqual(['live-response', 'read'])
    }
  })

  it('keeps the empty streaming live tail inside the activity, not outside', () => {
    const emptyStreaming = msg('empty-tail', 'agent', 120, 2, '')
    emptyStreaming.streaming = true
    const grouped = groupTurnActivity(
      buildTimeline([msg('user', 'user', 100, 1), emptyStreaming], []),
      true
    )
    // The pre-text streaming tail stays inside the activity (not a top-level
    // row) so the caret renders inside the open collapsible while the turn is
    // live.
    expect(grouped.map((item) => item.key)).toEqual(['user', 'activity:empty-tail'])
    const activity = grouped[1]
    expect(activity?.kind).toBe('activity')
    if (activity?.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['empty-tail'])
    }
  })

  it('drops a residual empty streaming tail once the turn is inactive', () => {
    const emptyStreaming = msg('empty-tail', 'agent', 120, 2, '')
    emptyStreaming.streaming = true
    const grouped = groupTurnActivity(
      buildTimeline([msg('user', 'user', 100, 1), emptyStreaming], []),
      false
    )
    // A settled turn must not keep a blank streaming bubble or a live-looking
    // activity fold just because a stale `streaming` flag survived a close or
    // snapshot sync.
    expect(grouped.map((item) => item.key)).toEqual(['user'])
    expect(grouped.some((item) => item.kind === 'activity')).toBe(false)
  })

  it('drops a non-trailing empty streaming message instead of rendering a blank bubble', () => {
    const whitespaceStreaming = msg('ws-tail', 'agent', 120, 2, '   ')
    whitespaceStreaming.streaming = true
    const grouped = groupTurnActivity(
      buildTimeline(
        [msg('user', 'user', 100, 1), whitespaceStreaming, msg('final', 'agent', 140, 4, 'Done')],
        [tool('read', 130, 3)]
      ),
      true
    )
    // A non-trailing empty/whitespace streaming message is dropped entirely
    // (no blank bubble); only the trailing live tail is kept for the caret.
    expect(grouped.some((item) => item.key === 'ws-tail')).toBe(false)
    const activity = grouped.find((item) => item.kind === 'activity')
    expect(activity?.kind).toBe('activity')
    if (activity?.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['read'])
    }
    // The trailing substantive streaming reply already renders as a visible response.
    expect(grouped.some((item) => item.kind === 'message' && item.message.id === 'final')).toBe(
      true
    )
  })

  it('keeps an active empty turn represented and omits duration without timestamps', () => {
    const source = buildTimeline([msg('user', 'user', 0, 1)], [])
    const grouped = groupTurnActivity(source, true)
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'activity'])
    const activity = grouped[1]
    expect(activity.kind).toBe('activity')
    if (activity.kind === 'activity') {
      expect(activity.active).toBe(true)
      expect(activity.durationMs).toBeNull()
    }
  })
})

describe('buildTimeline with switches (CAP-2)', () => {
  it('merges switch markers into the timeline at their seq position', () => {
    const messages = [
      msg('u1', 'user', 100, 1),
      msg('a1', 'agent', 110, 2),
      msg('a2', 'agent', 130, 4)
    ]
    const switches = [sw(3)]
    const order = buildTimeline(messages, [], switches).map(timelineItemId)
    expect(order).toEqual(['u1', 'a1', 'switch:seq-3', 'a2'])
  })

  it('keeps the switch key stable across rebuilds (remount-safe collapse state)', () => {
    const messages = [msg('u1', 'user', 100, 1)]
    const first = buildTimeline(messages, [], [sw(5)])
    const second = buildTimeline(messages, [], [sw(5)])
    expect(first.map(timelineItemId)).toEqual(second.map(timelineItemId))
    expect(first[1]).toEqual(second[1])
  })

  it('orders a switch among tools and messages strictly by seq', () => {
    const messages = [
      msg('u1', 'user', 100, 1),
      msg('a1', 'agent', 110, 3),
      msg('a2', 'agent', 130, 6)
    ]
    const tools = [tool('t1', 115, 4)]
    const switches = [sw(2), sw(5)]
    const order = buildTimeline(messages, tools, switches).map(timelineItemId)
    expect(order).toEqual(['u1', 'switch:seq-2', 'a1', 't1', 'switch:seq-5', 'a2'])
  })

  it('defaults to no switches (backward-compatible two-arg call)', () => {
    const messages = [msg('u1', 'user', 100, 1), msg('a1', 'agent', 110, 2)]
    expect(buildTimeline(messages, []).map(timelineItemId)).toEqual(['u1', 'a1'])
  })

  it('carries the full switch record on the timeline item', () => {
    const marker = sw(7, 'omp', 'claude')
    const items = buildTimeline([msg('u1', 'user', 100, 1)], [], [marker])
    const switchItem = items[1]
    expect(switchItem?.kind).toBe('switch')
    if (switchItem?.kind === 'switch') {
      expect(switchItem.switch).toBe(marker)
      expect(switchItem.key).toBe('switch:seq-7')
    }
  })
})

function worktree(progressId = 'wt-1'): TimelineItem {
  return { kind: 'worktree', key: `worktree:${progressId}`, progressId }
}

describe('groupTurnActivity with worktree rows', () => {
  it('emits the worktree row TOP-LEVEL after the first user message — before agent activity', () => {
    const items: TimelineItem[] = [
      ...buildTimeline([msg('u1', 'user', 100, 1)], []),
      worktree(),
      ...buildTimeline([msg('a1', 'agent', 110, 2, 'Working')], [tool('read', 120, 3)])
    ]
    const grouped = groupTurnActivity(items, true)
    // user message → worktree row → live Working… activity (the launch order).
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'worktree', 'activity'])
    const row = grouped[1]
    expect(row?.kind).toBe('worktree')
    if (row?.kind === 'worktree') {
      expect(row.progressId).toBe('wt-1')
      expect(row.key).toBe('worktree:wt-1')
    }
    const activity = grouped[2]
    expect(activity?.kind).toBe('activity')
    if (activity?.kind === 'activity') {
      expect(activity.active).toBe(true)
      expect(activity.items.map(timelineItemId)).toEqual(['a1', 'read'])
    }
  })

  it('flushes the open turn before the row — it never lands inside the activity bucket', () => {
    const items: TimelineItem[] = [
      ...buildTimeline(
        [msg('u1', 'user', 100, 1), msg('narration', 'agent', 110, 2, 'Working')],
        [tool('read', 115, 3)]
      ),
      worktree(),
      ...buildTimeline([msg('a2', 'agent', 140, 4, 'After')], [])
    ]
    const grouped = groupTurnActivity(items, false)
    // The row closes the prior turn (activity emitted before it) and sits
    // top-level; post-row replies group into a fresh turn.
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'activity', 'worktree', 'message'])
    const activity = grouped[1]
    expect(activity?.kind).toBe('activity')
    if (activity?.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['narration', 'read'])
    }
    expect(grouped[2]?.kind).toBe('worktree')
    const reply = grouped[3]
    expect(reply?.kind).toBe('message')
    if (reply?.kind === 'message') expect(reply.message.id).toBe('a2')
  })

  it('renders the row at index 0 when no user message exists (restart without prompt)', () => {
    const items: TimelineItem[] = [
      worktree(),
      ...buildTimeline([msg('a1', 'agent', 110, 2, 'Working')], [])
    ]
    const grouped = groupTurnActivity(items, true)
    // The empty-turn flush is a no-op; the row stays first, the trailing text
    // renders as a visible response, and live activity follows it.
    expect(grouped.map((item) => item.kind)).toEqual(['worktree', 'activity', 'message'])
    const liveActivity = grouped[1]
    expect(liveActivity?.kind).toBe('activity')
    if (liveActivity?.kind === 'activity') expect(liveActivity.active).toBe(true)
  })

  it('keeps the row outside the activity even on a completed turn', () => {
    const items: TimelineItem[] = [
      ...buildTimeline([msg('u1', 'user', 100, 1)], []),
      worktree(),
      ...buildTimeline(
        [msg('a1', 'agent', 110, 2, 'Working'), msg('final', 'agent', 140, 4, 'Done')],
        [tool('read', 120, 3)]
      )
    ]
    const grouped = groupTurnActivity(items, false)
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'worktree', 'activity', 'message'])
    const activity = grouped[2]
    expect(activity?.kind).toBe('activity')
    if (activity?.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['a1', 'read'])
    }
  })
})

describe('groupTurnActivity with switches (CAP-2)', () => {
  it('emits the switch TOP-LEVEL — never inside a turn-activity bucket', () => {
    const items = buildTimeline(
      [
        msg('u1', 'user', 100, 1),
        msg('narration', 'agent', 110, 2, 'Working'),
        msg('final', 'agent', 130, 4, 'Answer')
      ],
      [tool('read', 120, 3)],
      [sw(5)]
    )
    const grouped = groupTurnActivity(items, false)
    // The switch flushes the turn and renders as its own row after it.
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'activity', 'message', 'switch'])
    const switchRow = grouped[3]
    expect(switchRow?.kind).toBe('switch')
    if (switchRow?.kind === 'switch') {
      expect(switchRow.switch.id).toBe('switch:seq-5')
    }
  })

  it('keeps a live-turn switch top-level while the turn is active', () => {
    // A single live narration (no tools) renders as a plain message; the
    // switch still emits top-level and is never folded into any bucket.
    const items = buildTimeline(
      [msg('u1', 'user', 100, 1), msg('narration', 'agent', 110, 2, 'Working')],
      [],
      [sw(3)]
    )
    const grouped = groupTurnActivity(items, true)
    // The active new-agent turn (no content yet) emits a live activity row —
    // the "Working…" indicator survives a terminal switch.
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'message', 'switch', 'activity'])
    const liveActivity = grouped[3]
    expect(liveActivity?.kind).toBe('activity')
    if (liveActivity?.kind === 'activity') expect(liveActivity.active).toBe(true)
  })

  it('a mid-turn switch with tools flushes the activity bucket before it', () => {
    // With an intervening tool, the pre-switch narration groups into an
    // activity bucket; the switch still emits top-level after it.
    const items = buildTimeline(
      [msg('u1', 'user', 100, 1), msg('narration', 'agent', 110, 2, 'Working')],
      [tool('read', 115, 3)],
      [sw(4)]
    )
    const grouped = groupTurnActivity(items, true)
    // Trailing live activity row (CodeRabbit fix: the "Working…" indicator
    // survives a terminal switch).
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'activity', 'switch', 'activity'])
    const activity = grouped[1]
    expect(activity?.kind).toBe('activity')
    if (activity?.kind === 'activity') {
      expect(activity.items.map(timelineItemId)).toEqual(['narration', 'read'])
    }
  })

  it('groups post-switch agent content into a fresh turn', () => {
    const items = buildTimeline(
      [
        msg('u1', 'user', 100, 1),
        msg('old-agent', 'agent', 110, 2, 'Old reply'),
        msg('new-agent', 'agent', 140, 4, 'New reply')
      ],
      [],
      [sw(3)]
    )
    const grouped = groupTurnActivity(items, false)
    // A single agent reply per segment renders as plain messages; the switch
    // splits them — old content before, new content after (fresh grouping).
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'message', 'switch', 'message'])
    expect(grouped.some((item) => item.kind === 'switch')).toBe(true)
  })
})

describe('spliceReloadMarker', () => {
  const kinds = (items: TimelineItem[]) =>
    items.map((i) => (i.kind === 'reload' ? 'RELOAD' : timelineItemId(i)))

  it('goes after the anchor message while it is in the window', () => {
    const items = buildTimeline([msg('u1', 'user', 1, 1), msg('a1', 'agent', 2, 2)], [])
    spliceReloadMarker(items, { afterMessageId: 'u1', afterSeq: 1, reloadedAt: 1 }, 'r')
    expect(kinds(items)).toEqual(['u1', 'RELOAD', 'a1'])
  })

  it('stays above later messages after the window trims its anchor', () => {
    // m1 (the anchor) was trimmed; m2 is pre-reload, m3/t3 arrived later.
    const items = buildTimeline(
      [msg('m2', 'agent', 20, 2), msg('m3', 'user', 40, 4)],
      [tool('t3', 50, 5)]
    )
    spliceReloadMarker(items, { afterMessageId: 'm1', afterSeq: 3, reloadedAt: 30 }, 'r')
    expect(kinds(items)).toEqual(['m2', 'RELOAD', 'm3', 't3'])
  })

  it('hides the divider when every item in the window is newer than the reload', () => {
    const items = buildTimeline([msg('m5', 'user', 50, 5), msg('m6', 'agent', 60, 6)], [])
    spliceReloadMarker(items, { afterMessageId: 'm1', afterSeq: 3, reloadedAt: 30 }, 'r')
    expect(kinds(items)).toEqual(['m5', 'm6'])
  })

  it('goes at the end when nothing arrived after the reload', () => {
    const items = buildTimeline([msg('m2', 'agent', 20, 2)], [])
    spliceReloadMarker(items, { afterMessageId: 'gone', afterSeq: 2, reloadedAt: 30 }, 'r')
    expect(kinds(items)).toEqual(['m2', 'RELOAD'])
  })

  it('sits at the start of a chat that was empty at the reload', () => {
    const items = buildTimeline([msg('u1', 'user', 40, 1), msg('a1', 'agent', 50, 2)], [])
    spliceReloadMarker(items, { afterMessageId: null, afterSeq: null, reloadedAt: 30 }, 'r')
    expect(kinds(items)).toEqual(['RELOAD', 'u1', 'a1'])
  })

  it('falls back to timestamps for items without a seq', () => {
    const items = buildTimeline([msg('h1', 'agent', 20), msg('h2', 'user', 40)], [])
    spliceReloadMarker(items, { afterMessageId: 'gone', afterSeq: null, reloadedAt: 30 }, 'r')
    expect(kinds(items)).toEqual(['h1', 'RELOAD', 'h2'])
  })
})

describe('activityParentTurn', () => {
  const turns = (active: boolean, messages: ChatMessage[]) => {
    const grouped = groupTurnActivity(
      buildTimeline(messages, [tool('first', 2_000, 2), tool('second', 5_000, 5)]),
      active
    )
    return grouped.flatMap((item) =>
      item.kind === 'activity' ? [activityParentTurn(grouped, item)] : []
    )
  }
  const firstTurn = [msg('u1', 'user', 1_000, 1), msg('a1', 'agent', 3_000, 3)]

  it('marks the running turn active and the turns before it superseded', () => {
    expect(turns(true, [...firstTurn, msg('u2', 'user', 4_000, 4)])).toEqual([
      'superseded',
      'active'
    ])
  })

  it('marks the latest turn ended once it stops', () => {
    expect(
      turns(false, [...firstTurn, msg('u2', 'user', 4_000, 4), msg('a2', 'agent', 6_000, 6)])
    ).toEqual(['superseded', 'ended'])
  })

  it('supersedes every turn once a newer user message follows them', () => {
    expect(
      turns(false, [
        ...firstTurn,
        msg('u2', 'user', 4_000, 4),
        msg('a2', 'agent', 6_000, 6),
        msg('u3', 'user', 7_000, 7)
      ])
    ).toEqual(['superseded', 'superseded'])
  })
})

describe('groupTurnActivity bot status rows', () => {
  it('lifts bot_send/bot_memory/bot_item out of the fold into their own row', () => {
    const botTools: ToolCall[] = [
      {
        toolCallId: 'send-1',
        title: 'mcp__troupe__bot_send',
        status: 'completed',
        rawInput: { to_bot_slug: 'writer', msg_type: 'handoff', subject: 'Task' },
        timestamp: 2_000,
        seq: 2
      },
      {
        toolCallId: 'mem-1',
        title: 'bot_memory_save',
        status: 'completed',
        rawInput: { fact: 'Remember this' },
        timestamp: 2_500,
        seq: 3
      },
      {
        toolCallId: 'item-1',
        title: 'bot_item_set',
        status: 'completed',
        rawInput: { id: '154', status: 'waiting' },
        timestamp: 3_000,
        seq: 4
      }
    ]
    const messages = [msg('u1', 'user', 1_000, 1), msg('a1', 'agent', 4_000, 5, 'Final answer')]
    const grouped = groupTurnActivity(buildTimeline(messages, botTools), false)
    expect(grouped.map((item) => item.kind)).toEqual(['message', 'bot-status', 'message'])

    // Every tool was lifted to bot-status, so no clickable-but-empty activity
    // disclosure is emitted.
    const activity = grouped.find((item) => item.kind === 'activity')
    expect(activity).toBeUndefined()
    const status = grouped.find((item) => item.kind === 'bot-status')
    expect(
      status?.kind === 'bot-status' ? status.tools.map((tool) => tool.toolCallId) : []
    ).toEqual(['send-1', 'mem-1', 'item-1'])
  })

  it('keeps model thoughts and ordinary tools in the fold when bot tools are lifted', () => {
    const botTools: ToolCall[] = [
      {
        toolCallId: 'item-1',
        title: 'bot_item_set',
        status: 'completed',
        rawInput: { id: '154', status: 'waiting' },
        timestamp: 2_200,
        seq: 3
      }
    ]
    const ordinary: ToolCall[] = [
      {
        toolCallId: 'read-1',
        title: 'read_file',
        status: 'completed',
        rawInput: { path: 'src/a.ts' },
        timestamp: 2_300,
        seq: 4
      }
    ]
    const messages = [
      msg('u1', 'user', 1_000, 1),
      msg('t1', 'thought', 1_500, 2),
      msg('a1', 'agent', 4_000, 5, 'Final answer')
    ]
    const grouped = groupTurnActivity(
      consolidateThoughtGroups(buildTimeline(messages, [...botTools, ...ordinary])),
      false
    )
    expect(grouped.map((item) => item.kind)).toEqual([
      'message',
      'activity',
      'bot-status',
      'message'
    ])
    const activity = grouped.find((item) => item.kind === 'activity')
    expect(
      activity?.kind === 'activity'
        ? activity.items.map((item) => (item.kind === 'tool' ? item.tool.toolCallId : item.key))
        : []
    ).toEqual(['t1', 'read-1'])
  })

  it('keeps the streaming reply below bot-status and does not move it when the turn completes', () => {
    const addItem: ToolCall = {
      toolCallId: 'add-14',
      title: 'bot_item_add',
      status: 'completed',
      rawInput: { title: 'Ship release' },
      rawOutput: { id: '14', number: 14, title: 'Ship release', status: 'planned' },
      timestamp: 1_100,
      seq: 2
    }
    const streamingReply = msg('reply-14', 'agent', 1_200, 3, 'I created item #14.')
    streamingReply.streaming = true
    const messages = [msg('u1', 'user', 1_000, 1), streamingReply]
    const items = buildTimeline(messages, [addItem])

    const live = groupTurnActivity(items, true)
    expect(live.map((item) => item.kind)).toEqual(['message', 'bot-status', 'message'])
    const liveStatusIndex = live.findIndex((item) => item.kind === 'bot-status')
    const liveReplyIndex = live.findIndex(
      (item) => item.kind === 'message' && item.message.id === 'reply-14'
    )
    expect(liveStatusIndex).toBeGreaterThanOrEqual(0)
    expect(liveReplyIndex).toBeGreaterThan(liveStatusIndex)
    const liveStatus = live[liveStatusIndex]
    expect(
      liveStatus?.kind === 'bot-status' ? liveStatus.tools.map((tool) => tool.toolCallId) : []
    ).toEqual(['add-14'])
    const liveActivity = live.find((item) => item.kind === 'activity')
    expect(liveActivity).toBeUndefined()

    streamingReply.streaming = false
    const completedItems = buildTimeline(messages, [addItem])
    const completed = groupTurnActivity(completedItems, false)
    expect(completed.map((item) => item.kind)).toEqual(live.map((item) => item.kind))
    expect(completed.map((item) => item.key)).toEqual(live.map((item) => item.key))
    const completedStatusIndex = completed.findIndex((item) => item.kind === 'bot-status')
    const completedReplyIndex = completed.findIndex(
      (item) => item.kind === 'message' && item.message.id === 'reply-14'
    )
    expect(completedStatusIndex).toBe(liveStatusIndex)
    expect(completedReplyIndex).toBe(liveReplyIndex)
  })

  it('deduplicates a bot_send rendered twice by toolCallId or parsed mailId', () => {
    const antigravityInput = {
      ServerName: 'troupe',
      ToolName: 'bot_send',
      Arguments: {
        to: 'writer',
        type: 'question',
        subject: 'Check build',
        body: 'Please check'
      }
    }
    const first: ToolCall = {
      toolCallId: 'ag-send-1',
      title: 'call_mcp_tool',
      status: 'completed',
      rawInput: antigravityInput,
      rawOutput: { mail_id: 'mail-1', thread_id: 'thread-1', status: 'queued' },
      timestamp: 2_000,
      seq: 2
    }
    const duplicateSameId: ToolCall = { ...first, timestamp: 2_001, seq: 3 }
    const duplicateSameMail: ToolCall = {
      ...first,
      toolCallId: 'ag-send-2',
      timestamp: 2_002,
      seq: 4
    }
    const messages = [msg('u1', 'user', 1_000, 1), msg('a1', 'agent', 3_000, 5, 'Final')]
    const items = buildTimeline(messages, [first, duplicateSameId, duplicateSameMail])
    expect(items.filter((item) => item.kind === 'tool')).toHaveLength(1)

    const grouped = groupTurnActivity(buildTimeline(messages, [first, duplicateSameMail]), false)
    const status = grouped.find((item) => item.kind === 'bot-status')
    expect(
      status?.kind === 'bot-status' ? status.tools.map((tool) => tool.toolCallId) : []
    ).toEqual(['ag-send-1'])
  })

  it('keeps ordinary tools in the fold and omits the status section when no bot tool ran', () => {
    const grouped = groupTurnActivity(
      buildTimeline(
        [msg('u1', 'user', 1_000, 1), msg('a1', 'agent', 2_000, 3)],
        [tool('read-1', 1_500, 2)]
      ),
      false
    )
    expect(grouped.some((item) => item.kind === 'bot-status')).toBe(false)
    const activity = grouped.find((item) => item.kind === 'activity')
    expect(activity?.kind === 'activity' ? activity.items.map((item) => item.key) : []).toEqual([
      'read-1'
    ])
  })
})

describe('item wake capsules and placeholder dedupe', () => {
  it('parses an Orca item wake prompt and keeps non-item user messages unchanged', () => {
    const wake = parseItemWake(
      msg(
        'wake-1',
        'user',
        5_000,
        5,
        [
          '[Orca:ITEMS] Host system notification, not peer mail.',
          'Item: #item-7',
          'Subject: Item #item-7: Ship release',
          '',
          '[Orca:ITEMS] Owner action on item',
          'item: #item-7',
          'title: Ship release',
          'action: answer',
          'detail: Use the blue theme'
        ].join('\n')
      )
    )
    expect(wake).toMatchObject({
      id: 'wake-1',
      itemId: 'item-7',
      title: 'Ship release',
      action: 'answer',
      detail: 'Use the blue theme'
    })
    expect(parseItemWake(msg('normal', 'user', 1_000, 1, 'Hello'))).toBeNull()
    expect(parseItemWake(msg('agent', 'agent', 1_000, 1, '[Orca:ITEMS]'))).toBeNull()
  })

  it('turns an item wake into a forced turn boundary with visible prior reply and a fresh clock', () => {
    const wakePrompt = [
      '[Orca:ITEMS] Host system notification, not peer mail.',
      'Item: #item-7',
      'Subject: Item #item-7: Ship release',
      '',
      '[Orca:ITEMS] Owner action on item',
      'item: #item-7',
      'title: Ship release',
      'action: answer'
    ].join('\n')
    const messages = [
      msg('u1', 'user', 1_000, 1),
      msg('a1', 'agent', 3_000, 3, 'Final answer'),
      msg('wake-1', 'user', 5_000, 4, wakePrompt),
      msg('a2', 'agent', 7_000, 6, 'Working on the update')
    ]
    const tools = [tool('read-1', 1_500, 2), tool('read-2', 6_000, 5)]
    const timeline = buildTimeline(messages, tools)
    const wakeItem = timeline.find((item) => item.kind === 'message' && item.itemWake)
    expect(wakeItem?.kind === 'message' ? wakeItem.itemWake?.itemId : undefined).toBe('item-7')

    const grouped = groupTurnActivity(timeline, true)
    expect(grouped.map((item) => item.kind)).toEqual([
      'message',
      'activity',
      'message',
      'message',
      'activity',
      'message'
    ])
    // The prior turn's final reply stays visible outside its fold.
    const prior = grouped[1]
    expect(prior?.kind === 'activity' ? prior.items.map((item) => item.key) : []).toEqual([
      'read-1'
    ])
    expect(prior?.kind === 'activity' ? prior.active : true).toBe(false)
    // The wake capsule is top-level, followed by an active turn whose clock
    // starts at the wake timestamp and whose key is stable from the wake.
    const capsule = grouped[3]
    expect(capsule?.kind === 'message' && capsule.itemWake ? capsule.itemWake.itemId : null).toBe(
      'item-7'
    )
    expect(prior?.kind === 'activity' ? prior.key : '').not.toBe(
      capsule?.kind === 'message' ? capsule.key : ''
    )
    const fresh = grouped[4]
    expect(fresh?.kind === 'activity' ? fresh.active : false).toBe(true)
    expect(fresh?.kind === 'activity' ? fresh.startedAt : null).toBe(5_000)
    expect(fresh?.kind === 'activity' ? fresh.key : '').toBe('activity:wake-1')
    // The wake turn's streaming reply is already visible below its activity.
    expect(grouped[5]?.kind === 'message' ? grouped[5].message.id : '').toBe('a2')
  })

  it('dedupes placeholder bot_item shells in one turn while keeping real numbered rows', () => {
    const botItem = (
      toolCallId: string,
      title: string,
      rawInput: unknown,
      rawOutput: unknown,
      timestamp: number,
      seq: number
    ): ToolCall => ({
      toolCallId,
      title,
      status: 'completed',
      rawInput,
      rawOutput,
      timestamp,
      seq
    })
    const tools = [
      botItem('add-shell', 'bot_item_add', {}, undefined, 1_500, 2),
      botItem(
        'add-real',
        'bot_item_add',
        { title: 'Ship release' },
        { id: '154', number: 154, title: 'Ship release', status: 'planned', botSlug: 'dev' },
        1_600,
        3
      ),
      botItem('cancel-shell', 'bot_item_cancel', {}, undefined, 1_700, 4),
      botItem(
        'cancel-real',
        'bot_item_cancel',
        { id: '155', note: 'duplicate' },
        { id: '155', number: 155, title: 'Drop plan', status: 'cancelled' },
        1_800,
        5
      ),
      botItem('set-shell-1', 'bot_item_set', {}, undefined, 1_900, 6),
      botItem('set-shell-2', 'bot_item_set', {}, undefined, 2_000, 7)
    ]
    const messages = [msg('u1', 'user', 1_000, 1), msg('a1', 'agent', 3_000, 8, 'Final')]
    const grouped = groupTurnActivity(buildTimeline(messages, tools), false)
    const status = grouped.find((item) => item.kind === 'bot-status')
    expect(
      status?.kind === 'bot-status' ? status.tools.map((tool) => tool.toolCallId) : []
    ).toEqual(['add-real', 'cancel-real', 'set-shell-1'])
  })
})
