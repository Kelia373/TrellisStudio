import { describe, expect, it } from 'vitest'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import {
  BOTS_SORT_OPTIONS,
  type BotsSortableEntry,
  botSortMetadata,
  DEFAULT_BOTS_SORT_MODE,
  groupSortMetadata,
  latestTimestamp,
  sortBotsEntries
} from './bots-sort'

function entry(
  id: string,
  name: string,
  times: Partial<
    Pick<BotsSortableEntry, 'recentConversationAt' | 'myRecentMessageAt' | 'recentActivityAt'>
  > = {}
): BotsSortableEntry {
  return {
    id,
    name,
    recentConversationAt: null,
    myRecentMessageAt: null,
    recentActivityAt: null,
    ...times
  }
}

describe('bots sort modes', () => {
  it('defaults to recent conversation and offers the three explicit alternatives', () => {
    expect(DEFAULT_BOTS_SORT_MODE).toBe('recent-conversation')
    expect(BOTS_SORT_OPTIONS.map((option) => option.label)).toEqual([
      'Recent conversation',
      'My recent messages',
      'Recent activity',
      'Name'
    ])
  })

  it('sorts known timestamps newest first and leaves unknown timestamps at the end without inventing one', () => {
    const entries = [
      entry('unknown-b', 'Beta'),
      entry('old', 'Old', { recentConversationAt: 10 }),
      entry('unknown-a', 'Alpha'),
      entry('new', 'New', { recentConversationAt: 30 })
    ]
    expect(sortBotsEntries(entries, 'recent-conversation').map((e) => e.id)).toEqual([
      'new',
      'old',
      'unknown-b',
      'unknown-a'
    ])
  })

  it('sorts each time mode by its own field', () => {
    const entries = [
      entry('a', 'Alpha', {
        recentConversationAt: 100,
        myRecentMessageAt: 20,
        recentActivityAt: 50
      }),
      entry('b', 'Beta', { recentConversationAt: 40, myRecentMessageAt: 90, recentActivityAt: 10 }),
      entry('c', 'Gamma', {
        recentConversationAt: 60,
        myRecentMessageAt: null,
        recentActivityAt: 80
      })
    ]
    expect(sortBotsEntries(entries, 'recent-conversation').map((e) => e.id)).toEqual([
      'a',
      'c',
      'b'
    ])
    expect(sortBotsEntries(entries, 'my-recent-messages').map((e) => e.id)).toEqual(['b', 'a', 'c'])
    expect(sortBotsEntries(entries, 'recent-activity').map((e) => e.id)).toEqual(['c', 'a', 'b'])
    expect(sortBotsEntries(entries, 'name').map((e) => e.id)).toEqual(['a', 'b', 'c'])
  })

  it('uses locale-aware name ordering with numeric runs', () => {
    const entries = [entry('b', 'bot 10'), entry('a', 'bot 2'), entry('c', 'alpha')]
    expect(sortBotsEntries(entries, 'name').map((e) => e.id)).toEqual(['c', 'a', 'b'])
  })

  it('treats missing, zero and non-finite timestamps as unknown', () => {
    expect(latestTimestamp([undefined, null, 0, Number.NaN, 5, 9])).toBe(9)
    expect(latestTimestamp([undefined, null, 0, Number.NaN])).toBeNull()
  })
})

describe('bots sort metadata', () => {
  it('reads a bot conversation time from its chats and its activity from all bot-bound sessions', () => {
    const meta = botSortMetadata({
      slug: 'dev',
      chats: {
        home: { id: 'home', lastActivityAt: 50 },
        chats: [{ id: 'c1', lastActivityAt: 100 }]
      },
      sessions: [
        { id: 'other', botSlug: 'writer', lastActivityAt: 999 },
        { id: 'task', botSlug: 'dev', botSessionKind: 'task', lastActivityAt: 200 }
      ],
      messagesBySession: {
        c1: [
          { role: 'user', timestamp: 70 },
          { role: 'agent', timestamp: 90 },
          { role: 'user', timestamp: 30 }
        ],
        home: [{ role: 'user', timestamp: 80 }]
      }
    })
    expect(meta.recentConversationAt).toBe(100)
    expect(meta.myRecentMessageAt).toBe(80)
    expect(meta.recentActivityAt).toBe(200)
  })

  it('never guesses my recent message time from session activity', () => {
    const meta = botSortMetadata({
      slug: 'dev',
      chats: { home: { id: 'home', lastActivityAt: 500 }, chats: [] },
      sessions: [{ id: 'home', botSlug: 'dev', lastActivityAt: 500 }],
      messagesBySession: {
        home: [
          { role: 'agent', timestamp: 450 },
          { role: 'user', timestamp: 0 }
        ]
      }
    })
    expect(meta.recentConversationAt).toBe(500)
    expect(meta.recentActivityAt).toBe(500)
    expect(meta.myRecentMessageAt).toBeNull()
  })

  it('reads group conversation, owner message and activity times from explicit group records only', () => {
    const group: BotGroup = {
      id: 'g1',
      slug: 'crew',
      name: 'Crew',
      description: '',
      projectIds: [],
      createdAt: 5,
      updatedAt: 120,
      members: []
    }
    const home: BotGroupHome = {
      group,
      messages: [
        { id: 'm1', groupId: 'g1', senderKind: 'bot', body: 'a', mentions: [], createdAt: 40 },
        { id: 'm2', groupId: 'g1', senderKind: 'owner', body: 'b', mentions: [], createdAt: 70 }
      ],
      items: [
        {
          id: 'i1',
          botSlug: 'dev',
          title: 'Task',
          doneMeans: '',
          description: '',
          status: 'in_progress',
          links: [],
          createdAt: 10,
          updatedAt: 150
        }
      ]
    }
    expect(groupSortMetadata({ group, home })).toEqual({
      recentConversationAt: 70,
      myRecentMessageAt: 70,
      recentActivityAt: 150
    })
    expect(groupSortMetadata({ group }).myRecentMessageAt).toBeNull()
    expect(groupSortMetadata({ group }).recentConversationAt).toBeNull()
  })
})
