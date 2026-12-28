import { describe, expect, it } from 'vitest'
import { parseBotItemOriginLinks } from './bot-item-origin-links'

describe('parseBotItemOriginLinks', () => {
  it('extracts exact ids and keeps incomplete links visible instead of guessing', () => {
    const links = parseBotItemOriginLinks([
      {
        kind: 'bot_group',
        groupId: 'g1',
        sourceMessageId: 'm1',
        name: 'Review crew',
        targets: ['writer', 2]
      },
      { kind: 'bot_mail_thread', threadId: 't1', subject: 'Escalated handoff' },
      { kind: 'automation_approval', automationId: 'a1', runId: 'r1', nodeId: 'gate' },
      { kind: 'bot_group', group_id: 'g2' },
      { kind: 'bot_mail_thread', thread_id: '' },
      { kind: 'automation_approval', run_id: 'r2' },
      { kind: 'unknown', id: 'x' },
      null,
      'not-a-record'
    ])

    expect(links).toEqual([
      {
        kind: 'bot_group',
        index: 0,
        groupId: 'g1',
        sourceMessageId: 'm1',
        name: 'Review crew',
        targets: ['writer']
      },
      {
        kind: 'bot_mail_thread',
        index: 1,
        threadId: 't1',
        subject: 'Escalated handoff'
      },
      {
        kind: 'automation_approval',
        index: 2,
        automationId: 'a1',
        runId: 'r1',
        nodeId: 'gate'
      },
      {
        kind: 'bot_group',
        index: 3,
        groupId: 'g2',
        sourceMessageId: '',
        name: null,
        targets: []
      },
      {
        kind: 'bot_mail_thread',
        index: 4,
        threadId: '',
        subject: null
      },
      {
        kind: 'automation_approval',
        index: 5,
        automationId: '',
        runId: 'r2',
        nodeId: null
      }
    ])
  })

  it('returns an empty list for absent or invalid link collections', () => {
    expect(parseBotItemOriginLinks(undefined)).toEqual([])
    expect(parseBotItemOriginLinks(null)).toEqual([])
    expect(parseBotItemOriginLinks([])).toEqual([])
    expect(parseBotItemOriginLinks([{ kind: 'other' }, 42])).toEqual([])
  })
})
