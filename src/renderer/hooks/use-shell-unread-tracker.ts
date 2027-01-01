import { useEffect, useLayoutEffect, useMemo } from 'react'
import { useShallow } from 'zustand/shallow'
import { useChatReadMarker } from '@/hooks/use-chat-read-marker'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { useWindowLifecycleState, windowStateAllowsRender } from '@/hooks/use-visibility-state'
import { startChatActivitySync } from '@/lib/chat-activity-sync'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { type QuickChatView, useQuickChatStore } from '@/stores/quick-chat-store'
import {
  selectVisibleChatSessionIds,
  useWorkspaceStore,
  type VisibleChatTree
} from '@/stores/workspace-store'

/**
 * Session ids of the agent chats truly visible, by the one shared selector
 * (mobile active leaf / fullscreen / every leaf, minus panes covered by the
 * new-chat overlay).
 */
export function activeChatSessionIds(tree: VisibleChatTree, mobile: boolean): string[] {
  return selectVisibleChatSessionIds(tree, mobile)
}

/**
 * The chats on screen. An open quick view covers the pane tree: its chat is
 * the only one, and its launcher shows none. Otherwise the panes' active chats.
 */
function viewingSessionIds(quickView: QuickChatView, paneSessionIds: string[]): string[] {
  switch (quickView.mode) {
    case 'closed':
      return paneSessionIds
    case 'launcher':
      return []
    case 'chat':
      return [quickView.sessionId]
  }
}

/**
 * The one per-renderer mount of the host's chat activity: it mirrors the
 * `chat_activity` watch every chat list reads, tells the store which chats this
 * renderer shows (their "New activity" dot stays hidden here; an open quick
 * chat is the only one shown, its launcher shows none), and reports
 * those chats read so the dot clears on every surface. Called from
 * `WorkspaceLayout`, which serves both `TauriApp.tsx` and `App.tsx`.
 *
 * The watched set is gated by the shared window lifecycle (`use-visibility-state`):
 * a minimized/hidden window watches nothing, which lets the transcript flush
 * clock drop every session to its bounded hidden-window path instead of
 * streaming frames to a window nobody sees.
 */
export function useShellUnreadTracker(): void {
  const mobile = useMobileWebShell()
  const paneSessionIds = useWorkspaceStore(
    useShallow((state) => selectVisibleChatSessionIds(state, mobile))
  )
  const quickView = useQuickChatStore((state) => state.view)
  const windowState = useWindowLifecycleState()
  const windowVisible = windowStateAllowsRender(windowState)
  const activeSessionIds = useMemo(
    () => (windowVisible ? viewingSessionIds(quickView, paneSessionIds) : []),
    [quickView, paneSessionIds, windowVisible]
  )
  useEffect(() => startChatActivitySync(), [])
  const activeKey = activeSessionIds.join('\u0000')
  // Before paint: a chat switched to must not show its own dot for a frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: activeKey is the stable identity of activeSessionIds
  useLayoutEffect(() => {
    useChatActivityStore.getState().setViewing(activeSessionIds)
  }, [activeKey])
  useChatReadMarker(activeSessionIds)
}
