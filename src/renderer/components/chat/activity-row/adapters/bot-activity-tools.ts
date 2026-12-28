/**
 * Shared classification for bot collaboration tool calls whose activity rows
 * are lifted out of the "Worked for" disclosure into the exposed main-canvas
 * status section.
 */
import type { ToolCall } from '@/lib/acp-api'
import { isBotItemToolCall } from './bot-item-activity'
import { isBotSendToolCall } from './bot-mail-activity'
import { isBotMemoryToolCall } from './bot-memory-activity'

/** True for a `bot_send`, `bot_memory_*`, or `bot_item_*` tool call. */
export function isBotActivityToolCall(toolCall: ToolCall): boolean {
  return isBotSendToolCall(toolCall) || isBotMemoryToolCall(toolCall) || isBotItemToolCall(toolCall)
}
