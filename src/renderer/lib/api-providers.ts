/**
 * API providers for the experimental OpenCode model channel �� canonical facade.
 *
 * A provider is an endpoint (OpenAI-compatible or Anthropic), the models it
 * serves, and a key. The key is write-only: it goes to the host vault and every
 * reply carries `hasApiKey` instead, so nothing here can read one back.
 *
 * The route (`/api-providers`) is the capability of record; the desktop
 * `invoke` path delegates to the same Rust service. A failure is normalized to
 * `{ ok: false, message }` and logged without the body that carried the key.
 */

import { invoke } from '@tauri-apps/api/core'
import {
  type ApiProviderKind,
  COMPATIBLE_PROVIDER_AGENT_IDS,
  DEFAULT_PROVIDER_AGENT_ID
} from '@/lib/api-provider-compat'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { webServerApiProviders } from '@/lib/web-server-api'

export {
  type ApiProviderKind,
  COMPATIBLE_PROVIDER_AGENT_IDS,
  DEFAULT_PROVIDER_AGENT_ID
} from '@/lib/api-provider-compat'

/** Friendly brand names for the agent bodies an API provider can pair with. */
export const PROVIDER_AGENT_LABEL: Record<string, string> = {
  opencode: 'OpenCode',
  'codex-acp': 'Codex',
  'claude-acp': 'Claude Code',
  'pi-acp': 'Pi'
}

export interface ApiProviderView {
  id: string
  name: string
  kind: ApiProviderKind
  baseUrl: string
  models: string[]
  defaultModel?: string | null
  enabled: boolean
  /** Whether a key is stored. The key itself never leaves the host. */
  hasApiKey: boolean
  /** The explicitly chosen agent body, when one was saved. */
  agentId?: string
  /** The agent body this provider runs on (defaults to `"opencode"`). */
  effectiveAgentId?: string
  /** Every agent body compatible with this provider's dialect, for the picker. */
  compatibleAgentIds?: string[]
}

/** What a save sends. `apiKey` absent keeps the stored key; `''` removes it. */
export interface SaveApiProviderInput {
  id?: string
  name: string
  kind: ApiProviderKind
  baseUrl: string
  /** Optional since the API account dialog no longer requires a model list. */
  models?: string[]
  defaultModel?: string | null
  enabled?: boolean
  /** The compatible agent body to bind this provider to. */
  agentId?: string | null
  apiKey?: string
}

/** Why a channel cannot start, or that it can. */
export interface ChannelReadiness {
  ready: boolean
  opencode2: boolean
  hasApiKey: boolean
  /** The stable code when `ready` is false. */
  code?: string
}

export interface ApiProviderHealth {
  ok: boolean
  latencyMs: number
  statusCode?: number
  modelCount?: number
  /** Real model ids parsed from the provider's `/models` handshake. */
  models?: string[]
  /** The protocol the host actually reached when it probed the endpoint. */
  detectedKind?: ApiProviderKind
  message: string
}

export type ApiProviderQuotaStatus = 'ok' | 'unsupported' | 'error'

export interface ApiProviderQuotaWindow {
  label: string
  usedPercent: number
  resetsAt?: number
  resetText?: string
}

export interface ApiProviderQuotaBalance {
  amount: number
  currency: string
  detail?: string
}

/** Plan windows or account balance for an API provider; never carries the key. */
export interface ApiProviderQuota {
  status: ApiProviderQuotaStatus
  providerLabel?: string
  kind?: 'windows' | 'balance'
  windows?: ApiProviderQuotaWindow[]
  balance?: ApiProviderQuotaBalance
  checkedAt: number
  message?: string
}

/** Input for a lightweight API liveness handshake. A saved provider's key is
 * read from the vault when `apiKey` is omitted; a fresh key wins when sent. */
export interface CheckApiProviderHealthInput {
  kind?: ApiProviderKind
  baseUrl: string
  apiKey?: string
  providerId?: string
  /** Ask the host to try the URL-implied protocol first and fall back to the other. */
  autoDetect?: boolean
}

