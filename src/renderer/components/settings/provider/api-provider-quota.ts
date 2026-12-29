/**
 * Resilient quota adapter for saved API accounts.
 *
 * Calls `fetchApiProviderQuota(providerId)` dynamically from `@/lib/api-providers`
 * when the backend/client facade exposes it; when the method does not exist yet
 * (parallel branch) or a provider has no quota endpoint, returns `unsupported`
 * silently without errors.
 */

export interface ApiProviderQuotaWindow {
  id: string
  label: string
  /** Usage percentage clamped to 0..100. */
  percent: number
  /** ISO-8601 reset timestamp when known. */
  resetsAt: string | null
  used?: number | null
  limit?: number | null
  unit?: string | null
}

export interface ApiProviderBalance {
  amount: number
  currency: string
  formatted?: string | null
  label?: string | null
  granted?: number | null
  toppedUp?: number | null
}

export interface ApiProviderQuota {
  status: 'ok' | 'unsupported' | 'error'
  kind?: 'windows' | 'balance'
  planName?: string | null
  windows?: ApiProviderQuotaWindow[]
  balance?: ApiProviderBalance | null
  checkedAt: number | null
  message?: string | null
}

type DynamicApiProvidersModule = {
  fetchApiProviderQuota?: (providerId: string) => Promise<unknown>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return null
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function normalizeResetIso(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || null
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Distinguish epoch seconds vs milliseconds.
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

function normalizeWindow(raw: unknown, index: number): ApiProviderQuotaWindow | null {
  const record = asRecord(raw)
  if (!record) return null
  const used = readNumber(record, 'used', 'consumed', 'current')
  const limit = readNumber(record, 'limit', 'total', 'quota', 'max')
  const remaining = readNumber(record, 'remaining', 'left')
  let percent = readNumber(record, 'percent', 'usedPercent', 'used_percent', 'utilization')
  if (percent === null && limit !== null && limit > 0) {
    if (used !== null) {
      percent = (used / limit) * 100
    } else if (remaining !== null) {
      percent = ((limit - remaining) / limit) * 100
    }
  }
  if (percent === null) return null
  const clamped = Math.min(100, Math.max(0, percent))
  const label =
    readString(record, 'label', 'name', 'title', 'window', 'kind') ?? `Window ${index + 1}`
  const id = readString(record, 'id', 'key', 'kind') ?? `window-${index}`
  const resetsAt = normalizeResetIso(
    record.resetsAt ?? record.resets_at ?? record.resetAt ?? record.reset_at
  )
  const unit = readString(record, 'unit')
  return {
    id,
    label,
    percent: clamped,
    resetsAt,
    used,
    limit,
    unit
  }
}

function normalizeBalance(record: Record<string, unknown>): ApiProviderBalance | null {
  const nested = asRecord(record.balance) ?? asRecord(record.credit) ?? asRecord(record.credits)
  if (nested) {
    const amount = readNumber(
      nested,
      'amount',
      'remaining',
      'available',
      'total',
      'value',
      'totalBalance',
      'total_balance'
    )
    if (amount === null) return null
    return {
      amount,
      currency: readString(nested, 'currency', 'unit') ?? readString(record, 'currency') ?? 'USD',
      formatted: readString(nested, 'formatted', 'display'),
      label: readString(nested, 'label', 'title'),
      granted: readNumber(nested, 'granted', 'grantedBalance', 'granted_balance'),
      toppedUp: readNumber(nested, 'toppedUp', 'topped_up', 'toppedUpBalance', 'topped_up_balance')
    }
  }

  const amount = readNumber(
    record,
    'balance',
    'remainingBalance',
    'remaining_balance',
    'availableBalance',
    'available_balance',
    'totalBalance',
    'total_balance',
    'amount'
  )
  if (amount === null) return null
  return {
    amount,
    currency: readString(record, 'currency', 'unit') ?? 'USD',
    formatted: readString(record, 'formattedBalance', 'formatted_balance', 'display'),
    label: readString(record, 'balanceLabel', 'balance_label'),
    granted: readNumber(record, 'grantedBalance', 'granted_balance'),
    toppedUp: readNumber(record, 'toppedUpBalance', 'topped_up_balance')
  }
}

/** Normalize any backend quota payload or outcome wrapper into a stable UI contract. */
export function normalizeApiProviderQuota(raw: unknown, now = Date.now()): ApiProviderQuota {
  const envelope = asRecord(raw)
  if (!envelope) return { status: 'unsupported', checkedAt: null }

  // Unwrap `{ ok, data, message }` facade outcomes when present.
  let payload = envelope
  if ('ok' in envelope && typeof envelope.ok === 'boolean') {
    if (!envelope.ok) {
      const message = readString(envelope, 'message', 'error')
      if (message && /unsupported|not supported|no quota/i.test(message)) {
        return { status: 'unsupported', checkedAt: null }
      }
      return { status: 'error', checkedAt: now, message }
    }
    const inner = asRecord(envelope.data)
    if (!inner) return { status: 'unsupported', checkedAt: null }
    payload = inner
  }

  const rawStatus = readString(payload, 'status')?.toLowerCase()
  const supported = payload.supported
  if (
    supported === false ||
    rawStatus === 'unsupported' ||
    rawStatus === 'unavailable' ||
    rawStatus === 'none'
  ) {
    const message = readString(payload, 'message', 'error')
    return {
      status: 'unsupported',
      checkedAt: null,
      ...(message ? { message } : {})
    }
  }
  if (rawStatus === 'error' || rawStatus === 'failed') {
    return {
      status: 'error',
      checkedAt: readNumber(payload, 'checkedAt', 'checked_at') ?? now,
      message: readString(payload, 'message', 'error')
    }
  }

  const rawWindows = Array.isArray(payload.windows)
    ? payload.windows
    : Array.isArray(payload.limits)
      ? payload.limits
      : []
  const windows = rawWindows
    .map((entry, index) => normalizeWindow(entry, index))
    .filter((entry): entry is ApiProviderQuotaWindow => entry !== null)
  const balance = normalizeBalance(payload)
  const checkedAt = readNumber(payload, 'checkedAt', 'checked_at') ?? now
  const planName = readString(payload, 'planName', 'plan_name', 'plan', 'tier')

  if (windows.length === 0 && !balance) {
    return { status: 'unsupported', checkedAt: null }
  }

  return {
    status: 'ok',
    kind: windows.length > 0 ? 'windows' : 'balance',
    planName,
    windows: windows.length > 0 ? windows : undefined,
    balance,
    checkedAt
  }
}

/**
 * Dynamically invoke `fetchApiProviderQuota` on `@/lib/api-providers` when
 * available. Returns `unsupported` silently if the backend facade is not yet
 * present or rejects with an unsupported signal.
 */
export async function fetchProviderQuotaSafe(providerId: string): Promise<ApiProviderQuota> {
  try {
    const api = (await import('@/lib/api-providers')) as unknown as DynamicApiProvidersModule
    if (typeof api.fetchApiProviderQuota !== 'function') {
      return { status: 'unsupported', checkedAt: null }
    }
    const raw = await api.fetchApiProviderQuota(providerId)
    return normalizeApiProviderQuota(raw)
  } catch {
    return { status: 'unsupported', checkedAt: null }
  }
}
