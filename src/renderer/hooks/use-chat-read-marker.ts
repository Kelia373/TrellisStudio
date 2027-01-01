import { useEffect } from 'react'
import { markChatRead } from '@/lib/chat-read-sync'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { useWindowLifecycleState } from './use-visibility-state'

/**
 * Reports every shown chat the host calls unread as read up to its newest turn
 * end, so its "New activity" dot clears on every surface. A hidden or
 * unfocused page (a backgrounded phone tab, a desktop window behind another
 * app) reads nothing, so a surface left on a chat does not clear the dot the
 * user is watching elsewhere. `activeSessionIds` is the chats this renderer
 * shows (`activeChatSessionIds`). Window attendance comes from the shared
 * `use-visibility-state.ts` lifecycle (`focused` only), not local listeners.
 */
export function useChatReadMarker(activeSessionIds: readonly string[]): void {
  const windowState = useWindowLifecycleState()
  const attended = windowState === 'focused'
  const sessions = useChatActivityStore((state) => state.sessions)

  useEffect(() => {
    if (!attended) return
    for (const sessionId of activeSessionIds) {
      const record = sessions[sessionId]
      if (record?.unread && record.turnEnd) markChatRead(sessionId, record.turnEnd)
    }
  }, [activeSessionIds, attended, sessions])
}
