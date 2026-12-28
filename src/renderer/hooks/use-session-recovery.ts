import { useEffect } from 'react'
import { create } from 'zustand'
import { logFrontendError } from '@/lib/log-api'
import * as recoveryApi from '@/lib/session-recovery-api'
import { type InterruptedTurnRecord, RECOVERY_CONTINUE_PROMPT } from '@/lib/session-recovery-api'
import { useAcpStore } from '@/stores/acp-store'

export type { InterruptedTurnRecord } from '@/lib/session-recovery-api'
export {
  consumeInterruptedSession,
  dismissInterruptedSession,
  listInterruptedSessions,
  RECOVERY_CONTINUE_PROMPT
} from '@/lib/session-recovery-api'

interface SessionRecoveryUiState {
  records: InterruptedTurnRecord[]
  loaded: boolean
  loading: boolean
  /** Fetch once at app/channel startup; failures degrade to an empty list. */
  load: () => Promise<void>
  removeRecord: (sessionId: string, turnId: string) => void
}

/**
 * Lightweight store for interrupted foreground turns. It is loaded once on
 * startup and kept in sync locally when the user continues or dismisses the
 * banner, so a resolved prompt never flashes back.
 */
export const useSessionRecoveryStore = create<SessionRecoveryUiState>()((set, get) => ({
  records: [],
  loaded: false,
  loading: false,
  load: async () => {
    if (get().loading || get().loaded) return
    set({ loading: true })
    try {
      const records = await recoveryApi.listInterruptedSessions()
      set({ records, loaded: true })
    } catch (error) {
      set({ loaded: true })
      void logFrontendError({
        level: 'warn',
        source: 'sessionRecovery.load',
        message: `Could not load interrupted sessions: ${error instanceof Error ? error.message : String(error)}`
      })
    } finally {
      set({ loading: false })
    }
  },
  removeRecord: (sessionId, turnId) =>
    set((state) => ({
      records: state.records.filter(
        (record) => !(record.sessionId === sessionId && record.turnId === turnId)
      )
    }))
}))

/** Load the interrupted-turn list once on startup (idempotent). */
export function useSessionRecovery(): void {
  useEffect(() => {
    void useSessionRecoveryStore.getState().load()
  }, [])
}

export function useInterruptedSession(sessionId: string): InterruptedTurnRecord | null {
  return useSessionRecoveryStore(
    (state) => state.records.find((record) => record.sessionId === sessionId) ?? null
  )
}

/**
 * "Continue task": consume the interrupted marker, reopen/load the chat if it
 * is not live, then send the recovery continuation prompt. The send is not
 * awaited for the whole turn — the banner can disappear as soon as dispatch
 * starts.
 */
export async function continueInterruptedTurn(record: InterruptedTurnRecord): Promise<void> {
  await recoveryApi.consumeInterruptedSession(record.sessionId, record.turnId)
  useSessionRecoveryStore.getState().removeRecord(record.sessionId, record.turnId)
  const state = useAcpStore.getState()
  const session = state.sessions[record.sessionId]
  if (!session || session.status === 'closed' || session.status === 'error' || !session.agentId) {
    await state.openHistorySession(record.sessionId)
  }
  const current = useAcpStore.getState()
  void current.sendPrompt(record.sessionId, RECOVERY_CONTINUE_PROMPT).catch((error) => {
    void logFrontendError({
      level: 'warn',
      source: 'sessionRecovery.continue',
      message: `Could not send recovery prompt for ${record.sessionId}: ${
        error instanceof Error ? error.message : String(error)
      }`
    })
  })
}

/** "Dismiss": permanently close this interruption on the host and locally. */
export async function dismissInterruptedTurn(record: InterruptedTurnRecord): Promise<void> {
  await recoveryApi.dismissInterruptedSession(record.sessionId, record.turnId)
  useSessionRecoveryStore.getState().removeRecord(record.sessionId, record.turnId)
}

/** Test-only reset of the in-memory UI store. */
export function resetSessionRecoveryStoreForTest(): void {
  useSessionRecoveryStore.setState({ records: [], loaded: false, loading: false })
}
