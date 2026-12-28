/**
 * Persistent failure-list indexing for manual group retry. The host reads
 * still-failed group deliveries straight from the dispatch queue and groups
 * them by original message, so refresh/restart always reflect the real queue
 * scope and never infer a retry target from a system failure note.
 */

import type { BotGroupFailedDelivery } from '@/lib/bot-groups-api'

/** Map original message id -> ordered, de-duplicated failed member slugs. */
export function failedTargetsByMessage(
  deliveries: readonly BotGroupFailedDelivery[] | undefined
): Map<string, string[]> {
  const byMessage = new Map<string, string[]>()
  for (const delivery of deliveries ?? []) {
    const sourceMessageId = delivery.sourceMessageId.trim()
    if (!sourceMessageId) continue
    const targets = byMessage.get(sourceMessageId) ?? []
    for (const raw of delivery.targetBotSlugs) {
      const target = raw.trim()
      if (target && !targets.includes(target)) targets.push(target)
    }
    if (targets.length > 0) byMessage.set(sourceMessageId, targets)
  }
  return byMessage
}
