import { useEffect, useState } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import type { AcpSession } from '@/stores/acp-store'
import {
  CHAT_PHASE_LABELS,
  type ChatPhase,
  type ChatPhaseContext,
  deriveChatPhase
} from './chat-phase-status'

/** Track a launch / cold-wake context until the pending turn ends or settles. */
export function useChatPhase({
  session,
  isLaunchingSession,
  isOpeningHistory,
  autoResumeActive,
  running,
  hasAgentOutput
}: {
  session: AcpSession | null | undefined
  isLaunchingSession: boolean
  isOpeningHistory: boolean
  autoResumeActive: boolean
  running: boolean
  hasAgentOutput: boolean
}): ChatPhase | null {
  const deferredWake = session?.deferredWake === true
  const status = session?.status ?? 'closed'
  const agentReady = Boolean(session?.agentId)
  const [context, setContext] = useState<ChatPhaseContext>(() =>
    isLaunchingSession
      ? 'launch'
      : deferredWake && (isOpeningHistory || autoResumeActive)
        ? 'wake'
        : 'idle'
  )

  useEffect(() => {
    if (isLaunchingSession) {
      setContext((current) => (current === 'launch' ? current : 'launch'))
      return
    }
    if (deferredWake && (isOpeningHistory || autoResumeActive)) {
      setContext((current) => (current === 'wake' ? current : 'wake'))
      return
    }
    if (context === 'launch' && !running && !session?.activeTurn) {
      setContext('idle')
      return
    }
    if (context === 'wake' && !isOpeningHistory && !autoResumeActive && !running) {
      setContext('idle')
    }
  }, [
    isLaunchingSession,
    deferredWake,
    isOpeningHistory,
    autoResumeActive,
    running,
    session?.activeTurn,
    context
  ])

  return deriveChatPhase({
    context,
    isLaunchingSession,
    agentReady,
    isOpeningHistory,
    autoResumeActive,
    deferredWake,
    status,
    running,
    hasAgentOutput
  })
}

export function ChatPhaseStatus({
  phase,
  className
}: {
  phase: ChatPhase
  className?: string
}): React.JSX.Element {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="chat-phase-status"
      className={cn('flex items-center gap-2 text-xs text-muted-foreground', className)}
    >
      <Spinner size={12} decorative />
      <span>{CHAT_PHASE_LABELS[phase]}</span>
    </div>
  )
}
