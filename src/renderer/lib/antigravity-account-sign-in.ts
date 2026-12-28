/**
 * Sign an Antigravity Account in with ACP `authenticate` on an agent whose
 * `GEMINI_HOME` is that Account. `oauth-personal` signs in with a Google
 * account, `oauth-business` with Gemini Enterprise. Both open the Google page
 * through the agent browser-auth flow, so they work on the desktop app and on
 * a remote browser. API-key and Agent Platform auth are not offered.
 *
 * A sign-in owns one disposable agent. Cancelling, closing the dialog, or a
 * timeout stops only that agent; a late `startLogin` reply is still stopped
 * without authenticating it.
 */

import {
  ANTIGRAVITY_AGENT_CONFIG_ID,
  ANTIGRAVITY_BUSINESS_METHOD,
  ANTIGRAVITY_GOOGLE_METHOD
} from '@shared/types/antigravity-accounts.types'
import type { AgentConfig, SpawnAgentResult } from '@/lib/acp-api'
import { syncProviderAgentConfig } from '@/lib/agents/provider-agent-sync'
import { entryServesConfigId, resolveSupportedAcpAgents } from '@/lib/agents/supported-acp-agents'
import { notifyAntigravityAccountListChanged } from '@/lib/antigravity-account-list'
import { antigravityAccountsApi } from '@/lib/antigravity-accounts-api'
import { logFrontendError } from '@/lib/log-api'
import { useAcpStore } from '@/stores/acp-store'

export const ANTIGRAVITY_SIGN_IN_METHODS = [
  { id: ANTIGRAVITY_GOOGLE_METHOD, label: 'Log in with Google' },
  { id: ANTIGRAVITY_BUSINESS_METHOD, label: 'Log in with Gemini Enterprise' }
] as const

export const ANTIGRAVITY_SIGN_IN_CANCELLED = 'Sign-in was cancelled'
export const ANTIGRAVITY_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000

export function isAntigravitySignInCancelled(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return text.includes(ANTIGRAVITY_SIGN_IN_CANCELLED)
}

export function isAntigravitySignInMethod(methodId: string): boolean {
  return methodId === ANTIGRAVITY_GOOGLE_METHOD || methodId === ANTIGRAVITY_BUSINESS_METHOD
}

function launchConfig(
  config: Pick<AgentConfig, 'name' | 'command' | 'args' | 'env' | 'allowTerminal'>
): AgentConfig {
  return {
    configId: ANTIGRAVITY_AGENT_CONFIG_ID,
    name: config.name,
    command: config.command,
    args: config.args ?? [],
    env: { ...(config.env ?? {}) },
    allowTerminal: config.allowTerminal
  }
}

/**
 * The launch config of a managed Antigravity spawn. A config saved on this
 * device wins. When none is saved — a fresh device scope, or a client that
 * never saved the agent — the host catalog still carries the command of a
 * host-installed agent, so use it instead of asking for a reinstall.
 */
export async function antigravityLaunchConfig(): Promise<AgentConfig> {
  const store = useAcpStore.getState()
  const stored = store.agentConfigs.find((config) => config.id === ANTIGRAVITY_AGENT_CONFIG_ID)
  if (stored) return launchConfig(stored)
  const installed = (await resolveSupportedAcpAgents(store.agentConfigs)).find((entry) =>
    entryServesConfigId(entry, ANTIGRAVITY_AGENT_CONFIG_ID)
  )
  if (installed?.status === 'ready' && installed.config) {
    void logFrontendError({
      level: 'info',
      source: 'antigravityAccounts.launchConfig',
      message: `No saved Antigravity config on this device; using the host-installed one at ${installed.config.command}`
    })
    return launchConfig(installed.config)
  }
  throw new Error('The Antigravity agent is not set up on this host.')
}

interface SignInAttempt {
  aborted: boolean
  timedOut: boolean
  agentId: string | null
  killPromise: Promise<void> | null
  timer: ReturnType<typeof setTimeout> | null
  abortError: Error | null
  rejectAbort: (reason: unknown) => void
  abortPromise: Promise<never>
}

/** The running sign-in attempt per Account, so Cancel stops only that attempt. */
const activeAttempts = new Map<string, SignInAttempt>()

function createAttempt(): SignInAttempt {
  let rejectAbort: (reason: unknown) => void = () => undefined
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject
  })
  // A rejection observed by `Promise.race` still settles the race; attach a
  // no-op handler so a cancel arriving just after the flow settles never looks
  // unhandled to the runtime.
  abortPromise.catch(() => undefined)
  return {
    aborted: false,
    timedOut: false,
    agentId: null,
    killPromise: null,
    timer: null,
    abortError: null,
    rejectAbort,
    abortPromise
  }
}

