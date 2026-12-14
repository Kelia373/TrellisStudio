import { describe, expect, it } from 'vitest'
import { type BotChatEntry, chatLabel, chatsOfBot, relativeTime } from './bot-chats'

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

  it('labels an untitled chat instead of showing an empty row', () => {
    expect(chatLabel({ ...chat('x', 'dev', 1), title: '  ' })).toBe('Untitled chat')
    expect(chatLabel(chat('Release notes', 'dev', 1))).toBe('Release notes')
  })
})

describe('relative times', () => {
  const now = 1_800_000_000_000

  it('reads as now, minutes, hours and days', () => {
    expect(relativeTime(now - 5_000, now)).toBe('now')
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5m')
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3h')
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe('2d')
  })

  it('falls back to a date past a month', () => {
    expect(relativeTime(now - 60 * 86_400_000, now)).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
