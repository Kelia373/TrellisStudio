/**
 * The lightweight status line under the transcript while a launch or a cold
 * history wake starts the agent and applies its options.
 */

export type ChatPhase = 'starting' | 'applying-model' | 'thinking'
export type ChatPhaseContext = 'idle' | 'launch' | 'wake'

export const CHAT_PHASE_LABELS: Record<ChatPhase, string> = {
  starting: 'Starting engine…',
  'applying-model': 'Applying model…',
  thinking: 'Thinking…'
}

export function deriveChatPhase(input: {
  context: ChatPhaseContext
  isLaunchingSession: boolean
  agentReady: boolean
  isOpeningHistory: boolean
  autoResumeActive: boolean
  deferredWake: boolean
  status: string
  running: boolean
  hasAgentOutput: boolean
}): ChatPhase | null {
  if (input.context === 'launch') {
    if (input.isLaunchingSession) {
      return input.agentReady ? 'applying-model' : 'starting'
    }
    return input.running && !input.hasAgentOutput ? 'thinking' : null
  }
  if (input.context === 'wake') {
    if (
      input.isOpeningHistory ||
      input.autoResumeActive ||
      (input.deferredWake && input.status === 'closed' && !input.running)
    ) {
      return 'starting'
    }
    return input.running && !input.hasAgentOutput ? 'thinking' : null
  }
  return null
}
