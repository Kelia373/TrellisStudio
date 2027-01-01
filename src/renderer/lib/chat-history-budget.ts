/**
 * Byte-budget accounting for renderer-side chat history (Item #270).
 *
 * Chat transcripts and their cached host payloads used to be bounded by fixed
 * item counts (300 messages / 500 tool calls / 3 inactive payloads / 8 pinned
 * payloads). Counts punish dense conversations with unnecessary truncation and
 * let a handful of very large messages or tool payloads still exhaust the
 * WebView heap. Everything here measures the actual serialized UTF-8 JSON
 * footprint of the retained records instead, including JSON string escaping
 * (`\\`, `\"`, control characters), so one global byte budget can cover every
 * session and every cache entry.
 */

import type { AvailableCommand, PlanEntry, ToolCall } from '@/lib/acp-api'
import type { AgentSwitchRecord, SessionPayload } from '@/lib/acp-history-persistence'
import type { ChatMessage } from '@/stores/acp-store/types'

/** Global live transcript byte budget across every session in the store. */
export const CHAT_TRANSCRIPT_BYTE_BUDGET = 64 * 1024 * 1024

/** Global byte budget across every cached full session payload. */
export const CHAT_PAYLOAD_CACHE_BYTE_BUDGET = 32 * 1024 * 1024

/**
 * Global byte budget for the renderer's persisted tool-call mirror projection.
 * Replaces the old fixed 500-call slice; low-volume sessions keep every call
 * while a huge session is still bounded by payload size, not call count.
 */
export const PERSISTED_TOOL_CALLS_TOTAL_BYTE_BUDGET = 8 * 1024 * 1024

let transcriptBudgetOverride: number | null = null
let payloadCacheBudgetOverride: number | null = null

export function transcriptByteBudget(): number {
  return transcriptBudgetOverride ?? CHAT_TRANSCRIPT_BYTE_BUDGET
}

export function payloadCacheByteBudget(): number {
  return payloadCacheBudgetOverride ?? CHAT_PAYLOAD_CACHE_BYTE_BUDGET
}

/** Test-only: override the live transcript global budget. `null` restores the default. */
export function _setTranscriptByteBudgetForTesting(bytes: number | null): void {
  transcriptBudgetOverride = bytes
}

/** Test-only: override the payload-cache global budget. `null` restores the default. */
export function _setPayloadCacheByteBudgetForTesting(bytes: number | null): void {
  payloadCacheBudgetOverride = bytes
}

/** Test-only: restore both byte budgets to their production defaults. */
export function _resetChatHistoryBudgetForTesting(): void {
  transcriptBudgetOverride = null
  payloadCacheBudgetOverride = null
}

/** UTF-8 byte length of a JS string without allocating an encoded buffer. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Exact UTF-8 byte length of a JSON string literal, matching `JSON.stringify`
 * for every code unit: quotes and backslashes double, short control escapes
 * (`\b \t \n \f \r`) take two bytes, other C0 controls take six (`\u00xx`),
 * lone surrogates take six (`\udxxx`), and valid surrogate pairs take four.
 */
export function jsonStringByteLength(text: string): number {
  let bytes = 2 // the opening and closing quotes
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      code === 0x22 || // "
      code === 0x5c || // \
      code === 0x08 || // \b
      code === 0x09 || // \t
      code === 0x0a || // \n
      code === 0x0c || // \f
      code === 0x0d // \r
    ) {
      bytes += 2
      continue
    }
    if (code < 0x20) {
      bytes += 6 // \u00xx
      continue
    }
    if (code < 0x80) {
      bytes += 1
      continue
    }
    if (code < 0x800) {
      bytes += 2
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 6 // lone high surrogate: JSON.stringify escapes it
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6 // lone low surrogate
      continue
    }
    bytes += 3
  }
  return bytes
}

const objectBytesCache = new WeakMap<object, number>()

/**
 * Serialized UTF-8 JSON byte footprint over own enumerable data properties.
 * Strings and keys are measured through the exact JSON escape rules, so a
 * backslash-heavy or control-character payload is not under-counted. It
 * deliberately does NOT call `JSON.stringify` on arbitrary objects: agent
 * payloads may carry custom `toJSON` hooks with observable cost (Item #268
 * counts those), and budget accounting must stay side-effect free. Circular
 * references are measured conservatively (0 for the back-edge) instead of
 * throwing.
 */
