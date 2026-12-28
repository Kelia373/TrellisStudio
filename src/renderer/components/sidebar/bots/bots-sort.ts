import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'

export type BotsSortMode = 'recent-conversation' | 'my-recent-messages' | 'recent-activity' | 'name'

export const DEFAULT_BOTS_SORT_MODE: BotsSortMode = 'recent-conversation'

export const BOTS_SORT_OPTIONS: readonly {
  value: BotsSortMode
  label: string
}[] = [
  { value: 'recent-conversation', label: 'Recent conversation' },
  { value: 'my-recent-messages', label: 'My recent messages' },
  { value: 'recent-activity', label: 'Recent activity' },
  { value: 'name', label: 'Name' }
]

export interface BotsSortableEntry {
  id: string
  name: string
  /** Newest chat-layer conversation time, or null when no clock exists. */
  recentConversationAt: number | null
  /** Newest explicit owner/user message time, or null when unknown. */
  myRecentMessageAt: number | null
  /** Newest host-recorded activity across all sessions/items, or null. */
  recentActivityAt: number | null
}

export interface BotSortChats {
  home: { id: string; lastActivityAt: number } | null
  chats: readonly { id: string; lastActivityAt: number }[]
}

export interface BotSortSession {
  id: string
  botSlug?: string
  lastActivityAt: number
}

export interface BotSortMessage {
  role: string
  timestamp?: number
  subagentUpdate?: unknown
}

export interface BotSortMetadataInput {
  slug: string
  chats: BotSortChats
  sessions?: readonly BotSortSession[]
  messagesBySession?: Readonly<Record<string, readonly BotSortMessage[] | undefined>>
}

export interface GroupSortMetadataInput {
  group: BotGroup
  home?: BotGroupHome
}

const NAME_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base'
})

/**
 * The newest real positive timestamp, or null when none exists. We never
 * substitute `Date.now()` for missing data: callers sort unknown entries last.
 */
export function latestTimestamp(values: readonly (number | null | undefined)[]): number | null {
  let best: number | null = null
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    if (best === null || value > best) best = value
  }
  return best
}

function timestampOf(entry: BotsSortableEntry, mode: BotsSortMode): number | null {
  if (mode === 'recent-conversation') return entry.recentConversationAt
  if (mode === 'my-recent-messages') return entry.myRecentMessageAt
  if (mode === 'recent-activity') return entry.recentActivityAt
  return null
}

function validTime(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function compareBotNames(left: string, right: string): number {
  return NAME_COLLATOR.compare(left, right)
}

/**
 * Sorts bots and groups together for the Bots section. Each time mode uses
 * its own timestamp; missing timestamps stay at the bottom in their original
 * order. `name` is locale-aware and case-insensitive.
 */
export function sortBotsEntries<T extends BotsSortableEntry>(
  entries: readonly T[],
  mode: BotsSortMode
): T[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      if (mode === 'name') {
        const byName =
          compareBotNames(left.entry.name, right.entry.name) ||
          compareBotNames(left.entry.id, right.entry.id)
        return byName || left.index - right.index
      }
      const leftTime = validTime(timestampOf(left.entry, mode))
      const rightTime = validTime(timestampOf(right.entry, mode))
      if (leftTime === null && rightTime === null) return left.index - right.index
      if (leftTime === null) return 1
      if (rightTime === null) return -1
      if (leftTime !== rightTime) return rightTime - leftTime
      return left.index - right.index
    })
    .map(({ entry }) => entry)
}

/** Explicit sort clocks for one bot, read from its chats, sessions and loaded user messages. */
export function botSortMetadata({
  slug,
  chats,
  sessions = [],
  messagesBySession = {}
}: BotSortMetadataInput): Pick<
  BotsSortableEntry,
  'recentConversationAt' | 'myRecentMessageAt' | 'recentActivityAt'
> {
  const chatEntries = chats.home ? [chats.home, ...chats.chats] : [...chats.chats]
  const chatTimes = chatEntries.map((chat) => chat.lastActivityAt)
  const recentConversationAt = latestTimestamp(chatTimes)
  const recentActivityAt = latestTimestamp([
    ...chatTimes,
    ...sessions
      .filter((session) => session.botSlug === slug)
      .map((session) => session.lastActivityAt)
  ])
  const myRecentMessageAt = latestTimestamp(
    chatEntries.flatMap((chat) =>
      (messagesBySession[chat.id] ?? [])
        .filter((message) => message.role === 'user' && !message.subagentUpdate)
        .map((message) => message.timestamp)
    )
  )
  return { recentConversationAt, myRecentMessageAt, recentActivityAt }
}

/** Explicit sort clocks for one group. Owner messages are only senderKind `owner`. */
export function groupSortMetadata({
  group,
  home
}: GroupSortMetadataInput): Pick<
  BotsSortableEntry,
  'recentConversationAt' | 'myRecentMessageAt' | 'recentActivityAt'
> {
  const messages = home?.messages ?? []
  const recentConversationAt = latestTimestamp(messages.map((message) => message.createdAt))
  const myRecentMessageAt = latestTimestamp(
    messages.filter((message) => message.senderKind === 'owner').map((message) => message.createdAt)
  )
  const recentActivityAt = latestTimestamp([
    group.updatedAt,
    ...messages.map((message) => message.createdAt),
    ...(home?.items ?? []).flatMap((item) => [item.createdAt, item.updatedAt])
  ])
  return { recentConversationAt, myRecentMessageAt, recentActivityAt }
}
