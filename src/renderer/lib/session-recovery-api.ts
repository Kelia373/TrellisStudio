import { getJson, postJsonOnce } from '@/lib/ipc/http'
import { invokeIpc } from '@/lib/ipc/tauri'
import { isTauriContext } from '@/lib/tauri-runtime'

/** One prompt turn left in flight by a restart, power loss or crash. */
export interface InterruptedTurnRecord {
  sessionId: string
  turnId: string
  startedAtMs: number
  promptPreview: string
  botSlug?: string
  isBotTask: boolean
  itemId?: string
  cwd?: string
  agentConfigId?: string
}

/** Concise continuation instruction shared by automatic and manual recovery. */
export const RECOVERY_CONTINUE_PROMPT =
  '[System recovery] The previous run was interrupted by an app restart or power loss. Inspect the current workspace and state first, then continue and finish the interrupted task without redoing completed work.'

function unwrap<T>(result: { success: boolean; data?: T; error?: string }): T {
  if (!result.success) {
    throw new Error(result.error ?? 'Session recovery request failed')
  }
  return result.data as T
}

export async function listInterruptedSessions(): Promise<InterruptedTurnRecord[]> {
  if (isTauriContext()) {
    return unwrap(await invokeIpc<InterruptedTurnRecord[]>('acp_list_interrupted_sessions')) ?? []
  }
  return unwrap(await getJson<InterruptedTurnRecord[]>('/acp/recovery/interrupted')) ?? []
}

async function mutateInterruptedSession(
  command: string,
  path: string,
  sessionId: string,
  turnId: string
): Promise<void> {
  if (isTauriContext()) {
    unwrap(await invokeIpc<null>(command, { sessionId, turnId }))
    return
  }
  unwrap(await postJsonOnce<null>(path, { sessionId, turnId }))
}

export function dismissInterruptedSession(sessionId: string, turnId: string): Promise<void> {
  return mutateInterruptedSession(
    'acp_dismiss_interrupted_session',
    '/acp/recovery/dismiss',
    sessionId,
    turnId
  )
}

export function consumeInterruptedSession(sessionId: string, turnId: string): Promise<void> {
  return mutateInterruptedSession(
    'acp_consume_interrupted_session',
    '/acp/recovery/consume',
    sessionId,
    turnId
  )
}