function killAttemptAgent(attempt: SignInAttempt): Promise<void> {
  if (attempt.killPromise) return attempt.killPromise
  if (!attempt.agentId) return Promise.resolve()
  attempt.killPromise = useAcpStore
    .getState()
    .killAgent(attempt.agentId)
    .then(
      () => undefined,
      () => undefined
    )
  return attempt.killPromise
}

function abortAttempt(attempt: SignInAttempt, reason: 'cancel' | 'timeout'): void {
  if (attempt.aborted) return
  attempt.aborted = true
  attempt.timedOut = reason === 'timeout'
  if (attempt.timer) {
    clearTimeout(attempt.timer)
    attempt.timer = null
  }
  void killAttemptAgent(attempt)
  const error = new Error(
    reason === 'timeout' ? 'The sign-in timed out.' : ANTIGRAVITY_SIGN_IN_CANCELLED
  )
  attempt.abortError = error
  attempt.rejectAbort(error)
}

function cancelledError(): Error {
  return new Error(ANTIGRAVITY_SIGN_IN_CANCELLED)
}

/**
 * Stop the running Antigravity sign-in for `accountId`, if any. Kills only the
 * agent spawned by that attempt; an agent whose `startLogin` reply has not
 * arrived yet is stopped as soon as the reply lands.
 */
export async function cancelAntigravitySignIn(accountId: string): Promise<void> {
  const attempt = activeAttempts.get(accountId)
  if (!attempt) return
  abortAttempt(attempt, 'cancel')
  await killAttemptAgent(attempt)
}

/**
 * Spawn, authenticate, then stop the sign-in agent. The Google login stays in
 * the Account home. The browser sign-in dialog shows the Google page while
 * `authenticate` waits. `onStarted` runs once the agent is up: its start alone
 * can take about 30 s on Windows, before any browser page opens.
 */
export async function signInAntigravityAccount(
  accountId: string,
  methodId: string,
  onStarted?: (agentId: string) => void,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  if (!isAntigravitySignInMethod(methodId)) {
    throw new Error('Antigravity accounts sign in with Google only.')
  }
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : ANTIGRAVITY_SIGN_IN_TIMEOUT_MS
  // A retry supersedes an earlier attempt for the same Account; stop only that
  // older attempt's agent before making a new one.
  const previous = activeAttempts.get(accountId)
  if (previous) {
    abortAttempt(previous, 'cancel')
    void killAttemptAgent(previous)
  }
  const attempt = createAttempt()
  activeAttempts.set(accountId, attempt)
  attempt.timer = setTimeout(() => {
    abortAttempt(attempt, 'timeout')
  }, timeoutMs)

  let result: SpawnAgentResult | null = null
  let completed = false
  const flow = (async (): Promise<void> => {
    try {
      const config = await antigravityLaunchConfig()
      result = await antigravityAccountsApi.startLogin(accountId, config)
      attempt.agentId = result.agentId
      if (attempt.aborted) {
        await killAttemptAgent(attempt)
        throw attempt.abortError ?? cancelledError()
      }
      useAcpStore.setState((state) => ({
        agents: {
          ...state.agents,
          [result!.agentId]: {
            id: result!.agentId,
            capabilities: result!.capabilities ?? null,
            authMethods: result!.authMethods ?? [],
            hostAuthReady: false
          }
        },
        agentStatus: { ...state.agentStatus, [result!.agentId]: 'connected' }
      }))
      onStarted?.(result.agentId)
      if (attempt.aborted) {
        await killAttemptAgent(attempt)
        throw attempt.abortError ?? cancelledError()
      }
      await useAcpStore.getState().authenticateAgent(result.agentId, methodId)
      if (attempt.aborted) {
        await killAttemptAgent(attempt)
        throw attempt.abortError ?? cancelledError()
      }
      completed = true
      void logFrontendError({
        level: 'info',
        source: 'antigravityAccounts.signIn',
        message: `Antigravity account ${accountId} finished Google sign-in (${methodId})`
      })
    } finally {
      if (attempt.timer) {
        clearTimeout(attempt.timer)
        attempt.timer = null
      }
      if (result?.agentId) await killAttemptAgent(attempt)
      if (activeAttempts.get(accountId) === attempt) activeAttempts.delete(accountId)
    }
  })()

  try {
    await Promise.race([flow, attempt.abortPromise])
  } finally {
    if (attempt.timer) {
      clearTimeout(attempt.timer)
      attempt.timer = null
    }
  }
  if (completed && !attempt.aborted) {
    notifyAntigravityAccountListChanged({ reason: 'sign-in', accountId })
    await syncProviderAgentConfig('antigravity', { refresh: true })
  }
}
