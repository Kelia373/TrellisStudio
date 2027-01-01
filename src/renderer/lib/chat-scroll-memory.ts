/**
 * Minimal scroll memory for cold-unmounted chat panels (Item #269).
 *
 * Keyed by the tab's stable mountKey (survives placeholder -> real session id
 * remaps), bounded so closed chats never grow the heap. The draft lives in the
 * existing composer persistence; this module only carries reading position.
 */

export interface ChatScrollMemory {
  scrollTop: number
  atBottom: boolean
}

export const CHAT_SCROLL_MEMORY_LIMIT = 64

const memory = new Map<string, ChatScrollMemory>()

export function rememberChatScroll(memoryKey: string, next: ChatScrollMemory): void {
  if (!memoryKey) return
  if (!Number.isFinite(next.scrollTop) || next.scrollTop < 0) return
  memory.delete(memoryKey)
  memory.set(memoryKey, { scrollTop: next.scrollTop, atBottom: next.atBottom })
  while (memory.size > CHAT_SCROLL_MEMORY_LIMIT) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

export function readChatScroll(memoryKey: string | null | undefined): ChatScrollMemory | null {
  if (!memoryKey) return null
  return memory.get(memoryKey) ?? null
}

export function clearChatScroll(memoryKey: string): void {
  memory.delete(memoryKey)
}

/** Test-only: reset the bounded memory between cases. */
export function _resetChatScrollMemoryForTesting(): void {
  memory.clear()
}
