/**
 * Peer bot mail facade: durable handoff/question/status/reply/NACK messages
 * between bots. Desktop calls the Tauri commands; web calls `/bots/{slug}/mail`.
 */

import { invoke } from '@tauri-apps/api/core'
import { getJson } from '@/lib/ipc/http'
import { isTauriContext } from '@/lib/tauri-runtime'

export type BotMailMessageType = 'handoff' | 'question' | 'status' | 'reply' | 'nack'
export type BotMailStatus = 'queued' | 'delivered' | 'replied' | 'nacked'

export interface BotMail {
  id: string
  threadId: string
  itemId?: string
  fromBotSlug: string
  toBotSlug: string
  msgType: BotMailMessageType
  subject: string
  body: string
  replyToId?: string
  hopCount: number
  status: BotMailStatus
  sessionId?: string
  createdAt: number
  updatedAt: number
  worktreePath?: string
  diffOnly: boolean
  requestId?: string
}

export interface BotMailThread {
  threadId: string
  itemId?: string
  messages: BotMail[]
}

export interface BotMailOutcome<T> {
  ok: boolean
  data?: T
  message?: string
  code?: string
}

function failureOf(result: { error?: string; code?: string }): BotMailOutcome<never> {
  return { ok: false, message: result.error || result.code, code: result.code }
}

function tauriFailure(error: unknown): BotMailOutcome<never> {
  const message = String(error)
  const match = message.match(/^([A-Z][A-Z0-9_]*):\s*(.*)$/)
  return match ? { ok: false, message: match[2], code: match[1] } : { ok: false, message }
}

async function desktop<T>(command: string, request?: unknown): Promise<BotMailOutcome<T>> {
  try {
    const data = await invoke<T>(command, request === undefined ? undefined : { request })
    return { ok: true, data }
  } catch (error) {
    return tauriFailure(error)
  }
}

async function web<T>(
  work: () => Promise<{ success: boolean; data?: T; error?: string; code?: string }>
): Promise<BotMailOutcome<T>> {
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

export interface ListBotMailOptions {
  threadId?: string
  itemId?: string
  status?: BotMailStatus
  limit?: number
}

export function listBotMail(
  botSlug: string,
  options?: ListBotMailOptions
): Promise<BotMailOutcome<BotMail[]>> {
  if (isTauriContext()) {
    return desktop('bots_mail_list', { slug: botSlug, ...(options ?? {}) })
  }
  const params = new URLSearchParams()
  if (options?.threadId) params.set('threadId', options.threadId)
  if (options?.itemId) params.set('itemId', options.itemId)
  if (options?.status) params.set('status', options.status)
  if (options?.limit !== undefined) params.set('limit', String(options.limit))
  const query = params.toString()
  return web(() => getJson<BotMail[]>(`/bots/${seg(botSlug)}/mail${query ? `?${query}` : ''}`))
}

export function getBotMail(botSlug: string, id: string): Promise<BotMailOutcome<BotMail>> {
  if (isTauriContext()) return desktop('bots_mail_get', { slug: botSlug, id })
  return web(() => getJson<BotMail>(`/bots/${seg(botSlug)}/mail/${seg(id)}`))
}

export function getBotMailThread(
  botSlug: string,
  threadId: string
): Promise<BotMailOutcome<BotMailThread>> {
  if (isTauriContext()) return desktop('bots_mail_thread', { slug: botSlug, threadId })
  return web(() => getJson<BotMailThread>(`/bots/${seg(botSlug)}/mail/threads/${seg(threadId)}`))
}
