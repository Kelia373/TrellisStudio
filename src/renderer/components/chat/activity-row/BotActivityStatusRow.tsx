import type { ToolCall } from '@/lib/acp-api'
import { ActivityStatusRow } from './ActivityStatusRow'
import { botItemToActivityRow, isBotItemToolCall } from './adapters/bot-item-activity'
import { isBotSendToolCall } from './adapters/bot-mail-activity'
import { botMemoryToActivityRow, isBotMemoryToolCall } from './adapters/bot-memory-activity'
import { BotSendActivityRow } from './BotSendActivityRow'

/**
 * One bot collaboration tool call rendered through the shared
 * `<ActivityStatusRow />` primitive: dispatch (`bot_send`), memory
 * (`bot_memory_save` / `bot_memory_forget`), or item (`bot_item_*`).
 */
export function BotActivityStatusRow({
  toolCall
}: {
  toolCall: ToolCall
}): React.JSX.Element | null {
  if (isBotSendToolCall(toolCall)) return <BotSendActivityRow toolCall={toolCall} />
  if (isBotMemoryToolCall(toolCall)) {
    return <ActivityStatusRow model={botMemoryToActivityRow(toolCall)} />
  }
  if (isBotItemToolCall(toolCall)) {
    return <ActivityStatusRow model={botItemToActivityRow(toolCall)} />
  }
  return null
}
