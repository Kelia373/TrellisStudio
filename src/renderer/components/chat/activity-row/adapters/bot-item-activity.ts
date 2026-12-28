/**
 * Pure adapter mapping the host's `bot_item_*` tool calls into the main
 * canvas's {@link ActivityRowModel}. No React and no styles live here; only
 * data shaping.
 *
 * The row shows one compact, single-line summary. Raw tool JSON is never
 * echoed, and a failed call hides the supplied item text from the row while
 * keeping the error reason behind the expansion drawer.
 */
import type { ToolCall } from '@/lib/acp-api'
import type { ActivityRowModel, ActivityStatus } from '../activity-row.types'
import {
  parseJsonObject,
  pickString,
  recordOf,
  stringOf,
  toolResultRecords,
  unwrapMcpToolCall
} from './mcp-tool-unwrap'

export type BotItemOperation = 'add' | 'set' | 'snooze' | 'done' | 'cancel' | 'comment'

export interface BotItemInput {
  operation: BotItemOperation
  id?: string
  title?: string
  status?: string
  waitingNote?: string
  body?: string
  note?: string
  doneMeans?: string
  description?: string
}

export interface BotItemResult {
  id?: string
  number?: number | string
  title?: string
  status?: string
  waitingNote?: string
  error?: string
}

const ITEM_TOOLS: ReadonlyArray<readonly [string, BotItemOperation]> = [
  ['bot_item_add', 'add'],
  ['bot_item_set', 'set'],
  ['bot_item_snooze', 'snooze'],
  ['bot_item_done', 'done'],
  ['bot_item_cancel', 'cancel'],
  ['bot_item_comment', 'comment']
]

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const UUID_TEST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SECRET_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g

const STATUS_LABELS: Record<string, string> = {
  planned: '已计划',
  in_progress: '进行中',
  waiting: '等待中',
  snoozed: '已暂缓',
  needs_you: '需要你确认',
  done: '已完成',
  cancelled: '已取消'
}

function operationFromTitle(title: string | undefined): BotItemOperation | null {
  const normalized = title?.trim().toLowerCase() ?? ''
  if (!normalized) return null
  for (const [name, operation] of ITEM_TOOLS) {
    if (normalized.includes(name)) return operation
  }
  return null
}

function operationOf(toolCall: ToolCall): BotItemOperation | null {
  const { toolName } = unwrapMcpToolCall(toolCall)
  if (toolName) {
    for (const [name, operation] of ITEM_TOOLS) {
      if (toolName === name) return operation
    }
  }
  return operationFromTitle(toolCall.title)
}

/** True when the call is one of the host's `bot_item_*` tools. */
export function isBotItemToolCall(toolCall: ToolCall): boolean {
  return operationOf(toolCall) !== null
}

/** Extract the item tool's input fields from a tool call's raw input. */
export function extractBotItemInput(toolCall: ToolCall): BotItemInput | null {
  const operation = operationOf(toolCall)
  if (!operation) return null
  const record = unwrapMcpToolCall(toolCall).input
  const id = pickString(record, ['id', 'itemId', 'item_id'])
  const title = pickString(record, ['title'])
  const status = pickString(record, ['status'])
  const waitingNote = pickString(record, ['waitingNote', 'waiting_note'])
  const body = pickString(record, ['body', 'comment'])
  const note = pickString(record, ['note'])
  const doneMeans = pickString(record, ['doneMeans', 'done_means'])
  const description = pickString(record, ['description'])
  return {
    operation,
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(waitingNote ? { waitingNote } : {}),
    ...(body ? { body } : {}),
    ...(note ? { note } : {}),
    ...(doneMeans ? { doneMeans } : {}),
    ...(description ? { description } : {})
  }
}

function numberField(record: Record<string, unknown>): number | string | undefined {
  for (const key of ['number', 'itemNumber', 'item_number']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return value.trim()
  }
  return undefined
}

function itemFieldsFromRecord(record: Record<string, unknown>): BotItemResult | null {
  const id = pickString(record, ['id', 'itemId', 'item_id'])
  const number = numberField(record)
  const title = pickString(record, ['title'])
  const status = pickString(record, ['status'])
  if (!id && number === undefined && !title && !status) return null
  const waitingNote = pickString(record, ['waitingNote', 'waiting_note'])
  return {
    ...(id ? { id } : {}),
    ...(number !== undefined ? { number } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(waitingNote ? { waitingNote } : {})
  }
}

/** Extract the item identity/title from the tool result carried in content/rawOutput. */
export function extractBotItemResult(toolCall: ToolCall): BotItemResult | null {
  const records = toolResultRecords(toolCall)
  for (const record of records) {
    const nested = recordOf(record.item)
    if (nested) {
      const item = itemFieldsFromRecord(nested)
      if (item) return item
    }
    const error = pickString(record, ['error', 'message', 'stderr'])
    if (error) return { error }
    // `bot_item_add` returns a flat `BotItem` (with `botSlug`) instead of `{item}`.
    if (pickString(record, ['botSlug', 'bot_slug']) || pickString(record, ['doneMeans'])) {
      const item = itemFieldsFromRecord(record)
      if (item) return item
    }
  }
  return null
}

function mapStatus(toolCall: ToolCall): ActivityStatus {
  const status = toolCall.status?.trim().toLowerCase()
  if (status === 'pending' || status === 'in_progress') return 'running'
  if (status === 'failed' || status === 'error') return 'failed'
  return 'done'
}

function mapVerb(operation: BotItemOperation, status: ActivityStatus): string {
  if (operation === 'add') {
    if (status === 'failed') return '创建事项失败'
    if (status === 'running') return '正在创建事项'
    return '已创建事项'
  }
  if (operation === 'set') {
    if (status === 'failed') return '更新事项失败'
    if (status === 'running') return '正在更新事项'
    return '已更新事项'
  }
  if (operation === 'snooze') {
    if (status === 'failed') return '暂缓事项失败'
    if (status === 'running') return '正在暂缓事项'
    return '已暂缓事项'
  }
  if (operation === 'done') {
    if (status === 'failed') return '结单失败'
    if (status === 'running') return '正在结单'
    return '已结单'
  }
  if (operation === 'cancel') {
    if (status === 'failed') return '取消事项失败'
    if (status === 'running') return '正在取消事项'
    return '已取消事项'
  }
  if (status === 'failed') return '评论失败'
  if (status === 'running') return '正在添加评论'
  return '已评论'
}

function sanitizeSummary(raw: string): string {
  return raw.replace(/\s+/g, ' ').replace(UUID_PATTERN, '…').replace(SECRET_PATTERN, '••••').trim()
}

function statusLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  return STATUS_LABELS[raw.trim().toLowerCase()]
}

