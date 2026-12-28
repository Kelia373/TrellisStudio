/**
 * Collaborative bot groups facade: group records, durable group chat messages
 * and aggregate items across member bots. Desktop calls Tauri commands; web
 * calls `/bots/groups*`. Failures normalize to `{ ok, message, code }`.
 */

import { invoke } from '@tauri-apps/api/core'
import type { BotItem } from '@/lib/bot-items-api'
import { deleteJson, getJson, postJsonOnce } from '@/lib/ipc/http'
import { isTauriContext } from '@/lib/tauri-runtime'

export type GroupSenderKind = 'owner' | 'bot' | 'system'

export interface BotGroupMember {
  groupId: string
  botSlug: string
  joinedAt: number
  lastSeenMessageId?: string | null
}

export interface BotGroup {
  id: string
  slug: string
  name: string
  description: string
  projectIds: string[]
  createdAt: number
  updatedAt: number
  members: BotGroupMember[]
}

export interface BotGroupMessage {
  id: string
  groupId: string
  senderKind: GroupSenderKind
  senderSlug?: string | null
  body: string
  mentions: string[]
  itemId?: string | null
  createdAt: number
}

export interface BotGroupFailedDelivery {
  sourceMessageId: string
  targetBotSlugs: string[]
}

export interface BotGroupHome {
  group: BotGroup
  items: BotItem[]
  messages: BotGroupMessage[]
  /** Persistent failed queue targets grouped by original message id. */
  failedDeliveries?: BotGroupFailedDelivery[]
}

export interface CreateBotGroupInput {
  name: string
  slug?: string
  description?: string
  botSlugs?: string[]
  projectIds?: string[]
}

export interface UpdateBotGroupInput {
  name?: string
  description?: string
  botSlugs?: string[]
  projectIds?: string[]
}

export interface SendBotGroupMessageInput {
  body: string
  mentions?: string[]
  itemId?: string
}

export interface BotGroupOutcome<T> {
  ok: boolean
  data?: T
  message?: string
  code?: string
}

function failureOf(result: { error?: string; code?: string }): BotGroupOutcome<never> {
  return { ok: false, message: result.error || result.code, code: result.code }
}

function tauriFailure(error: unknown): BotGroupOutcome<never> {
  const message = String(error)
  const match = message.match(/^([A-Z][A-Z0-9_]*):\s*(.*)$/)
  return match ? { ok: false, message: match[2], code: match[1] } : { ok: false, message }
}

async function desktop<T>(command: string, request?: unknown): Promise<BotGroupOutcome<T>> {
  try {
    const data = await invoke<T>(command, request === undefined ? undefined : { request })
    return { ok: true, data }
  } catch (error) {
    return tauriFailure(error)
  }
}

async function web<T>(
  work: () => Promise<{ success: boolean; data?: T; error?: string; code?: string }>
): Promise<BotGroupOutcome<T>> {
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

export function listBotGroups(): Promise<BotGroupOutcome<BotGroup[]>> {
  if (isTauriContext()) return desktop('bots_groups_list')
  return web(() => getJson<BotGroup[]>('/bots/groups'))
}

export function getBotGroup(id: string): Promise<BotGroupOutcome<BotGroupHome>> {
  if (isTauriContext()) return desktop('bots_groups_get', { id })
  return web(() => getJson<BotGroupHome>(`/bots/groups/${seg(id)}`))
}

export function createBotGroup(input: CreateBotGroupInput): Promise<BotGroupOutcome<BotGroup>> {
  if (isTauriContext()) return desktop('bots_groups_create', input)
  return web(() => postJsonOnce<BotGroup>('/bots/groups', input))
}

export function updateBotGroup(
  id: string,
  input: UpdateBotGroupInput
): Promise<BotGroupOutcome<BotGroup>> {
  if (isTauriContext()) return desktop('bots_groups_update', { id, ...input })
  return web(() => postJsonOnce<BotGroup>(`/bots/groups/${seg(id)}`, input))
}

export function deleteBotGroup(id: string): Promise<BotGroupOutcome<boolean>> {
  if (isTauriContext()) return desktop('bots_groups_delete', { id })
  return web(() => deleteJson<boolean>(`/bots/groups/${seg(id)}`))
}

export function sendBotGroupMessage(
  id: string,
  input: SendBotGroupMessageInput
): Promise<BotGroupOutcome<BotGroupMessage>> {
  if (isTauriContext()) return desktop('bots_groups_send', { id, ...input })
  return web(() => postJsonOnce<BotGroupMessage>(`/bots/groups/${seg(id)}/messages`, input))
}

export function retryBotGroupMessage(
  id: string,
  messageId: string,
  expectedFailedTargets: readonly string[]
): Promise<BotGroupOutcome<BotGroupMessage>> {
  if (isTauriContext()) {
    return desktop('bots_groups_retry', { id, messageId, expectedFailedTargets })
  }
  return web(() =>
    postJsonOnce<BotGroupMessage>(`/bots/groups/${seg(id)}/messages/${seg(messageId)}/retry`, {
      expectedFailedTargets
    })
  )
}

export function listBotGroupItems(id: string): Promise<BotGroupOutcome<BotItem[]>> {
  if (isTauriContext()) return desktop('bots_groups_items', { id })
  return web(() => getJson<BotItem[]>(`/bots/groups/${seg(id)}/items`))
}
