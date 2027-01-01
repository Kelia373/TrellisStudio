/**
 * Engine-agnostic MCP tool-call unwrapping for the bot collaboration tools.
 *
 * The same host tool arrives with different envelopes depending on the engine:
 *
 * - Antigravity: `title` is `call_mcp_tool` and `rawInput` is
 *   `{ ServerName, ToolName, Arguments }`.
 * - Claude Code: `mcp__troupe__bot_send` / `mcp__trellis__bot_send`; bot
 *   sessions may carry a token-scoped server name such as
 *   `mcp__troupe_bot_ab12cd34__bot_send`.
 * - Codex: `troupe:bot_send` or the bare `bot_send`.
 * - OpenCode: `troupe_bot_send`, sometimes with a JSON-string `rawInput` and a
 *   JSON-string `content` result.
 *
 * This module is pure data shaping: no React, no store access, no styles.
 */
import type { ToolCall } from '@/lib/acp-api'

export interface UnwrappedMcpToolCall {
  /** Bare host tool name, e.g. `bot_send`, when recognized. */
  toolName?: string
  /** MCP server name (`troupe` / `trellis`) when presented in a wrapper. */
  serverName?: string
  /** True when the call used Antigravity's `call_mcp_tool` envelope. */
  wrapped: boolean
  /** Real arguments object (with `Arguments` unwrapped when present). */
  input: Record<string, unknown> | null
  /** The top-level raw-input object before unwrapping. */
  raw: Record<string, unknown> | null
}

const KNOWN_TOOL_NAMES = [
  'bot_send',
  'bot_reply',
  'bot_list',
  'bot_item_add',
  'bot_item_set',
  'bot_item_done',
  'bot_item_cancel',
  'bot_item_comment',
  'bot_item_list',
  'bot_item_show',
  'bot_memory_save',
  'bot_memory_forget'
] as const

const KNOWN_TOOL_PATTERN = new RegExp(`(${KNOWN_TOOL_NAMES.join('|')})`, 'i')

export function recordOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

export function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function pickString(
  record: Record<string, unknown> | null,
  keys: readonly string[]
): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = stringOf(record[key])
    if (value) return value
  }
  return undefined
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const attempts = [trimmed]
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start && (start > 0 || end < trimmed.length - 1)) {
    attempts.push(trimmed.slice(start, end + 1))
  }
  for (const attempt of attempts) {
    try {
      return recordOf(JSON.parse(attempt))
    } catch {
      // Not JSON; keep trying the next candidate.
    }
  }
  return null
}

function inputRecord(toolCall: ToolCall): Record<string, unknown> | null {
  const raw = toolCall.rawInput
  if (typeof raw === 'string') return parseJsonObject(raw)
  return recordOf(raw)
}

/** Normalize an engine-prefixed tool name to a bare host tool name. */
export function normalizeToolName(raw: string | undefined): string | undefined {
  const normalized = raw?.trim().toLowerCase() ?? ''
  if (!normalized) return undefined
  const exact = KNOWN_TOOL_NAMES.find((name) => name === normalized)
  if (exact) return exact
  const match = normalized.match(KNOWN_TOOL_PATTERN)
  return match?.[1]?.toLowerCase()
}

function titleCandidates(toolCall: ToolCall): string[] {
  const values: string[] = []
  const title = stringOf(toolCall.title)
  if (title) values.push(title)
  const name = stringOf((toolCall as { name?: unknown }).name)
  if (name) values.push(name)
  return values
}

function wrapperArguments(raw: Record<string, unknown> | null): unknown {
  if (!raw) return undefined
  for (const key of ['Arguments', 'arguments', 'args']) {
    if (key in raw) return raw[key]
  }
  return undefined
}

function unwrapArgumentsValue(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') return parseJsonObject(value)
  return recordOf(value)
}

/**
 * Unwrap one tool call across all engines. Returns the normalized host tool
 * name and the real arguments object. Non-MCP calls still return their raw
 * input record with `toolName` undefined.
 */
export function unwrapMcpToolCall(toolCall: ToolCall): UnwrappedMcpToolCall {
  const raw = inputRecord(toolCall)
  const titles = titleCandidates(toolCall)
  const rawToolName = pickString(raw, ['ToolName', 'toolName', 'tool_name', 'name'])
  const rawServerName = pickString(raw, ['ServerName', 'serverName', 'server_name'])
  const argsValue = wrapperArguments(raw)
  const titleIsMcpWrapper = titles.some((title) => title.toLowerCase().includes('call_mcp_tool'))
  const wrapped =
    titleIsMcpWrapper ||
    (argsValue !== undefined &&
      (rawToolName !== undefined ||
        rawServerName !== undefined ||
        titles.some((title) => title.toLowerCase().includes('mcp'))))

  let toolName: string | undefined
  let input: Record<string, unknown> | null = raw
  if (wrapped) {
    toolName =
      normalizeToolName(rawToolName) ??
      titles.map(normalizeToolName).find((value) => value !== undefined)
    input = unwrapArgumentsValue(argsValue) ?? raw
  } else {
    toolName = titles.map(normalizeToolName).find((value) => value !== undefined)
  }

  return {
    toolName,
    ...(rawServerName ? { serverName: rawServerName } : {}),
    wrapped,
    input,
    raw
  }
}

/**
 * Recursively collect JSON-object records out of a tool result carried in
 * `rawOutput` or `content` (including JSON text nested in content blocks).
 */
export function collectMcpOutputRecords(
  value: unknown,
  out: Record<string, unknown>[] = [],
  depth = 0
): Record<string, unknown>[] {
  if (depth > 6 || value == null) return out
  if (typeof value === 'string') {
    const parsed = parseJsonObject(value)
    if (parsed) {
      out.push(parsed)
      collectMcpOutputRecords(parsed, out, depth + 1)
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMcpOutputRecords(item, out, depth + 1)
    return out
  }
  const record = recordOf(value)
  if (!record) return out
  out.push(record)
  for (const key of ['content', 'output', 'result', 'value', 'data', 'text', 'stdout', 'body']) {
    if (key in record) collectMcpOutputRecords(record[key], out, depth + 1)
  }
  return out
}

/** All structured result records of a tool call, from rawOutput and content. */
export function toolResultRecords(toolCall: ToolCall): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = []
  collectMcpOutputRecords(toolCall.rawOutput, records)
  for (const item of toolCall.content ?? []) collectMcpOutputRecords(item, records)
  return records
}