/** Short `#N` subject; prefer the backend's stable global item number. */
function itemRef(id: string | undefined, number?: number | string): string {
  const short = typeof number === 'number' ? String(number) : number?.trim()
  if (short && /^\d+$/.test(short)) return `#${short}`
  const trimmed = id?.trim()
  if (!trimmed) return ''
  if (/^\d+$/.test(trimmed)) return `#${trimmed}`
  if (trimmed.startsWith('#')) return trimmed
  if (UUID_TEST.test(trimmed)) return `#${trimmed.slice(0, 8)}`
  const leaf = trimmed.split(/[:/]/).pop() ?? trimmed
  return `#${leaf.length > 16 ? leaf.slice(0, 16) : leaf}`
}

function extractError(toolCall: ToolCall): string | undefined {
  const raw = toolCall.rawOutput
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed) {
      const parsed = parseJsonObject(trimmed)
      if (parsed) {
        const error = pickString(parsed, ['error', 'message', 'stderr'])
        if (error) return error
      } else if (!trimmed.startsWith('{')) {
        return trimmed
      }
    }
  } else {
    const record = recordOf(raw)
    const error = pickString(record, ['error', 'message', 'stderr'])
    if (error) return error
  }
  for (const item of toolCall.content ?? []) {
    const record = recordOf(item)
    if (!record) continue
    const content = recordOf(record.content)
    const text = stringOf(content?.text) ?? stringOf(record.text) ?? stringOf(record.output) ?? ''
    if (!text) continue
    const parsed = parseJsonObject(text)
    if (parsed) {
      const error = pickString(parsed, ['error', 'message', 'stderr'])
      if (error) return error
    } else if (!text.trim().startsWith('{')) {
      return text
    }
  }
  return undefined
}

function summaryFor(
  operation: BotItemOperation,
  input: BotItemInput,
  result: BotItemResult | null
): string {
  const title = sanitizeSummary(input.title ?? result?.title ?? '')
  if (operation === 'add') return title || '新事项'
  if (operation === 'set') {
    const label = statusLabel(input.status ?? result?.status)
    if (label) return label
    return title || '状态更新'
  }
  if (operation === 'snooze') return title || '已暂缓'
  if (operation === 'done') return title || '已完成'
  if (operation === 'cancel') {
    const note = sanitizeSummary(input.note ?? '')
    return note || title || '已取消'
  }
  const body = sanitizeSummary(input.body ?? '')
  return body || title || '评论'
}

/**
 * Map one `bot_item_*` tool call into the canvas activity row model:
 *
 * - running → present-tense verb (`正在创建事项` …)
 * - done → 已创建事项 / 已更新事项 / 已结单 / 已取消事项 / 已评论
 * - failed → a generic failure row with the supplied item text hidden from the
 *   main row and the error reason available in the expanded drawer
 */
const PLACEHOLDER_SUMMARIES = new Set([
  '',
  '新事项',
  '状态更新',
  '已完成',
  '已取消',
  '评论',
  '已暂缓'
])

/**
 * A completed/running `bot_item_*` row with no stable `#N`/item identity and
 * only a generic placeholder summary is a shell duplicate of the same action.
 * Real rows (with a number/id) and failed rows stay visible.
 */
export function isPlaceholderBotItemToolCall(toolCall: ToolCall): boolean {
  if (!isBotItemToolCall(toolCall)) return false
  const row = botItemToActivityRow(toolCall)
  if (row.status === 'failed') return false
  if (row.subject.trim().length > 0) return false
  return PLACEHOLDER_SUMMARIES.has(row.summary.trim())
}

export function botItemToActivityRow(toolCall: ToolCall): ActivityRowModel {
  const input = extractBotItemInput(toolCall) ?? { operation: 'add' as const }
  const result = extractBotItemResult(toolCall)
  const operation = input.operation
  const status = mapStatus(toolCall)
  const verb = mapVerb(operation, status)
  const id = input.id ?? result?.id
  const summary = status === 'failed' ? '' : summaryFor(operation, input, result)
  const error =
    status === 'failed'
      ? (result?.error ?? extractError(toolCall) ?? `${verb}，请查看详情`)
      : undefined

  return {
    id: toolCall.toolCallId || `bot-item-${operation}`,
    kind: 'item',
    status,
    verb,
    subject: itemRef(id, result?.number),
    summary,
    ...(error ? { detail: { error } } : {})
  }
}
