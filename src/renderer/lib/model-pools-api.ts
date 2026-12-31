/**
 * Routing pools, shared provider cooldown and per-session active bindings —
 * renderer facade over the shared Rust `routing` service (Item 222).
 *
 * The desktop path invokes Tauri commands; web/remote uses the same-origin
 * `/model-pools`, `/provider-cooldown`, `/routing` and `/session-bindings`
 * routes. Both return the normalized `RoutingOutcome` shape so stores and UI
 * never branch on the transport.
 */

import { invoke } from '@tauri-apps/api/core'
import { getJson, postJson } from '@/lib/ipc/http'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'

/** Built-in zero-config pool id. */
export const AUTO_POOL_ID = 'auto'
/** Built-in pool display name (naming law: no vendor or model names). */
export const AUTO_POOL_NAME = '自动路由'

export interface ModelPoolSlot {
  id: string
  accountId: string
  agentId: string
  modelId: string
  thinkingLevel?: string | null
  enabled: boolean
  requireConfirm: boolean
}

export interface ModelPoolRetryPolicy {
  transientRetries: number
  backoffMs: number
  cooldownSecs: number
}

export interface ModelPool {
  id: string
  name: string
  entries: ModelPoolSlot[]
  retryPolicy: ModelPoolRetryPolicy
  builtIn?: boolean
}

export interface CreateModelPoolInput {
  id?: string
  name: string
  entries: ModelPoolSlot[]
  retryPolicy: ModelPoolRetryPolicy
}

export interface UpdateModelPoolInput extends CreateModelPoolInput {
  id: string
}

export type CooldownStatus = 'active' | 'cooldown' | 'paused'

export interface ProviderCooldown {
  accountKey: string
  status: CooldownStatus
  reason?: string | null
  untilTs?: number | null
  updatedAt: number
}

export type FailureClass = 'transient' | 'quota_exhausted' | 'fatal'

export type FailurePlan =
  | { action: 'retrySame'; backoffMs: number; reason: string }
  | {
      action: 'switch'
      slot: ModelPoolSlot
      cooledAccountKey?: string | null
      reason?: string | null
    }
  | {
      action: 'confirmSwitch'
      slot: ModelPoolSlot
      cooledAccountKey?: string | null
      reason?: string | null
    }
  | { action: 'exhausted'; poolId: string; cooledAccountKey?: string | null }
  | { action: 'reportOnly'; cooledAccountKey?: string | null }

export interface RecordFailureInput {
  poolId?: string | null
  currentAccountKey?: string | null
  message: string
  code?: string | null
  /** Legacy boolean; the host's logical turn budget is authoritative. */
  retried?: boolean
  class?: FailureClass | null
  /** Logical turn id; the host tracks transient_retries per turn. */
  turnId?: string | null
}

export interface RecordFailureResult {
  class: FailureClass
  plan: FailurePlan
}

/** A session's own effective binding snapshot (decoupled from bot.json). */
export interface SessionActiveBinding {
  accountId?: string | null
  agentId: string
  modelId?: string | null
  thinkingLevel?: string | null
  poolId?: string | null
}

/** Complete launch binding returned by the host's unified initial-route decision. */
export interface InitialRouteDecision {
  poolId: string
  slotId?: string | null
  accountKey?: string | null
  agentId?: string | null
  providerId?: string | null
  modelId?: string | null
  thinkingLevel?: string | null
}

export interface RoutingOutcome<T> {
  ok: boolean
  data?: T
  message?: string
  code?: string
}

const SOURCE = 'model-pools-api'

function failure<T>(message: string, code?: string): RoutingOutcome<T> {
  return { ok: false, message, code }
}

/** Recover the structured code from a prefixed Tauri wire error. */
export function parseRoutingError(error: unknown): { message: string; code?: string } {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const match = /^([A-Z0-9_]+):\s*(.*)$/.exec(raw)
  if (match) return { code: match[1], message: match[2] || raw }
  return { message: raw }
}

async function invokeOutcome<T>(
  command: string,
  args?: Record<string, unknown>
): Promise<RoutingOutcome<T>> {
  try {
    const data = await invoke<T>(command, args)
    return { ok: true, data }
  } catch (error) {
    const parsed = parseRoutingError(error)
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: `${command} failed: ${parsed.code ?? 'error'} ${parsed.message}`
    })
    return failure(parsed.message, parsed.code)
  }
}

function fromIpc<T>(result: {
  success?: boolean
  data?: T | null
  error?: string
  code?: string
}): RoutingOutcome<T> {
  if (result.success) return { ok: true, data: result.data ?? undefined }
  return failure(result.error || result.code || 'Request failed', result.code)
}

function fromWeb<T>(result: {
  success: boolean
  data?: T
  error?: string
  code?: string
}): RoutingOutcome<T> {
  return fromIpc<T>(result)
}

export async function listModelPools(): Promise<RoutingOutcome<ModelPool[]>> {
  if (isTauriContext()) return invokeOutcome<ModelPool[]>('model_pools_list')
  return fromWeb(await getJson<ModelPool[]>('/model-pools'))
}

