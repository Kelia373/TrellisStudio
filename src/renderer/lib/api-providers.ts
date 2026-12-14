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
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { webServerApiProviders } from '@/lib/web-server-api'

/** The endpoint's dialect. Both are driven by OpenCode; neither is proxied. */
export type ApiProviderKind = 'openai-compatible' | 'anthropic'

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
}

/** What a save sends. `apiKey` absent keeps the stored key; `''` removes it. */
export interface SaveApiProviderInput {
  id?: string
  name: string
  kind: ApiProviderKind
  baseUrl: string
  models: string[]
  defaultModel?: string | null
  enabled?: boolean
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