function measuredJsonBytes(value: unknown, seen: Set<object>): number {
  if (value === null) return 4
  switch (typeof value) {
    case 'string':
      return jsonStringByteLength(value)
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4
    case 'boolean':
      return value ? 4 : 5
    case 'bigint':
      return jsonStringByteLength(value.toString())
    case 'undefined':
    case 'function':
    case 'symbol':
      return 0
    case 'object':
      break
    default:
      return 0
  }
  const object = value as object
  if (seen.has(object)) return 0
  if (object instanceof Date) return jsonStringByteLength(object.toISOString())
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      let bytes = 2
      for (let i = 0; i < object.length; i += 1) {
        if (i > 0) bytes += 1
        const item = object[i]
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          bytes += 4
        } else {
          bytes += measuredJsonBytes(item, seen)
        }
      }
      return bytes
    }
    let bytes = 2
    let count = 0
    for (const key of Object.keys(object)) {
      const entry = (object as Record<string, unknown>)[key]
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
        continue
      }
      if (count > 0) bytes += 1
      count += 1
      bytes += jsonStringByteLength(key) + 1 + measuredJsonBytes(entry, seen)
    }
    return bytes
  } finally {
    seen.delete(object)
  }
}

/**
 * Measured serialized UTF-8 bytes of one immutable transcript record. Record
 * objects are cached in a WeakMap because the store allocates new objects on
 * every update: unchanged history is measured once, while each new streaming
 * bubble or tool call is measured once per mutation.
 */
export function estimateRecordBytes(value: unknown): number {
  if (value === null || value === undefined) return 0
  if (typeof value !== 'object') return measuredJsonBytes(value, new Set())
  const object = value as object
  const cached = objectBytesCache.get(object)
  if (cached !== undefined) return cached
  const bytes = measuredJsonBytes(value, new Set())
  objectBytesCache.set(object, bytes)
  return bytes
}

export function estimateMessageBytes(message: ChatMessage): number {
  return estimateRecordBytes(message)
}

export function estimateToolCallBytes(toolCall: ToolCall): number {
  return estimateRecordBytes(toolCall)
}

export function estimateMessagesBytes(messages: readonly ChatMessage[] | undefined): number {
  if (!messages || messages.length === 0) return 0
  let total = 0
  for (const message of messages) total += estimateMessageBytes(message)
  return total
}

export function estimateToolCallsBytes(toolCalls: readonly ToolCall[] | undefined): number {
  if (!toolCalls || toolCalls.length === 0) return 0
  let total = 0
  for (const call of toolCalls) total += estimateToolCallBytes(call)
  return total
}

export interface TranscriptMemorySnapshot {
  messages?: ChatMessage[]
  toolCalls?: ToolCall[]
  agentSwitches?: AgentSwitchRecord[]
  plans?: PlanEntry[]
  commands?: AvailableCommand[]
}

function estimateListBytes<T>(list: readonly T[] | undefined): number {
  return list && list.length > 0 ? estimateRecordBytes(list) : 0
}

/** Measured UTF-8 JSON bytes of one session's in-memory transcript maps. */
export function estimateTranscriptBytes(snapshot: TranscriptMemorySnapshot): number {
  return (
    estimateMessagesBytes(snapshot.messages) +
    estimateToolCallsBytes(snapshot.toolCalls) +
    estimateListBytes(snapshot.agentSwitches) +
    estimateListBytes(snapshot.plans) +
    estimateListBytes(snapshot.commands)
  )
}

/** Measured UTF-8 JSON bytes of one cached host session payload. */
export function estimatePayloadBytes(payload: SessionPayload | undefined): number {
  if (!payload) return 0
  return (
    estimateMessagesBytes(payload.messages) +
    estimateToolCallsBytes(payload.toolCalls) +
    estimateListBytes(payload.switches) +
    estimateListBytes(payload.plan) +
    estimateListBytes(payload.commands) +
    estimateRecordBytes(payload.metadata)
  )
}
