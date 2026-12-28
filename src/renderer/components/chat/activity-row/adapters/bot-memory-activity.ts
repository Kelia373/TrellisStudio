/**
 * Pure adapter mapping the host's `bot_memory_save` / `bot_memory_forget`
 * tool calls into the main canvas's {@link ActivityRowModel}. No React and no
 * styles live here; only data shaping.
 *
 * The row only ever shows a compact, single-line plain-text summary. Raw tool
 * JSON is never echoed, and a failed write hides the supplied fact/needle on
 * the row so a rejected credential cannot leak through the chat surface.
 */
import type { ToolCall } from '@/lib/acp-api'
import type { ActivityRowModel, ActivityStatus } from '../activity-row.types'
import {
  parseJsonObject,
  pickString,
  recordOf,
  stringOf,
  unwrapMcpToolCall
} from './mcp-tool-unwrap'

export type BotMemoryOperation = 'save' | 'forget'

export interface BotMemoryInput {
  operation: BotMemoryOperation
  fact?: string
  topic?: string
  detail?: string
  needle?: string
}

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const SECRET_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g

function operationFromTitle(title: string | undefined): BotMemoryOperation | null {
  const normalized = title?.trim().toLowerCase() ?? ''
  if (!normalized) return null
  if (normalized.includes('bot_memory_save')) return 'save'
  if (normalized.includes('bot_memory_forget')) return 'forget'
  return null
}

function operationFromInput(record: Record<string, unknown> | null): BotMemoryOperation | null {
  if (!record) return null
  if (stringOf(record.fact)) return 'save'
  if (stringOf(record.needle)) return 'forget'
  return null
}

function operationOf(toolCall: ToolCall): BotMemoryOperation | null {
  const unwrapped = unwrapMcpToolCall(toolCall)
  if (unwrapped.toolName === 'bot_memory_save') return 'save'
  if (unwrapped.toolName === 'bot_memory_forget') return 'forget'
  return operationFromTitle(toolCall.title) ?? operationFromInput(unwrapped.input)
}

/** True when the call is one of the host's two bot memory tools. */
export function isBotMemoryToolCall(toolCall: ToolCall): boolean {
  return operationOf(toolCall) !== null
}

/** Extract the memory tool's input fields from a tool call's raw input. */
export function extractBotMemoryInput(toolCall: ToolCall): BotMemoryInput | null {
  const operation = operationOf(toolCall)
  if (!operation) return null
  const record = unwrapMcpToolCall(toolCall).input
  const fact = pickString(record, ['fact'])
  const topic = pickString(record, ['topic'])
  const detail = pickString(record, ['detail'])
  const needle = pickString(record, ['needle'])
  return {
    operation,
    ...(fact ? { fact } : {}),
    ...(topic ? { topic } : {}),
    ...(detail ? { detail } : {}),
    ...(needle ? { needle } : {})
  }
}

function mapStatus(toolCall: ToolCall): ActivityStatus {
  const status = toolCall.status?.trim().toLowerCase()
  if (status === 'pending' || status === 'in_progress') return 'running'
  if (status === 'failed' || status === 'error') return 'failed'
  return 'done'
}

function mapVerb(operation: BotMemoryOperation, status: ActivityStatus): string {
  if (status === 'failed') return '记忆写入失败'
  if (status === 'running') {
    return operation === 'save' ? '正在记录记忆' : '正在遗忘记忆'
  }
  return operation === 'save' ? '已记住' : '已遗忘'
}

function sanitizeSummary(raw: string): string {
  return raw.replace(/\s+/g, ' ').replace(UUID_PATTERN, '…').replace(SECRET_PATTERN, '••••').trim()
}

function normalizeTopic(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const base = raw
    .trim()
    .replace(/^memory[/\\]+/i, '')
    .replace(/\.md$/i, '')
  const lastSlash = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'))
  const topic = (lastSlash >= 0 ? base.slice(lastSlash + 1) : base).trim()
  return topic.length > 0 ? topic : undefined
}

function errorFromRecord(record: Record<string, unknown> | null): string | undefined {
  return pickString(record, ['error', 'message', 'stderr'])
}

function extractError(toolCall: ToolCall): string | undefined {
  const raw = toolCall.rawOutput
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed) {
      const parsed = parseJsonObject(trimmed)
      if (parsed) {
        const error = errorFromRecord(parsed)
        if (error) return error
      } else if (!trimmed.startsWith('{')) {
        return trimmed
      }
    }
  } else {
    const error = errorFromRecord(recordOf(raw))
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
      const error = errorFromRecord(parsed)
      if (error) return error
    } else if (!text.trim().startsWith('{')) {
      return text
    }
  }
  return undefined
}

/**
 * Map one `bot_memory_save` / `bot_memory_forget` tool call into the canvas
 * activity row model:
 *
 * - running → `正在记录记忆` / `正在遗忘记忆` with the single-line fact/needle
 * - done → `已记住` with the fact summary (plus a `#topic` light tag) or
 *   `已遗忘` with the needle summary
 * - failed → `记忆写入失败`, the supplied text hidden from the main row, and
 *   the error reason available in the expanded drawer
 */
export function botMemoryToActivityRow(toolCall: ToolCall): ActivityRowModel {
  const input = extractBotMemoryInput(toolCall) ?? { operation: 'save' as const }
  const operation = input.operation
  const status = mapStatus(toolCall)
  const verb = mapVerb(operation, status)
  const rawSummary = operation === 'save' ? input.fact : input.needle
  const summary = status === 'failed' ? '' : sanitizeSummary(rawSummary ?? '')
  const topic = normalizeTopic(input.topic)
  const error = status === 'failed' ? (extractError(toolCall) ?? '记忆写入失败') : undefined

  return {
    id: toolCall.toolCallId || `bot-memory-${operation}`,
    kind: 'memory',
    status,
    verb,
    subject: '',
    summary,
    ...(status === 'done' && topic ? { meta: `#${topic}` } : {}),
    ...(error ? { detail: { error } } : {})
  }
}