export interface ApiProviderOutcome<T> {
  ok: boolean
  data?: T
  /** A value-free reason, for a toast. */
  message?: string
}

/** The label a provider kind shows. */
export const PROVIDER_KIND_LABEL: Record<ApiProviderKind, string> = {
  'openai-compatible': 'OpenAI-compatible',
  anthropic: 'Anthropic'
}

/** Friendly label for an agent body id; unknown ids fall back to themselves. */
export function providerAgentLabel(agentId?: string | null): string {
  const id = agentId?.trim() || DEFAULT_PROVIDER_AGENT_ID
  return PROVIDER_AGENT_LABEL[id] ?? id
}

/** Label for a picker option, marking OpenCode as the default body. */
export function providerAgentOptionLabel(agentId: string): string {
  return agentId === DEFAULT_PROVIDER_AGENT_ID ? 'OpenCode (default)' : providerAgentLabel(agentId)
}

/**
 * The agent bodies a provider of `kind` can pair with. A host-provided list
 * (from `compatibleAgentIds`) wins when present; otherwise the protocol table.
 */
export function compatibleProviderAgentIds(
  kind: ApiProviderKind,
  offered?: readonly string[] | null
): string[] {
  if (offered && offered.length > 0) return [...offered]
  return [...COMPATIBLE_PROVIDER_AGENT_IDS[kind]]
}

/** Clamp a chosen agent body to the compatible list, defaulting to OpenCode. */
export function normalizeProviderAgentId(
  kind: ApiProviderKind,
  agentId?: string | null,
  offered?: readonly string[] | null
): string {
  const allowed = compatibleProviderAgentIds(kind, offered)
  const trimmed = agentId?.trim()
  if (trimmed && allowed.includes(trimmed)) return trimmed
  return allowed.includes(DEFAULT_PROVIDER_AGENT_ID)
    ? DEFAULT_PROVIDER_AGENT_ID
    : (allowed[0] ?? DEFAULT_PROVIDER_AGENT_ID)
}

async function run<T>(
  source: string,
  work: () => Promise<ApiProviderOutcome<T>>
): Promise<ApiProviderOutcome<T>> {
  try {
    return await work()
  } catch (error) {
    void logFrontendError({
      level: 'error',
      source: `api-providers.${source}`,
      message: `API provider request failed (${String(error)})`
    })
    return { ok: false, message: String(error) }
  }
}

/** Every provider, with `hasApiKey`. A host without the store reads as empty. */
export function listApiProviders(): Promise<ApiProviderOutcome<ApiProviderView[]>> {
  return run('list', async () => {
    if (isTauriContext()) {
      const providers = await invoke<ApiProviderView[]>('api_providers_list')
      return { ok: true, data: providers }
    }
    const result = await webServerApiProviders.list()
    return result.success
      ? { ok: true, data: result.data ?? [] }
      : { ok: false, message: result.error || result.code }
  })
}

/** Create or update a provider. The key, when sent, is never logged. */
export function saveApiProvider(
  input: SaveApiProviderInput
): Promise<ApiProviderOutcome<ApiProviderView>> {
  return run('save', async () => {
    if (isTauriContext()) {
      const saved = await invoke<ApiProviderView>('api_providers_save', { request: input })
      return { ok: true, data: saved }
    }
    const result = await webServerApiProviders.save(input)
    if (!result.success) return { ok: false, message: result.error || result.code }
    return { ok: true, data: result.data }
  })
}

/** Remove a provider and its key. */
export function deleteApiProvider(id: string): Promise<ApiProviderOutcome<void>> {
  return run('delete', async () => {
    if (isTauriContext()) {
      await invoke('api_providers_delete', { request: { id } })
      return { ok: true }
    }
    const result = await webServerApiProviders.remove(id)
    return result.success ? { ok: true } : { ok: false, message: result.error || result.code }
  })
}

