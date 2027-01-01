/**
 * Pure adapter mapping peer bot mail (and the `bot_send` tool call that
 * created it) into the main canvas's {@link ActivityRowModel}. No React and
 * no styles live here; only data shaping.
 */
import type { ToolCall } from '@/lib/acp-api'
import type { BotMail, BotMailMessageType, BotMailStatus } from '@/lib/bot-mail-api'
import type { BotView } from '@/lib/bots-api'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import type { ActivityRowDetail, ActivityRowModel, ActivityStatus } from '../activity-row.types'
import {
  parseJsonObject,
  pickString,
  recordOf,
  stringOf,
  toolResultRecords,
  unwrapMcpToolCall
} from './mcp-tool-unwrap'

/** Mail states understood by the adapter, including projected live phases. */
export type BotMailActivityStatus =
  | BotMailStatus
  | 'running'
  | 'delivering'
  | 'completed'
  | 'done'
  | 'failed'
  | 'timed_out'
  | 'nack'
  | 'needs_attention'
  | 'needs_you'

/** A BotMail plus optional live context gathered by the canvas wrapper. */
export interface BotMailActivitySource extends Omit<BotMail, 'status'> {
  status: BotMailActivityStatus
  /** Reply body pulled from the thread when the mail is answered. */
  replyBody?: string
  /** Failure reason pulled from the thread NACK notice. */
  failureReason?: string
  /** Error text reported by the tool call itself. */
  error?: string
}

export interface BotSendInput {
  toBotSlug?: string
  msgType?: BotMailMessageType | string
  subject?: string
  body?: string
  itemId?: string
  threadId?: string
  requestId?: string
}

export interface BotSendResult {
  mailId?: string
  threadId?: string
  status?: BotMailActivityStatus
  sessionId?: string
  toBotSlug?: string
  error?: string
}

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const BOT_SEND_MESSAGE_TYPES = new Set(['handoff', 'question', 'status'])
const BOT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const BOT_SLUG_MAX_LENGTH = 64

/** A recipient slug must be a real bot slug (lowercase letters, digits, single dashes). */
export function isValidBotSendTarget(toBotSlug: string | undefined): toBotSlug is string {
  return Boolean(
    toBotSlug && toBotSlug.length <= BOT_SLUG_MAX_LENGTH && BOT_SLUG_PATTERN.test(toBotSlug)
  )
}

function hasCanonicalBotSendShape(record: Record<string, unknown> | null): boolean {
  if (!record) return false
  const toBotSlug = pickString(record, ['to_bot_slug', 'toBotSlug'])
  const msgType = pickString(record, ['msg_type', 'msgType'])
  const hasSubjectOrBody = Boolean(pickString(record, ['subject', 'body']))
  return (
    isValidBotSendTarget(toBotSlug) &&
    Boolean(msgType && BOT_SEND_MESSAGE_TYPES.has(msgType.toLowerCase())) &&
    hasSubjectOrBody
  )
}

function normalizeActivityStatus(raw: string | undefined): BotMailActivityStatus | undefined {
  const status = raw?.trim().toLowerCase()
  if (!status) return undefined
  switch (status) {
    case 'queued':
    case 'pending':
      return 'queued'
    case 'delivered':
    case 'running':
    case 'delivering':
    case 'in_progress':
      return 'running'
    case 'replied':
    case 'completed':
    case 'done':
    case 'succeeded':
      return 'done'
    case 'nacked':
    case 'nack':
    case 'failed':
    case 'timed_out':
    case 'error':
      return 'failed'
    case 'needs_attention':
    case 'needs_you':
      return 'needs_attention'
    default:
      return undefined
  }
}

/** Extract the `bot_send` input fields from a tool call's raw input. */
export function extractBotSendInput(toolCall: ToolCall): BotSendInput | null {
  const { input } = unwrapMcpToolCall(toolCall)
  if (!input) return null
  const toBotSlug = pickString(input, ['to_bot_slug', 'toBotSlug', 'to'])
  const msgType = pickString(input, ['msg_type', 'msgType', 'type'])
  const subject = pickString(input, ['subject'])
  const body = pickString(input, ['body'])
  const itemId = pickString(input, ['item_id', 'itemId'])
  const threadId = pickString(input, ['thread_id', 'threadId'])
  const requestId = pickString(input, ['request_id', 'requestId'])
  if (!toBotSlug && !msgType && !subject && !body) return null
  return { toBotSlug, msgType, subject, body, itemId, threadId, requestId }
}

