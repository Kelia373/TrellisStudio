/**
 * Bot Home peer-mail thread projection.
 *
 * Items keep their own item-linked mail capsules and task sessions. This
 * helper projects the remaining (item-less) mail into one row per thread and
 * joins only the current bot's `task` session whose ref is `thread:<id>`.
 * Ordinary chats and sessions owned by other bots are never considered.
 */

import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import type { BotMail } from '@/lib/bot-mail-api'

export interface BotHomeMailThread {
  threadId: string
  title: string
  mails: readonly BotMail[]
  taskSessionId?: string | null
}

/** One live task session linked to an Item (`item:<id>` ref). */
export interface BotHomeItemTaskSession {
  id: string
  title: string | null
  status?: string | null
  lastActivityAt: number | null
  archivedAt?: number | null
}

const THREAD_REF_PREFIX = 'thread:'
const ITEM_REF_PREFIX = 'item:'

export function mailBelongsToBot(mail: BotMail, botSlug: string): boolean {
  return mail.fromBotSlug === botSlug || mail.toBotSlug === botSlug
}

function hasItem(mail: BotMail): boolean {
  return Boolean(mail.itemId?.trim())
}

function chronological(left: BotMail, right: BotMail): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id)
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function betterSession(candidate: SessionIndexEntry, current: SessionIndexEntry): boolean {
  const candidateArchived = candidate.archivedAt == null ? 0 : 1
  const currentArchived = current.archivedAt == null ? 0 : 1
  if (candidateArchived !== currentArchived) return candidateArchived < currentArchived
  if (candidate.lastActivityAt !== current.lastActivityAt) {
    return candidate.lastActivityAt > current.lastActivityAt
  }
  return compareIds(candidate.id, current.id) < 0
}

/**
 * Pick one item's linked task session (`item:<id>` ref). The entry must
 * belong to the item's owning bot and the same task kind; missing ownership
 * never guesses. Non-archived sessions win, then the most recent activity,
 * then the id so the choice is stable regardless of index order.
 */
export function selectItemTaskSession(
  sessionIndex: readonly SessionIndexEntry[],
  botSlug: string | null | undefined,
  itemId: string | null | undefined
): string | null {
  return listItemTaskSessions(sessionIndex, botSlug, itemId)[0]?.id ?? null
}

/**
 * Every task session linked to one Item (`item:<id>` ref) for its owning bot,
 * sorted best-first (non-archived, newest activity, stable id). Missing
 * ownership never guesses.
 */
export function listItemTaskSessions(
  sessionIndex: readonly SessionIndexEntry[],
  botSlug: string | null | undefined,
  itemId: string | null | undefined
): BotHomeItemTaskSession[] {
  const slug = botSlug?.trim()
  const id = itemId?.trim()
  if (!slug || !id) return []
  const refId = `${ITEM_REF_PREFIX}${id}`
  const matched: SessionIndexEntry[] = []
  for (const entry of sessionIndex) {
    if (entry.botSlug !== slug || entry.botSessionKind !== 'task' || entry.refId !== refId) {
      continue
    }
    matched.push(entry)
  }
  matched.sort((left, right) =>
    betterSession(left, right) ? -1 : betterSession(right, left) ? 1 : 0
  )
  const seen = new Set<string>()
  const result: BotHomeItemTaskSession[] = []
  for (const entry of matched) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    result.push({
      id: entry.id,
      title: entry.title || null,
      status: entry.status ?? null,
      lastActivityAt: entry.lastActivityAt ?? null,
      archivedAt: entry.archivedAt ?? null
    })
  }
  return result
}

/**
 * Map every `thread:<id>` task-session ref for the current bot to the best
 * replay session id (non-archived first, then most recent activity, then id).
 */
export function buildBotHomeThreadSessionMap(
  sessionIndex: readonly SessionIndexEntry[],
  botSlug: string
): Map<string, string> {
  const best = new Map<string, SessionIndexEntry>()
  for (const entry of sessionIndex) {
    if (entry.botSlug !== botSlug || entry.botSessionKind !== 'task') continue
    const refId = entry.refId
    if (!refId?.startsWith(THREAD_REF_PREFIX)) continue
    const threadId = refId.slice(THREAD_REF_PREFIX.length)
    if (!threadId) continue
    const current = best.get(threadId)
    if (!current || betterSession(entry, current)) best.set(threadId, entry)
  }
  return new Map([...best.entries()].map(([threadId, entry]) => [threadId, entry.id]))
}

/**
 * Group item-less mail for one bot into thread rows. A thread with any
 * item-linked message stays on its item and is not repeated here; mails that
 * neither come from nor go to the current bot are ignored defensively.
 */
export function buildBotHomeMailThreads(
  mails: readonly BotMail[],
  sessionIndex: readonly SessionIndexEntry[],
  botSlug: string
): BotHomeMailThread[] {
  const byThread = new Map<string, BotMail[]>()
  for (const mail of mails) {
    if (!mailBelongsToBot(mail, botSlug)) continue
    const bucket = byThread.get(mail.threadId) ?? []
    bucket.push(mail)
    byThread.set(mail.threadId, bucket)
  }
  const sessionByThread = buildBotHomeThreadSessionMap(sessionIndex, botSlug)
  const threads: BotHomeMailThread[] = []
  for (const [threadId, threadMails] of byThread) {
    if (threadMails.some(hasItem)) continue
    const ordered = [...threadMails].sort(chronological)
    const latest = ordered[ordered.length - 1]
    threads.push({
      threadId,
      title: latest.subject,
      mails: ordered,
      taskSessionId: sessionByThread.get(threadId) ?? null
    })
  }
  threads.sort((left, right) => {
    const leftLatest = left.mails[left.mails.length - 1]?.createdAt ?? 0
    const rightLatest = right.mails[right.mails.length - 1]?.createdAt ?? 0
    return rightLatest - leftLatest || left.threadId.localeCompare(right.threadId)
  })
  return threads
}