/**
 * Run a lightweight liveness handshake against a provider: GET its models
 * endpoint with the dialect's auth headers (10s timeout, system proxy). A 401,
 * unreachable host or timeout is a normal `{ ok: false, message }` verdict; the
 * API key is never returned.
 */
export function checkApiProviderHealth(
  input: CheckApiProviderHealthInput
): Promise<ApiProviderOutcome<ApiProviderHealth>> {
  return run('checkHealth', async () => {
    if (isTauriContext()) {
      const health = await invoke<ApiProviderHealth>('api_providers_check_health', {
        request: input
      })
      return { ok: true, data: health }
    }
    const result = await webServerApiProviders.checkHealth(input)
    if (!result.success) return { ok: false, message: result.error || result.code }
    return { ok: true, data: result.data }
  })
}

/**
 * Ask the host whether it can start the channel for `providerId` now: an
 * OpenCode 2.x install, a stored key, and an overlay it can write.
 */
export function verifyApiProvider(
  providerId: string
): Promise<ApiProviderOutcome<ChannelReadiness>> {
  return run('verify', async () => {
    if (isTauriContext()) {
      const readiness = await invoke<ChannelReadiness>('api_providers_verify', {
        request: { providerId }
      })
      return { ok: true, data: readiness }
    }
    const result = await webServerApiProviders.verify(providerId)
    if (!result.success) return { ok: false, message: result.error || result.code }
    return { ok: true, data: result.data }
  })
}

/**
 * Read a saved API provider's plan windows or account balance. The host uses
 * the stored vault key and answers `unsupported` for an unknown base URL or a
 * structured `error` for a failed read. Transport failures degrade to the
 * same structured error shape; the key never crosses the wire.
 */
export async function fetchApiProviderQuota(providerId: string): Promise<ApiProviderQuota> {
  try {
    if (isTauriContext()) {
      return await invoke<ApiProviderQuota>('api_providers_fetch_quota', {
        request: { providerId }
      })
    }
    const result = await webServerApiProviders.fetchQuota(providerId)
    if (!result.success) {
      return {
        status: 'error',
        checkedAt: Date.now(),
        message: result.error || result.code || 'Could not read the API account quota.'
      }
    }
    if (!result.data) {
      return {
        status: 'error',
        checkedAt: Date.now(),
        message: 'Could not read the API account quota.'
      }
    }
    return result.data
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'api-providers.quota',
      message: `API provider quota request failed (${String(error)})`
    })
    return {
      status: 'error',
      checkedAt: Date.now(),
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

/** Ask a provider which models it serves, so the user need not type ids. */
export interface DiscoverModelsInput {
  /** A saved provider: its stored key is used. */
  providerId?: string
  /** A provider being added: the key travels once and is not stored. */
  kind?: ApiProviderKind
  baseUrl?: string
  apiKey?: string
}

/**
 * The models a provider reports. A failure is a normal outcome (a wrong key, a
 * proxy that does not implement the endpoint): the panel offers manual entry
 * instead of blocking the save.
 */
export function discoverModels(input: DiscoverModelsInput): Promise<ApiProviderOutcome<string[]>> {
  return run('discover', async () => {
    if (isTauriContext()) {
      const result = await invoke<{ models: string[] }>('api_providers_discover_models', {
        request: input
      })
      return { ok: true, data: result.models }
    }
    const result = await webServerApiProviders.discover(input)
    return result.success && result.data
      ? { ok: true, data: result.data.models }
      : {
          ok: false,
          message: result.success ? 'No models were returned' : result.error || result.code
        }
  })
}

/** A verdict as a sentence, for the row under the button. */
export function readinessMessage(readiness: ChannelReadiness): string {
  if (readiness.ready) return 'Ready: OpenCode 2.x is installed and this provider has a key.'
  if (!readiness.opencode2) return 'OpenCode 2.0 or newer is not installed on this host.'
  if (!readiness.hasApiKey) return 'This provider has no key yet. Add one, then test again.'
  return readiness.code ? `Not ready (${readiness.code}).` : 'Not ready.'
}