/**
 * True when the tool call is a real host `bot_send` call with a valid target
 * bot and message type, recognized across all engine envelopes by its
 * normalized name or by its canonical schema-shaped input. A call to another
 * tool whose loose `to`/`type`/`body` arguments happen to resemble peer mail
 * is not a bot dispatch, and a malformed `bot_send` call with no real target
 * bot is left as an ordinary tool card.
 */
export function isBotSendToolCall(toolCall: ToolCall): boolean {
  const unwrapped = unwrapMcpToolCall(toolCall)
  const title = toolCall.title?.trim().toLowerCase() ?? ''
  const named = unwrapped.toolName === 'bot_send' || title.includes('bot_send')
  const input = extractBotSendInput(toolCall)
  if (!isValidBotSendTarget(input?.toBotSlug)) return false
  if (!input?.msgType || !BOT_SEND_MESSAGE_TYPES.has(input.msgType.toLowerCase())) return false
  if (named) return true
  return hasCanonicalBotSendShape(unwrapped.input)
}

/** Extract the durable result payload returned by `bot_send`. */
export function extractBotSendResult(toolCall: ToolCall): BotSendResult | null {
  const records = toolResultRecords(toolCall)
  let error: string | undefined
  for (const record of records) {
    const mailId = pickString(record, ['mail_id', 'mailId'])
    const threadId = pickString(record, ['thread_id', 'threadId'])
    const rawStatus = pickString(record, ['status'])
    const status = normalizeActivityStatus(rawStatus)
    const sessionId = pickString(record, ['session_id', 'sessionId'])
    const toBotSlug = pickString(record, ['to_bot_slug', 'toBotSlug'])
    const recordError = pickString(record, ['error', 'message'])
    if (recordError && !error) error = recordError
    if (mailId || threadId || status) {
      return { mailId, threadId, status, sessionId, toBotSlug, error }
    }
  }
  if (error) return { error }
  const rawText = stringOf(toolCall.rawOutput)
  if (rawText && !parseJsonObject(rawText)) return { error: rawText }
  for (const item of toolCall.content ?? []) {
    const record = recordOf(item)
    const content = recordOf(record?.content)
    const text = stringOf(content?.text) ?? stringOf(record?.text)
    if (text && !parseJsonObject(text)) return { error: text }
  }
  return null
}

function isFailedStatus(status: BotMailActivityStatus): boolean {
  return status === 'nacked' || status === 'nack' || status === 'failed' || status === 'timed_out'
}

function isDoneStatus(status: BotMailActivityStatus): boolean {
  return status === 'replied' || status === 'completed' || status === 'done'
}

function mapStatus(mail: BotMailActivitySource): ActivityStatus {
  if (mail.msgType === 'nack' || isFailedStatus(mail.status)) return 'failed'
  if (isDoneStatus(mail.status)) return 'done'
  if (mail.status === 'delivered' || mail.status === 'running' || mail.status === 'delivering') {
    return 'running'
  }
  if (mail.status === 'needs_attention' || mail.status === 'needs_you') return 'needs_attention'
  return 'queued'
}

function mapVerb(mail: BotMailActivitySource, status: ActivityStatus): string {
  if (status === 'failed') return '派发失败'
  if (status === 'needs_attention') return '需要确认'
  if (mail.msgType === 'status') return '已同步'
  if (status === 'done') return '已回复'
  if (mail.msgType === 'question') return '已询问'
  return '已交给'
}

type MailTaskTypePresentation = {
  label: string
  glyph?: 'handoff' | 'question' | 'status'
}

const MAIL_TASK_TYPES: Record<string, MailTaskTypePresentation> = {
  handoff: { label: '移交任务', glyph: 'handoff' },
  question: { label: '询问', glyph: 'question' },
  status: { label: '状态同步', glyph: 'status' },
  reply: { label: '回复' },
  nack: { label: '拒绝' }
}