export async function createModelPool(
  input: CreateModelPoolInput
): Promise<RoutingOutcome<ModelPool>> {
  if (isTauriContext()) return invokeOutcome<ModelPool>('model_pools_create', { request: input })
  return fromWeb(await postJson<ModelPool>('/model-pools', input))
}

export async function updateModelPool(
  input: UpdateModelPoolInput
): Promise<RoutingOutcome<ModelPool>> {
  if (isTauriContext()) return invokeOutcome<ModelPool>('model_pools_update', { request: input })
  return fromWeb(await postJson<ModelPool>('/model-pools/update', input))
}

export async function deleteModelPool(poolId: string): Promise<RoutingOutcome<boolean>> {
  if (isTauriContext()) return invokeOutcome<boolean>('model_pools_delete', { poolId })
  return fromWeb(await postJson<boolean>('/model-pools/delete', { id: poolId }))
}

export async function listProviderCooldowns(): Promise<RoutingOutcome<ProviderCooldown[]>> {
  if (isTauriContext()) return invokeOutcome<ProviderCooldown[]>('provider_cooldown_list')
  return fromWeb(await getJson<ProviderCooldown[]>('/provider-cooldown'))
}

export async function pauseProviderCooldown(
  accountKey: string,
  reason?: string
): Promise<RoutingOutcome<ProviderCooldown>> {
  if (isTauriContext()) {
    return invokeOutcome<ProviderCooldown>('provider_cooldown_pause', {
      accountKey,
      reason: reason ?? null
    })
  }
  return fromWeb(
    await postJson<ProviderCooldown>('/provider-cooldown/pause', {
      accountKey,
      ...(reason ? { reason } : {})
    })
  )
}

export async function resumeProviderCooldown(
  accountKey: string
): Promise<RoutingOutcome<ProviderCooldown>> {
  if (isTauriContext()) {
    return invokeOutcome<ProviderCooldown>('provider_cooldown_resume', { accountKey })
  }
  return fromWeb(await postJson<ProviderCooldown>('/provider-cooldown/resume', { accountKey }))
}

/**
 * Pool recovery clears only an automatic cooldown. A manual pause committed
 * on the host stays paused (the host evaluates the status atomically).
 */
export async function resumePoolCooldown(
  accountKey: string
): Promise<RoutingOutcome<ProviderCooldown>> {
  if (isTauriContext()) {
    return invokeOutcome<ProviderCooldown>('provider_cooldown_resume_cooldown', { accountKey })
  }
  return fromWeb(
    await postJson<ProviderCooldown>('/provider-cooldown/resume-cooldown', { accountKey })
  )
}

export async function resolveRoutingSlot(poolId: string): Promise<RoutingOutcome<ModelPoolSlot>> {
  if (isTauriContext()) return invokeOutcome<ModelPoolSlot>('routing_resolve_slot', { poolId })
  return fromWeb(await postJson<ModelPoolSlot>('/routing/resolve-slot', { poolId }))
}

/** Unified host initial-route decision for a new bot session (Item #238). */
export async function resolveInitialRoute(
  binding: import('@/lib/bots-api').EngineBinding
): Promise<RoutingOutcome<InitialRouteDecision>> {
  if (isTauriContext()) {
    return invokeOutcome<InitialRouteDecision>('routing_resolve_initial', {
      request: { binding }
    })
  }
  return fromWeb(await postJson<InitialRouteDecision>('/routing/resolve-initial', { binding }))
}

export async function recordRoutingFailure(
  input: RecordFailureInput
): Promise<RoutingOutcome<RecordFailureResult>> {
  if (isTauriContext()) {
    return invokeOutcome<RecordFailureResult>('routing_record_failure', { request: input })
  }
  return fromWeb(await postJson<RecordFailureResult>('/routing/record-failure', input))
}

export async function getSessionActiveBinding(
  sessionId: string
): Promise<RoutingOutcome<SessionActiveBinding | null>> {
  if (isTauriContext()) {
    return invokeOutcome<SessionActiveBinding | null>('session_bindings_get', { sessionId })
  }
  return fromWeb(
    await getJson<SessionActiveBinding | null>(
      `/session-bindings/get?sessionId=${encodeURIComponent(sessionId)}`
    )
  )
}

export async function setSessionActiveBinding(
  sessionId: string,
  binding: SessionActiveBinding
): Promise<RoutingOutcome<SessionActiveBinding>> {
  if (isTauriContext()) {
    return invokeOutcome<SessionActiveBinding>('session_bindings_set', { sessionId, binding })
  }
  return fromWeb(await postJson<SessionActiveBinding>('/session-bindings', { sessionId, binding }))
}

export async function listSessionActiveBindings(): Promise<
  RoutingOutcome<Record<string, SessionActiveBinding>>
> {
  if (isTauriContext()) {
    return invokeOutcome<Record<string, SessionActiveBinding>>('session_bindings_list')
  }
  return fromWeb(await getJson<Record<string, SessionActiveBinding>>('/session-bindings'))
}
