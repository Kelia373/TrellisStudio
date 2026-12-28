/**
 * Sign a Codex Account in with ACP `authenticate` on an agent whose
 * `CODEX_HOME` is that Account. `chat-gpt` opens the browser flow.
 * `chat-gpt-device-code` shows a code the user can enter on any device.
 * Both work on the desktop app and on a remote browser. API-key auth is not
 * offered.
 *
 * The Codex CLI and its ACP adapter (`codex-acp`) are installed separately.
 * When the adapter is missing but the host can install it, sign-in installs
 * the adapter through the existing host install API first, then continues.
 */

import {
  CODEX_AGENT_CONFIG_ID,
  CODEX_CHATGPT_METHOD,
  CODEX_DEVICE_CODE_METHOD
} from '@shared/types/codex-accounts.types'
import type { AgentConfig } from '@/lib/acp-api'
import {
  prepareAccountSignInError,
  signInAccountSignInError
} from '@/lib/agents/account-sign-in-error'
import {
  type InstallableAgentEntry,
  installSupportedAgent,
  isInstallable
} from '@/lib/agents/agent-setup'
import { isCodexAcpConfig } from '@/lib/agents/codex-cli-auth'
import { syncProviderAgentConfig } from '@/lib/agents/provider-agent-sync'
import {
  entryServesConfigId,
  resolveSupportedAcpAgents,
  type SupportedAcpAgentEntry
} from '@/lib/agents/supported-acp-agents'
import { notifyCodexAccountListChanged } from '@/lib/codex-account-list'
import { codexAccountsApi } from '@/lib/codex-accounts-api'
import { logFrontendError } from '@/lib/log-api'
import { useAcpStore } from '@/stores/acp-store'

export const CODEX_SIGN_IN_METHODS = [
  { id: CODEX_CHATGPT_METHOD, label: 'Sign in with ChatGPT' },
  { id: CODEX_DEVICE_CODE_METHOD, label: 'Use a device code' }
] as const

/** Why the Codex ACP adapter cannot start sign-in yet. */
export type CodexAdapterSetupIssue =
  | 'install-required'
  | 'needs-runtime'
  | 'manual-install'
  | 'unavailable'
  | 'missing'

/**
 * A recoverable host/adapter setup problem. `install-required` carries the
 * catalog entry the host can install; every other code explains what the user
 * needs to fix instead of claiming Codex itself is missing.
 */
export class CodexAdapterSetupError extends Error {
  readonly code: CodexAdapterSetupIssue
  readonly entry: InstallableAgentEntry | null

  constructor(
    code: CodexAdapterSetupIssue,
    message: string,
    options: { entry?: InstallableAgentEntry | null } = {}
  ) {
    super(message)
    this.name = 'CodexAdapterSetupError'
    this.code = code
    this.entry = options.entry ?? null
  }
}

export function isCodexAdapterSetupError(error: unknown): error is CodexAdapterSetupError {
  return error instanceof CodexAdapterSetupError
}

/** A failed host install of the Codex ACP adapter, with a user-facing reason. */
export class CodexAdapterInstallError extends Error {
  readonly code = 'CODEX_ADAPTER_INSTALL_FAILED'

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? '')
    super(
      `Could not install the Codex ACP adapter: ${
        detail.trim() || 'the host install did not finish. Try again.'
      }`
    )
    this.name = 'CodexAdapterInstallError'
    this.cause = cause
  }
}

export function isCodexSignInMethod(methodId: string): boolean {
  return methodId === CODEX_CHATGPT_METHOD || methodId === CODEX_DEVICE_CODE_METHOD
}

function launchConfigFrom(
  config: Pick<AgentConfig, 'name' | 'command' | 'args' | 'env' | 'allowTerminal'>
): AgentConfig {
  return {
    configId: CODEX_AGENT_CONFIG_ID,
    name: config.name,
    command: config.command,
    args: config.args ?? [],
    env: { ...(config.env ?? {}) },
    allowTerminal: config.allowTerminal
  }
}

function isUsableStoredConfig(config: {
  command?: string
  id?: string
  templateId?: string
  args?: string[]
}): boolean {
  return typeof config.command === 'string' && config.command.trim().length > 0
}

function findCodexCatalogEntry(
  entries: readonly SupportedAcpAgentEntry[]
): SupportedAcpAgentEntry | undefined {
  return (
    entries.find((entry) => entry.id === 'codex-acp' && entry.source !== 'custom') ??
    entries.find((entry) => entryServesConfigId(entry, CODEX_AGENT_CONFIG_ID))
  )
}

function runtimeLabel(runtimeLauncher: 'npx' | 'uvx' | null): string {
  return runtimeLauncher === 'uvx' ? 'uv' : 'Node.js'
}

