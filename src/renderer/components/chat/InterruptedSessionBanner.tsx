import { useState } from 'react'
import { toast } from 'sonner'
import {
  continueInterruptedTurn,
  dismissInterruptedTurn,
  useInterruptedSession,
  useSessionRecovery
} from '@/hooks/use-session-recovery'
import { useAcpStore } from '@/stores/acp-store'
import { sessionTurnBusy } from '@/stores/prompt-queue-orchestration'
import { CHAT_GUTTER_X } from './chat-layout'
import { discardAndStartNewChat } from './new-chat/open-new-chat'

/**
 * Restrained in-chat recovery strip shown above the composer when the current
 * session has an unfinished turn left behind by a restart, power loss or
 * crash. Foreground chats never auto-resume at boot: the user explicitly
 * chooses to continue (restoring the original context and sending the
 * continuation instruction) or dismiss the notice permanently.
 */
export function InterruptedSessionBanner({
  sessionId
}: {
  sessionId: string
}): React.JSX.Element | null {
  useSessionRecovery()
  const [pending, setPending] = useState<'continue' | 'dismiss' | 'discard' | null>(null)
  const record = useInterruptedSession(sessionId)
  const running = useAcpStore((state) => sessionTurnBusy(state.sessions[sessionId]))

  if (!record || running) return null

  const handleContinue = (): void => {
    if (pending) return
    setPending('continue')
    void continueInterruptedTurn(record)
      .catch(() => toast.error('Could not continue this task. Try again.'))
      .finally(() => setPending(null))
  }

  const handleDismiss = (): void => {
    if (pending) return
    setPending('dismiss')
    void dismissInterruptedTurn(record)
      .catch(() => toast.error('Could not dismiss this notice. Try again.'))
      .finally(() => setPending(null))
  }

  const handleDiscard = (): void => {
    if (pending) return
    setPending('discard')
    void dismissInterruptedTurn(record)
      .catch(() => undefined)
      .then(() => discardAndStartNewChat(record.sessionId))
      .catch(() => toast.error('Could not discard this task. Try again.'))
      .finally(() => setPending(null))
  }

  return (
    <div className={`${CHAT_GUTTER_X} pb-1 pt-2`}>
      <div className="chat-column">
        <div
          role="status"
          aria-live="polite"
          data-testid="interrupted-session-banner"
          className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/[0.08] px-3 py-1.5 text-xs text-foreground"
        >
          <span className="min-w-0 flex-1">
            This task was interrupted by a restart or power loss.
          </span>
          <button
            type="button"
            onClick={handleContinue}
            disabled={pending !== null}
            data-testid="interrupted-session-continue"
            className="inline-flex shrink-0 items-center rounded-md border border-warning/40 px-2 py-0.5 text-2xs font-medium transition-colors hover:bg-warning/15 disabled:cursor-progress disabled:opacity-70"
          >
            Continue task
          </button>
          <button
            type="button"
            onClick={handleDismiss}
            disabled={pending !== null}
            data-testid="interrupted-session-dismiss"
            className="inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:opacity-70"
          >
            Dismiss
          </button>
          <button
            type="button"
            onClick={handleDiscard}
            disabled={pending !== null}
            data-testid="interrupted-session-discard"
            className="inline-flex shrink-0 items-center rounded-md px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-70"
          >
            Discard &amp; new chat
          </button>
        </div>
      </div>
    </div>
  )
}
