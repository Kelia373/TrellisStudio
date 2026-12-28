/**
 * Bot Items facade: SQLite-backed tasks on a bot's Home panel. Desktop calls
 * the Tauri commands; web calls `/bots/{slug}/items*`. Failures normalize to
 * `{ ok: false, message, code }`, matching `bots-api`.
 */

import { invoke } from '@tauri-apps/api/core'
import { getJson, postJsonOnce } from '@/lib/ipc/http'
import { isTauriContext } from '@/lib/tauri-runtime'

export type BotItemStatus =
  | 'planned'
  | 'in_progress'
  | 'waiting'
  | 'snoozed'
  | 'needs_you'
  | 'done'
  | 'cancelled'

export type BotItemAuthorKind = 'owner' | 'bot' | 'system'
export type BotItemEventKind = 'created' | 'comment' | 'status' | 'linked' | 'ask' | 'answer'

export interface BotItemAsk {
  question: string
  options?: string[]
  recommended?: number | null
}

export interface BotItemLink {
  label?: string | null
  url?: string
}

export interface BotItem {
  id: string
  /** Global short number, backfilled for older items and incremented on create. */
  number?: number
  botSlug: string
  title: string
  doneMeans: string
  description: string
  status: BotItemStatus
  /** Future epoch milliseconds until which a `snoozed` item waits. */
  snoozedUntil?: number | null
  waitingNote?: string | null
  pendingAsk?: BotItemAsk | null
  links: unknown[]
  /** Session that created the item and the live title lookup, when known. */
  sessionId?: string | null
  sessionTitle?: string | null
  /** Required reason recorded when an item is cancelled. */
  cancelReason?: string | null
  createdAt: number
  updatedAt: number
  closedAt?: number | null
  /** Reserved for PR-9 multi-bot collaboration; PR-8 keeps these null. */
  groupId?: string | null
  parentItemId?: number | null
  lockedBotSlug?: string | null
  /** Upstream bot slug when a delegated child item was handed back. */
  handoffToBotSlug?: string | null
  /** Managed worktree bound to this item while it is open. */
  worktreePath?: string | null
  worktreeBranch?: string | null
}

export interface BotItemEvent {
  id: string
  itemId: string
  authorKind: BotItemAuthorKind
  authorName?: string | null
  authorSlug?: string | null
  kind: BotItemEventKind
  body: string
  createdAt: number
}

export interface BotItemDetail {
  item: BotItem
  events: BotItemEvent[]
}

export interface CreateBotItemInput {
  title: string
  doneMeans?: string
  description?: string
  status?: BotItemStatus
  snoozedUntil?: number | null
  waitingNote?: string | null
  pendingAsk?: BotItemAsk | null
  links?: unknown[]
  sessionId?: string | null
  sessionTitle?: string | null
}

export interface SetBotItemStatusInput {
  status: BotItemStatus
  snoozedUntil?: number | null
  waitingNote?: string | null
  pendingAsk?: BotItemAsk | null
  cancelReason?: string | null
  comment?: string | null
}

export interface AnswerBotItemInput {
  answer?: string
  optionIndex?: number | null
}

export interface BotItemOutcome<T> {
  ok: boolean
  data?: T
  message?: string
  code?: string
}

function failureOf(result: { error?: string; code?: string }): BotItemOutcome<never> {
  return { ok: false, message: result.error || result.code, code: result.code }
}

function tauriFailure(error: unknown): BotItemOutcome<never> {
  const message = String(error)
  const match = message.match(/^([A-Z][A-Z0-9_]*):\s*(.*)$/)
  return match ? { ok: false, message: match[2], code: match[1] } : { ok: false, message }
}

async function desktop<T>(command: string, request?: unknown): Promise<BotItemOutcome<T>> {
  try {
    const data = await invoke<T>(command, request === undefined ? undefined : { request })
    return { ok: true, data }
  } catch (error) {
    return tauriFailure(error)
  }
}

