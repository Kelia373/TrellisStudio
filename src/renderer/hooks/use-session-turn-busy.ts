import { useAcpStore } from '@/stores/acp-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { resolveChatTurnBusy } from '@/stores/prompt-queue-orchestration'

/**
 * The single live running-state selector for one chat: local session turn
 * flags combined with the host `chat_activity` watch through
 * `resolveChatTurnBusy`. The chat composer, chat status signals and Bot Rail
 * working indicator all read this same answer, so a background dispatch wake
 * lights (and clears) every surface together.
 */
export function useSessionTurnBusy(sessionId: string | undefined): boolean {
  const session = useAcpStore((s) => (sessionId ? s.sessions?.[sessionId] : undefined))
  const hostBusy = useChatActivityStore((s) =>
    sessionId ? s.sessions[sessionId]?.busy : undefined
  )
  return resolveChatTurnBusy(session, hostBusy)
}