function unsupportedAdapterError(
  entry: SupportedAcpAgentEntry | undefined
): CodexAdapterSetupError {
  if (!entry) {
    return new CodexAdapterSetupError(
      'missing',
      'The Codex ACP adapter was not found in the host catalog. Check the Codex setup on this host, then try signing in again.'
    )
  }
  if (entry.status === 'needs-runtime') {
    const runtime = runtimeLabel(entry.runtimeLauncher)
    const reason = entry.unavailableReason?.trim()
    return new CodexAdapterSetupError(
      'needs-runtime',
      reason
        ? `Codex ACP needs a runtime before sign-in: ${reason}`
        : `Codex ACP needs ${runtime} to run. Install ${runtime}, then try signing in again.`
    )
  }
  if (entry.status === 'manual-install') {
    const reason = entry.unavailableReason?.trim()
    return new CodexAdapterSetupError(
      'manual-install',
      reason
        ? `The Codex ACP adapter needs a manual install: ${reason}`
        : 'Install the Codex ACP adapter from the vendor, then try signing in again.'
    )
  }
  if (entry.status === 'unavailable') {
    const reason = entry.unavailableReason?.trim()
    return new CodexAdapterSetupError(
      'unavailable',
      reason
        ? `The Codex ACP adapter is not available on this host: ${reason}`
        : 'The Codex ACP adapter is not available on this host.'
    )
  }
  return new CodexAdapterSetupError(
    'missing',
    'The Codex ACP adapter is listed as ready, but its launch config is missing. Open the agent settings, then try signing in again.'
  )
}

/**
 * The launch config of a Codex sign-in spawn. A saved config on this device
 * wins. Without one, the host catalog carries the config of a host-installed
 * or runnable `codex-acp` entry. A missing but host-installable adapter throws
 * a recoverable `install-required` error; other states explain the real
 * blocker (for example Node.js for `needs-runtime`) instead of calling Codex
 * itself "not installed".
 */
export async function codexLaunchConfig(): Promise<AgentConfig> {
  const store = useAcpStore.getState()
  const stored = store.agentConfigs.find(
    (config) =>
      (config.id === CODEX_AGENT_CONFIG_ID || isCodexAcpConfig(config)) &&
      isUsableStoredConfig(config)
  )
  if (stored) return launchConfigFrom(stored)

  const entries = await resolveSupportedAcpAgents(store.agentConfigs)
  const entry = findCodexCatalogEntry(entries)
  if (entry?.status === 'ready' && entry.config) {
    void logFrontendError({
      level: 'info',
      source: 'codexAccounts.launchConfig',
      message: `No saved Codex config on this device; using the host catalog one at ${entry.config.command}`
    })
    return launchConfigFrom(entry.config)
  }
  if (entry?.status === 'install-required' && isInstallable(entry)) {
    throw new CodexAdapterSetupError(
      'install-required',
      'The Codex ACP adapter is not installed yet. Install it to continue.',
      { entry }
    )
  }
  throw unsupportedAdapterError(entry)
}

/**
 * Resolve the Codex launch config, installing the host-managed `codex-acp`
 * adapter first when it is missing. Reuses `installSupportedAgent`, so the
 * host installer stays the single owner of downloads, verification and save.
 */
export async function ensureCodexAdapterInstalled(
  options: { onInstalling?: () => void } = {}
): Promise<AgentConfig> {
  try {
    return await codexLaunchConfig()
  } catch (error) {
    if (
      !isCodexAdapterSetupError(error) ||
      error.code !== 'install-required' ||
      error.entry === null
    ) {
      throw error
    }
    options.onInstalling?.()
    const installed = await installSupportedAgent(error.entry).catch((cause: unknown) => {
      throw new CodexAdapterInstallError(cause)
    })
    return launchConfigFrom(installed)
  }
}

export type CodexSignInStage = 'installing-adapter' | 'signing-in'

export interface SignInCodexAccountOptions {
  /** Reports progress so the dialog can say the adapter is being installed. */
  onStage?: (stage: CodexSignInStage) => void
}

/**
 * Spawn, authenticate, then stop the sign-in agent. The ChatGPT login stays
 * in the Account home. The global sign-in dialog shows a URL or a device code
 * while `authenticate` waits.
 */
export async function signInCodexAccount(
  accountId: string,
  methodId: string,
  options: SignInCodexAccountOptions = {}
): Promise<void> {
  if (!isCodexSignInMethod(methodId)) {
    throw new Error('Codex accounts sign in with ChatGPT only.')
  }
  const config = await ensureCodexAdapterInstalled({
    onInstalling: () => options.onStage?.('installing-adapter')
  })
  options.onStage?.('signing-in')
  const result = await codexAccountsApi.startLogin(accountId, config).catch((error: unknown) => {
    throw prepareAccountSignInError('Codex', error, config)
  })
  useAcpStore.setState((state) => ({
    agents: {
      ...state.agents,
      [result.agentId]: {
        id: result.agentId,
        capabilities: result.capabilities ?? null,
        authMethods: result.authMethods ?? [],
        hostAuthReady: false
      }
    },
    agentStatus: { ...state.agentStatus, [result.agentId]: 'connected' }
  }))
  let signedIn = false
  try {
    try {
      await useAcpStore.getState().authenticateAgent(result.agentId, methodId)
    } catch (error) {
      throw signInAccountSignInError('Codex', error)
    }
    signedIn = true
    void logFrontendError({
      level: 'info',
      source: 'codexAccounts.signIn',
      message: `Codex account ${accountId} finished ChatGPT sign-in`
    })
  } finally {
    await useAcpStore
      .getState()
      .killAgent(result.agentId)
      .catch(() => undefined)
  }
  if (signedIn) {
    notifyCodexAccountListChanged({ reason: 'sign-in', accountId })
    await syncProviderAgentConfig('codex', { refresh: true })
  }
}
