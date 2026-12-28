import { describe, expect, it } from 'vitest'
import { type BotChatEntry, chatLabel, chatsOfBot } from './bot-chats'

function chat(id: string, slug: string | undefined, at: number, home = false): BotChatEntry {
  return { id, title: id, botSlug: slug, botHome: home, lastActivityAt: at }
}

describe('a bot’s chats', () => {
  it('lifts its home chat out and orders the rest newest first', () => {
    const entries = [
      chat('older', 'dev', 100),
      chat('home', 'dev', 50, true),
      chat('newer', 'dev', 300),
      chat('other-bot', 'writer', 999),
      chat('no-bot', undefined, 500)
    ]

    const result = chatsOfBot(entries, 'dev')

    expect(result.home?.id).toBe('home')
    expect(result.chats.map((entry) => entry.id)).toEqual(['newer', 'older'])
  })

  it('has no home chat until one is marked, and never borrows another bot’s', () => {
    const entries = [chat('a', 'dev', 1), chat('b', 'writer', 2, true), chat('c', undefined, 3)]

    const result = chatsOfBot(entries, 'dev')

    expect(result.home).toBeNull()
    expect(result.chats.map((entry) => entry.id)).toEqual(['a'])
  })

  it('lists every non-archived chat of a bot, including task and group sessions', () => {
    const entries: BotChatEntry[] = [
      chat('plain', 'dev', 500),
      { ...chat('explicit-chat', 'dev', 400), botSessionKind: 'chat' },
      { ...chat('run', 'dev', 900), botSessionKind: 'automation' },
      { ...chat('task', 'dev', 800), botSessionKind: 'task' },
      { ...chat('group', 'dev', 700), botSessionKind: 'group' },
      { ...chat('archived', 'dev', 1_000), archivedAt: 2_000 }
    ]

    const result = chatsOfBot(entries, 'dev')

    expect(result.home).toBeNull()
    expect(result.chats.map((entry) => entry.id)).toEqual([
      'run',
      'task',
      'group',
      'plain',
      'explicit-chat'
    ])
  })

  it('keeps a marked home chat first even when a newer task chat exists', () => {
    const entries: BotChatEntry[] = [
      { ...chat('task-new', 'dev', 900), botSessionKind: 'task' },
      chat('home', 'dev', 100, true)
    ]
    const result = chatsOfBot(entries, 'dev')
    expect(result.home?.id).toBe('home')
    expect(result.chats.map((entry) => entry.id)).toEqual(['task-new'])
  })

  it('labels an untitled chat instead of showing an empty row', () => {
    expect(chatLabel({ ...chat('x', 'dev', 1), title: '  ' })).toBe('Untitled chat')
    expect(chatLabel(chat('Release notes', 'dev', 1))).toBe('Release notes')
  })
})
