/**
 * Live status helpers for a running turn's activity header.
 *
 * Pure data shaping: no React and no store access. The header summarizes what
 * the turn is doing right now (reading/thinking/calling a tool) and how long
 * it has been running, while the completed state folds to `Worked for …`.
 */
import type { ToolCall } from '@/lib/acp-api'
import type { TimelineItem } from './chat-timeline'
import { isToolCallRunning } from './tool-call-summary'

function positive(timestamp: number | undefined): number | null {
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
    ? timestamp
    : null
}

/** Earliest positive timestamp among the turn's steps, or null. */
export function earliestTurnTimestamp(items: readonly TimelineItem[]): number | null {
  let earliest: number | null = null
  const consider = (value: number | null): void => {
    if (value !== null && (earliest === null || value < earliest)) earliest = value
  }
  for (const item of items) {
    if (item.kind === 'tool') {
      consider(positive(item.tool.timestamp))
    } else if (item.kind === 'thought-group') {
      for (const message of item.messages) consider(positive(message.timestamp))
    } else if (item.kind === 'message') {
      consider(positive(item.message.timestamp))
    } else if (item.kind === 'bot-status') {
      for (const tool of item.tools) consider(positive(tool.timestamp))
    } else if (item.kind === 'switch') {
      consider(positive(item.switch.timestamp))
    }
  }
  return earliest
}

function toolLabel(tool: ToolCall): string {
  const title = tool.title?.trim()
  if (title) return title
  const kind = tool.kind?.trim()
  return kind ? kind.replace(/_/g, ' ') : 'tool'
}

/** What the active turn is doing right now: compaction, thinking, or a tool. */
export function describeActiveTurn(
  items: readonly TimelineItem[],
  statusLine?: string | null
): string {
  const line = statusLine?.trim()
  if (line) return line
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!
    if (item.kind === 'tool') {
      if (isToolCallRunning(item.tool)) return `Calling ${toolLabel(item.tool)}…`
      continue
    }
    if (item.kind === 'thought-group') {
      if (item.messages.some((message) => message.streaming)) return 'Thinking…'
      continue
    }
    if (item.kind === 'message' && item.message.role === 'agent' && item.message.streaming) {
      return 'Working…'
    }
  }
  // A running tool can precede trailing non-streaming thoughts/narration.
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!
    if (item.kind === 'tool' && isToolCallRunning(item.tool)) {
      return `Calling ${toolLabel(item.tool)}…`
    }
  }
  if (items.some((item) => item.kind === 'thought-group')) return 'Thinking…'
  return 'Working…'
}
