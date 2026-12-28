import { describe, expect, it } from 'vitest'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import {
  buildBotHomeMailThreads,
  buildBotHomeThreadSessionMap,
  selectItemTaskSession
} from '@/lib/bot-home-threads'
import type { BotMail } from '@/lib/bot-mail-api'

function mail(overrides: Partial<BotMail> & Pick<BotMail, 'id' | 'threadId'>): BotMail {
  return {
    fromBotSlug: 'arch',
    toBotSlug: 'writer',
    msgType: 'handoff',
    subject: 'Subject',
    body: 'Body',
    hopCount: 1,
    status: 'delivered',
    createdAt: 1,
    updatedAt: 1,
    diffOnly: false,
    ...overrides
  }
}

function session(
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

describe('bot-home-threads', () => {
  it('groups item-less mail by thread for the current bot without duplicates or item/cross-bot bleed', () => {
    const t1Old = mail({
      id: 'm-t1-old',
      threadId: 't1',
      fromBotSlug: 'arch',
      toBotSlug: 'writer',
      subject: 'Kickoff',
      body: 'old t1',
      createdAt: 100
    })
    const t1New = mail({
      id: 'm-t1-new',
      threadId: 't1',
      fromBotSlug: 'writer',
      toBotSlug: 'arch',
      msgType: 'reply',
      subject: 'Re: Kickoff',
      body: 'new t1',
      createdAt: 200
    })
    const t2 = mail({
      id: 'm-t2',
      threadId: 't2',
      subject: 'Second thread',
      createdAt: 150
    })
    const itemThread = mail({
      id: 'm-item',
      threadId: 't-item',
      itemId: 'item-1',
      subject: 'Item thread',
      createdAt: 300
    })
    const mixedItemThread = mail({
      id: 'm-mixed-item',
      threadId: 't-mixed',
      itemId: 'item-2',
      subject: 'Mixed thread item',
      createdAt: 250
    })
    const mixedReply = mail({
      id: 'm-mixed-reply',
      threadId: 't-mixed',
      subject: 'Mixed thread reply',
      createdAt: 260
    })
    const otherBot = mail({
      id: 'm-other',
      threadId: 't-other',
      fromBotSlug: 'writer',
      toBotSlug: 'reviewer',
      subject: 'Other bot thread',
      createdAt: 400
    })

    const threads = buildBotHomeMailThreads(
      [t1New, t2, itemThread, mixedReply, t1Old, mixedItemThread, otherBot],
      [],
      'arch'
    )

    expect(threads.map((thread) => thread.threadId)).toEqual(['t1', 't2'])
    expect(threads[0].title).toBe('Re: Kickoff')
    expect(threads[0].mails.map((entry) => entry.id)).toEqual(['m-t1-old', 'm-t1-new'])
    expect(threads[1].mails.map((entry) => entry.id)).toEqual(['m-t2'])
  })

  it('maps only current-bot task sessions with a thread ref and prefers latest non-archived session', () => {
    const map = buildBotHomeThreadSessionMap(
      [
        session({
          id: 's-old',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'thread:t1',
          lastActivityAt: 100
        }),
        session({
          id: 's-archived-new',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'thread:t1',
          lastActivityAt: 900,
          archivedAt: 950
        }),
        session({
          id: 's-latest',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'thread:t1',
          lastActivityAt: 300
        }),
        session({
          id: 's-other-bot',
          botSlug: 'writer',
          botSessionKind: 'task',
          refId: 'thread:t2',
          lastActivityAt: 500
        }),
        session({
          id: 's-ordinary-chat',
          botSlug: 'arch',
          refId: 'thread:t2',
          lastActivityAt: 600
        }),
        session({
          id: 's-item',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'item:item-1',
          lastActivityAt: 700
        })
      ],
      'arch'
    )

    expect([...map.entries()]).toEqual([['t1', 's-latest']])
  })

  it('attaches the matching thread task session to its thread row and leaves no-session threads null', () => {
    const t1 = mail({
      id: 'm-session-thread',
      threadId: 't1',
      subject: 'With session',
      createdAt: 10
    })
    const t2 = mail({
      id: 'm-null-thread',
      threadId: 't2',
      subject: 'Without session',
      createdAt: 20
    })
    const threads = buildBotHomeMailThreads(
      [t1, t2],
      [
        session({
          id: 's-t1',
          botSlug: 'arch',
          botSessionKind: 'task',
          refId: 'thread:t1',
          lastActivityAt: 30
        }),
        session({
          id: 's-t2-writer',
          botSlug: 'writer',
          botSessionKind: 'task',
          refId: 'thread:t2',
          lastActivityAt: 40
        })
      ],
      'arch'
    )

    expect(threads.find((thread) => thread.threadId === 't1')?.taskSessionId).toBe('s-t1')
    expect(threads.find((thread) => thread.threadId === 't2')?.taskSessionId).toBeNull()
  })

  it('selects an item task session by owning bot, preferring non-archived then latest activity and stable id', () => {
    const entries = [
      session({
        id: 'z-older',
        botSlug: 'arch',
        botSessionKind: 'task',
        refId: 'item:i1',
        lastActivityAt: 100
      }),
      session({
        id: 'b-newer-tie',
        botSlug: 'arch',
        botSessionKind: 'task',
        refId: 'item:i1',
        lastActivityAt: 300
      }),
      session({
        id: 'a-newer-tie',
        botSlug: 'arch',
        botSessionKind: 'task',
        refId: 'item:i1',
        lastActivityAt: 300
      }),
      session({
        id: 'archived-newest',
        botSlug: 'arch',
        botSessionKind: 'task',
        refId: 'item:i1',
        lastActivityAt: 999,
        archivedAt: 1000
      }),
      session({
        id: 'other-bot',
        botSlug: 'writer',
        botSessionKind: 'task',
        refId: 'item:i1',
        lastActivityAt: 900
      }),
      session({
        id: 'other-item',
        botSlug: 'arch',
        botSessionKind: 'task',
        refId: 'item:i2',
        lastActivityAt: 800
      }),
      session({
        id: 'ordinary-chat',
        botSlug: 'arch',
        refId: 'item:i1',
        lastActivityAt: 700
      })
    ]

    expect(selectItemTaskSession(entries, 'arch', 'i1')).toBe('a-newer-tie')
    expect(selectItemTaskSession([...entries].reverse(), 'arch', 'i1')).toBe('a-newer-tie')
    expect(selectItemTaskSession(entries, 'writer', 'i1')).toBe('other-bot')
    expect(selectItemTaskSession(entries, 'arch', 'missing')).toBeNull()
    expect(selectItemTaskSession(entries, '', 'i1')).toBeNull()
    expect(selectItemTaskSession(entries, undefined, 'i1')).toBeNull()
    expect(selectItemTaskSession(entries, 'arch', '')).toBeNull()
  })
})
