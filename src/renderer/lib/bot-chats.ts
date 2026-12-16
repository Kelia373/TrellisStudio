import type { BotSessionKind } from '@shared/types/web-protocol.types'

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
  /** Lifecycle category; absent is treated as `chat`. */
  botSessionKind?: BotSessionKind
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
  const mine = entries.filter(
    (entry) =>
      entry.botSlug === slug &&
      (entry.botSessionKind === undefined || entry.botSessionKind === 'chat')
  )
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
