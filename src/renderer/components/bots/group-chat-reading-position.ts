/**
 * In-memory reading anchors for group chats. One anchor per group survives
 * switching groups and remounting the panel during this app session; nothing
 * is persisted (no storage contract changes).
 */

export const GROUP_CHAT_BOTTOM_THRESHOLD_PX = 48

export interface GroupChatReadingAnchor {
  /** Fallback scroll offset in the messages viewport. */
  scrollTop: number
  /** First visible message id when layout geometry is measurable. */
  messageId: string | null
  /** Anchor message's top offset relative to the viewport at capture time. */
  offset: number
  /** True when the reader was at (or within the threshold of) the latest edge. */
  atLatest: boolean
}

const anchorsByGroup = new Map<string, GroupChatReadingAnchor>()

export function saveGroupChatReadingAnchor(groupId: string, anchor: GroupChatReadingAnchor): void {
  anchorsByGroup.set(groupId, anchor)
}

export function getGroupChatReadingAnchor(groupId: string): GroupChatReadingAnchor | undefined {
  return anchorsByGroup.get(groupId)
}

/** Test seam: forget every in-memory anchor. */
export function resetGroupChatReadingAnchorsForTesting(): void {
  anchorsByGroup.clear()
}

export function isNearLatestEdge(element: {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
}): boolean {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <=
    GROUP_CHAT_BOTTOM_THRESHOLD_PX
  )
}

function messageElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-group-message-id]'))
}

/** Capture the viewport's current reading anchor (nearest first visible message + fallback offset). */
export function captureGroupChatReadingAnchor(container: HTMLElement): GroupChatReadingAnchor {
  const atLatest = isNearLatestEdge(container)
  const containerRect = container.getBoundingClientRect()
  let messageId: string | null = null
  let offset = 0
  for (const element of messageElements(container)) {
    const rect = element.getBoundingClientRect()
    const measurable = rect.height > 0 || rect.top !== 0 || rect.bottom !== 0
    if (!measurable) continue
    if (rect.bottom <= containerRect.top + 1) continue
    messageId = element.dataset.groupMessageId ?? null
    offset = rect.top - containerRect.top
    break
  }
  return { scrollTop: container.scrollTop, messageId, offset, atLatest }
}

/**
 * Restore a saved anchor into the viewport. Prefers the anchored message
 * (center-less offset preserved) when layout geometry is measurable, else uses
 * the saved scroll offset.
 */
export function restoreGroupChatReadingAnchor(
  container: HTMLElement,
  anchor: GroupChatReadingAnchor
): void {
  if (anchor.atLatest) {
    container.scrollTop = container.scrollHeight
    return
  }
  let restored = false
  if (anchor.messageId) {
    const target = messageElements(container).find(
      (element) => element.dataset.groupMessageId === anchor.messageId
    )
    if (target) {
      const containerRect = container.getBoundingClientRect()
      const rect = target.getBoundingClientRect()
      const measurable = rect.height > 0 || rect.top !== 0 || rect.bottom !== 0
      if (measurable) {
        const topInContent = rect.top - containerRect.top + container.scrollTop
        container.scrollTop = Math.max(0, topInContent - anchor.offset)
        restored = true
      }
    }
  }
  if (!restored) {
    container.scrollTop = Math.max(0, anchor.scrollTop)
  }
}

/** Bring one loaded message into the middle of the messages viewport. */
export function scrollGroupMessageIntoView(container: HTMLElement, element: HTMLElement): boolean {
  if (typeof element.scrollIntoView === 'function') {
    element.scrollIntoView({ block: 'center', behavior: 'auto' })
    return true
  }
  const containerRect = container.getBoundingClientRect()
  const rect = element.getBoundingClientRect()
  const measurable = rect.height > 0 || rect.top !== 0 || rect.bottom !== 0
  if (!measurable) return false
  const topInContent = rect.top - containerRect.top + container.scrollTop
  const target = topInContent - Math.max(0, (container.clientHeight - rect.height) / 2)
  container.scrollTop = Math.max(0, target)
  return true
}