async function web<T>(
  work: () => Promise<{ success: boolean; data?: T; error?: string; code?: string }>
): Promise<BotItemOutcome<T>> {
  try {
    const result = await work()
    if (!result.success) return failureOf(result)
    return { ok: true, data: result.data }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message }
  }
}

const seg = encodeURIComponent

export function listBotItems(
  botSlug: string,
  status?: BotItemStatus
): Promise<BotItemOutcome<BotItem[]>> {
  if (isTauriContext()) {
    return desktop('bots_items_list', { slug: botSlug, ...(status ? { status } : {}) })
  }
  const query = status ? `?status=${seg(status)}` : ''
  return web(() => getJson<BotItem[]>(`/bots/${seg(botSlug)}/items${query}`))
}

export function getBotItem(botSlug: string, id: string): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) return desktop('bots_items_get', { slug: botSlug, id })
  return web(() => getJson<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(id)}`))
}

export function createBotItem(
  botSlug: string,
  input: CreateBotItemInput
): Promise<BotItemOutcome<BotItem>> {
  if (isTauriContext()) return desktop('bots_items_create', { slug: botSlug, ...input })
  return web(() => postJsonOnce<BotItem>(`/bots/${seg(botSlug)}/items`, input))
}

export function setBotItemStatus(
  botSlug: string,
  id: string,
  input: SetBotItemStatusInput
): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) return desktop('bots_items_set_status', { slug: botSlug, id, ...input })
  return web(() =>
    postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(id)}/status`, input)
  )
}

/** Snooze one item until a future epoch-millisecond timestamp. */
export function snoozeBotItem(
  botSlug: string,
  itemId: string,
  snoozedUntil: number
): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) {
    return desktop('bots_items_snooze', { slug: botSlug, id: itemId, snoozedUntil })
  }
  return web(() =>
    postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(itemId)}/snooze`, {
      snoozedUntil
    })
  )
}

export function commentBotItem(
  botSlug: string,
  id: string,
  body: string
): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) return desktop('bots_items_comment', { slug: botSlug, id, body })
  return web(() =>
    postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(id)}/comment`, { body })
  )
}

export function answerBotItem(
  botSlug: string,
  id: string,
  input: AnswerBotItemInput
): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) return desktop('bots_items_answer', { slug: botSlug, id, ...input })
  return web(() =>
    postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(id)}/answer`, input)
  )
}

export function doneBotItem(botSlug: string, id: string): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) return desktop('bots_items_done', { slug: botSlug, id })
  return web(() => postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(id)}/done`, {}))
}

export function cancelBotItem(
  botSlug: string,
  id: string,
  reason?: string
): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) {
    return desktop('bots_items_cancel', {
      slug: botSlug,
      id,
      ...(reason !== undefined ? { cancelReason: reason } : {})
    })
  }
  return web(() =>
    postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(id)}/cancel`, {
      ...(reason !== undefined ? { cancelReason: reason } : {})
    })
  )
}

/** Append links to one item; the host writes a `linked` audit event. */
export function linkBotItem(
  botSlug: string,
  itemId: string,
  links: BotItemLink[]
): Promise<BotItemOutcome<BotItemDetail>> {
  if (isTauriContext()) {
    return desktop('bots_items_link', { slug: botSlug, id: itemId, links })
  }
  return web(() =>
    postJsonOnce<BotItemDetail>(`/bots/${seg(botSlug)}/items/${seg(itemId)}/link`, { links })
  )
}

/** True when an item belongs in the owner's needs-you main list. */
export function isOwnerNeedsYouItem(item: {
  status?: string | null
  handoffToBotSlug?: string | null
}): boolean {
  return item.status === 'needs_you' && !item.handoffToBotSlug?.trim()
}

/** Items waiting on the owner, for the Rail badge. */
export function needsYouCount(items: readonly BotItem[] | undefined): number {
  return (items ?? []).filter((item) => isOwnerNeedsYouItem(item)).length
}
