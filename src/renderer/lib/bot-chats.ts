/**
 * A bot's chats, read off the session index.
 *
 * The index is the only honest source: it now records `botSlug` on every chat
 * created from a bot and `botHome` on the chat a bot's tree lists first. This
 * module answers two questions the tree and the bot's pages ask — which chats
 * belong to this bot, and which one is its home chat — without guessing from
 * titles or folders.
 */

/** The slice of an index entry the tree needs. */
export interface BotChatEntry {
  /** The session id, as the index names it. */
  id: string
  title: string
  botSlug?: string
  botHome?: boolean
  lastActivityAt: number
}

/** One row of a bot's tree: its home chat first, then the rest by recency. */
export interface BotChats {
  home: BotChatEntry | null
  chats: BotChatEntry[]
}

/**
 * The chats that belong to `slug`. The home chat is lifted out; the rest keep
 * newest-first order. A chat with no `botSlug` belongs to no bot and is never
 * listed here.
 */
export function chatsOfBot(entries: readonly BotChatEntry[], slug: string): BotChats {
  const mine = entries.filter((entry) => entry.botSlug === slug)
  const home = mine.find((entry) => entry.botHome === true) ?? null
  const chats = mine
    .filter((entry) => entry.id !== home?.id)
    .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
  return { home, chats }
}

/** The label a row shows: a chat without a title is still a chat. */
export function chatLabel(entry: BotChatEntry): string {
  const title = entry.title.trim()
  return title.length > 0 ? title : 'Untitled chat'
}

/**
 * A short relative time for a row: `now`, `5m`, `3h`, `2d`, then a date.
 * Kept here (not in a formatting library) so the rail's copy is predictable
 * and testable.
 */
export function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d`
  return new Date(at).toISOString().slice(0, 10)
}