function taskTypeOf(mail: BotMailActivitySource): ActivityRowDetail['taskType'] | undefined {
  const raw = mail.msgType?.trim().toLowerCase()
  if (!raw) return undefined
  return { label: MAIL_TASK_TYPES[raw]?.label ?? raw, raw }
}

function taskGlyphOf(mail: BotMailActivitySource): 'handoff' | 'question' | 'status' | undefined {
  const raw = mail.msgType?.trim().toLowerCase()
  return MAIL_TASK_TYPES[raw]?.glyph
}

function sanitizeSummary(raw: string, mail: BotMailActivitySource): string {
  let text = raw.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  for (const sensitive of [mail.id, mail.threadId]) {
    if (!sensitive) continue
    text = text.split(sensitive).join('…')
  }
  text = text.replace(UUID_PATTERN, '…').replace(/\s+/g, ' ').trim()
  return text
}

function firstLine(text: string | undefined): string {
  if (!text) return ''
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  )
}

function elapsedMeta(mail: BotMailActivitySource, status: ActivityStatus): string | undefined {
  if (status !== 'done' && status !== 'failed') return undefined
  const delta = mail.updatedAt - mail.createdAt
  if (!Number.isFinite(delta) || delta < 1000) return undefined
  return `${Math.round(delta / 1000)}s`
}

function timeMeta(mail: BotMailActivitySource): string | undefined {
  if (!Number.isFinite(mail.createdAt) || mail.createdAt <= 0) return undefined
  return new Date(mail.createdAt).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit'
  })
}

function subjectName(mail: BotMailActivitySource, bots: readonly BotView[]): string {
  const matched = bots.find((bot) => bot.slug === mail.toBotSlug)
  return matched?.name?.trim() || mail.toBotSlug
}

/**
 * Map one BotMail / live mail phase into the canvas activity row model.
 *
 * Verbs follow the task type: `handoff` → 已交给, `question` → 已询问,
 * `status` → 已同步; terminal replies use 已回复. The expanded drawer carries
 * the task-type badge (移交任务 / 询问 / 状态同步) plus the body and failure
 * reason. Raw IDs live only in the expanded drawer's weak debug metadata,
 * never on the row.
 */
export function botMailToActivityRow(
  mail: BotMailActivitySource,
  bots: readonly BotView[]
): ActivityRowModel {
  const status = mapStatus(mail)
  const verb = mapVerb(mail, status)
  const subject = subjectName(mail, bots)
  const taskType = taskTypeOf(mail)
  const summary =
    sanitizeSummary(mail.subject, mail) ||
    sanitizeSummary(firstLine(mail.body), mail) ||
    taskType?.label ||
    ''

  const metaLines: string[] = []
  if (mail.id) metaLines.push(`Mail ID: ${mail.id}`)
  if (mail.threadId) metaLines.push(`Thread ID: ${mail.threadId}`)

  const body =
    status === 'done'
      ? (mail.replyBody ?? mail.body)
      : status === 'failed' && mail.msgType === 'nack'
        ? undefined
        : mail.body
  const error =
    status === 'failed'
      ? (mail.failureReason ?? mail.error ?? (mail.msgType === 'nack' ? mail.body : '派发失败'))
      : undefined

  const targetBot = bots.find((bot) => bot.slug === mail.toBotSlug)
  const sessionId = mail.sessionId
  const action =
    status === 'done' && targetBot && sessionId
      ? {
          label: '查看对话',
          onClick: () => {
            useBotWorkspaceStore.getState().openBotChat(targetBot, sessionId)
          }
        }
      : undefined

  const glyph = taskGlyphOf(mail)
  return {
    id: mail.id,
    kind: 'dispatch',
    status,
    verb,
    subject,
    summary,
    meta: elapsedMeta(mail, status) ?? timeMeta(mail),
    ...(glyph ? { glyph } : {}),
    detail: {
      ...(taskType ? { taskType } : {}),
      ...(body ? { body } : {}),
      ...(error ? { error } : {}),
      ...(metaLines.length > 0 ? { metaLines } : {})
    },
    ...(action ? { action } : {})
  }
}
