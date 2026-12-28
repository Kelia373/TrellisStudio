import type {
  UsageAnalyticsAccount,
  UsageAnalyticsCost,
  UsageAnalyticsResponse,
  UsageAnalyticsTokens,
  UsageRange
} from '@/lib/usage-analytics'
import type { AppLanguage } from '@/types/settings'

export type UsageSortKey = 'tokens' | 'cost'
export type UsageScope = 'overview' | string
export type TokenSegmentKey = 'cached' | 'freshInput' | 'output' | 'reasoning'

export interface TokenSegment {
  key: TokenSegmentKey
  tokens: number
  ratio: number
  cost: number | null
}

export interface HeatmapCell {
  date: string
  tokens: number
  cost: number | null
  sessions: number
  level: 0 | 1 | 2 | 3 | 4
}

export interface AggregatedUsageView {
  scope: UsageScope
  selectedAccount: UsageAnalyticsAccount | null
  /** True when the workspace has zero usage accounts at all. */
  hasNoAccounts: boolean
  /** True in overview mode when accounts exist, but none are included in overview. */
  allExcluded: boolean
  totalAccounts: number
  includedAccounts: number
  tokens: UsageAnalyticsTokens
  cost: UsageAnalyticsCost | null
  cacheSavedCost: number | null
  /** Cached / (cached + freshInput) * 100, or null when no input tokens exist. */
  cacheHitRate: number | null
  hasUnknownPricing: boolean
  estimated: boolean
  sessions: number
  turns: number
  activeDays: number
  rangeDays: number | null
  dailyAverageTokens: number
  peakDay: { date: string; tokens: number } | null
  workingDurationMs: number
  segments: TokenSegment[]
  heatmap: HeatmapCell[]
}

const MS_PER_DAY = 86_400_000
const MAX_ALL_HEATMAP_DAYS = 182

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude',
  'claude-code': 'Claude',
  'claude-acp': 'Claude',
  codex: 'Codex',
  'codex-acp': 'Codex',
  antigravity: 'Antigravity',
  'antigravity-acp': 'Antigravity',
  opencode: 'OpenCode',
  commandcode: 'Command Code',
  'command-code': 'Command Code',
  'command-code-acp': 'Command Code',
  gemini: 'Gemini',
  cursor: 'Cursor',
  muse: 'Muse'
}

const PROVIDER_ICON_KEYS: Readonly<Record<string, string>> = {
  claude: 'acp:claude-acp',
  'claude-code': 'acp:claude-acp',
  'claude-acp': 'acp:claude-acp',
  codex: 'acp:codex-acp',
  'codex-acp': 'acp:codex-acp',
  antigravity: 'acp:antigravity-acp',
  'antigravity-acp': 'acp:antigravity-acp',
  opencode: 'acp:opencode',
  commandcode: 'acp:command-code-acp',
  'command-code': 'acp:command-code-acp',
  'command-code-acp': 'acp:command-code-acp',
  gemini: 'acp:gemini',
  cursor: 'acp:cursor'
}

export function providerDisplayName(provider: string): string {
  const key = provider.trim().toLowerCase()
  if (PROVIDER_DISPLAY_NAMES[key]) return PROVIDER_DISPLAY_NAMES[key]
  if (!key) return 'Unknown'
  return key.charAt(0).toUpperCase() + key.slice(1)
}

export function providerIconKey(provider: string): string {
  const key = provider.trim().toLowerCase()
  return PROVIDER_ICON_KEYS[key] ?? `acp:${key}`
}

function toLocalIsoDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseIsoDateLocal(isoDate: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  return new Date(year, month - 1, day)
}

function rangeDayCount(range: UsageRange): number | null {
  switch (range) {
    case '7d':
      return 7
    case '30d':
      return 30
    case '90d':
      return 90
    case 'all':
      return null
  }
}

function resolveHeatmapDaySpan(
  range: UsageRange,
  dates: readonly string[],
  trackingSince: string | null,
  endDate: Date
): number {
  if (range === '7d') return 7
  if (range === '30d') return 35
  if (range === '90d') return 91

  let earliestMs = endDate.getTime() - 34 * MS_PER_DAY
  const candidates = trackingSince ? [trackingSince, ...dates] : dates
  for (const raw of candidates) {
    const parsed = parseIsoDateLocal(raw)
    if (parsed && parsed.getTime() < earliestMs) {
      earliestMs = parsed.getTime()
    }
  }
  const spanDays = Math.floor((endDate.getTime() - earliestMs) / MS_PER_DAY) + 1
  const clamped = Math.max(35, Math.min(MAX_ALL_HEATMAP_DAYS, spanDays))
  return Math.ceil(clamped / 7) * 7
}

function buildHeatmap(
  accounts: readonly UsageAnalyticsAccount[],
  range: UsageRange,
  trackingSince: string | null,
  nowMs: number
): { cells: HeatmapCell[]; activeDays: number; peakDay: { date: string; tokens: number } | null } {
  const byDate = new Map<
    string,
    { tokens: number; cost: number; hasCost: boolean; sessions: number }
  >()

  for (const account of accounts) {
    for (const point of account.dailySeries) {
      const existing = byDate.get(point.date) ?? {
        tokens: 0,
        cost: 0,
        hasCost: false,
        sessions: 0
      }
      existing.tokens += point.tokens
      existing.sessions += point.sessions
      if (point.cost !== null) {
        existing.cost += point.cost
        existing.hasCost = true
      }
      byDate.set(point.date, existing)
    }
  }

  const today = new Date(nowMs)
  const endDate = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const allDates = Array.from(byDate.keys())
  const spanDays = resolveHeatmapDaySpan(range, allDates, trackingSince, endDate)

  let maxTokens = 0
  let activeDays = 0
  let peakDay: { date: string; tokens: number } | null = null

  for (const [date, agg] of byDate) {
    if (agg.tokens > 0) {
      activeDays += 1
      if (agg.tokens > maxTokens) {
        maxTokens = agg.tokens
        peakDay = { date, tokens: agg.tokens }
      }
    }
  }

  const cells: HeatmapCell[] = []
  for (let offset = spanDays - 1; offset >= 0; offset -= 1) {
    const day = new Date(endDate.getTime() - offset * MS_PER_DAY)
    const iso = toLocalIsoDate(day)
    const entry = byDate.get(iso)
    const tokens = entry?.tokens ?? 0
    const sessions = entry?.sessions ?? 0
    const cost = entry?.hasCost ? entry.cost : null
    let level: 0 | 1 | 2 | 3 | 4 = 0
    if (tokens > 0 && maxTokens > 0) {
      const ratio = tokens / maxTokens
      if (ratio >= 0.75) level = 4
      else if (ratio >= 0.45) level = 3
      else if (ratio >= 0.2) level = 2
      else level = 1
    }
    cells.push({ date: iso, tokens, cost, sessions, level })
  }

  return { cells, activeDays, peakDay }
}

/**
 * Pure selector deriving overview or single-account metrics, proportional
 * token breakdown segments, and calendar heatmap cells from a response slice.
 */
export function aggregateUsageView(
  response: UsageAnalyticsResponse,
  scope: UsageScope,
  nowMs: number = response.updatedAtMs || Date.now()
): AggregatedUsageView {
  const accounts = response.accounts
  const totalAccounts = accounts.length
  const includedList = accounts.filter((account) => account.includedInOverview)
  const includedAccounts = includedList.length

  const selectedAccount =
    scope === 'overview' ? null : (accounts.find((account) => account.accountId === scope) ?? null)

  const effectiveScope: UsageScope = selectedAccount ? selectedAccount.accountId : 'overview'
  const scopedAccounts = selectedAccount ? [selectedAccount] : includedList

  const hasNoAccounts = totalAccounts === 0
  const allExcluded = effectiveScope === 'overview' && totalAccounts > 0 && includedAccounts === 0

  let cached = 0
  let freshInput = 0
  let output = 0
  let reasoning = 0
  let totalTokens = 0

  let hasAnyCost = false
  let costCached = 0
  let costFresh = 0
  let costOutput = 0
  let costReasoning = 0
  let costTotal = 0

  let hasAnySaved = false
  let savedCost = 0

  let sessions = 0
  let turns = 0
  let workingDurationMs = 0
  let hasUnknownPricing = false
  let estimated = false

  for (const account of scopedAccounts) {
    cached += account.tokens.cached
    freshInput += account.tokens.freshInput
    output += account.tokens.output
    reasoning += account.tokens.reasoning
    totalTokens += account.tokens.total

    if (account.cost !== null) {
      hasAnyCost = true
      costCached += account.cost.cached
      costFresh += account.cost.freshInput
      costOutput += account.cost.output
      costReasoning += account.cost.reasoning
      costTotal += account.cost.total
    }
    if (account.cacheSavedCost !== null) {
      hasAnySaved = true
      savedCost += account.cacheSavedCost
    }
    sessions += account.sessions
    turns += account.turns
    workingDurationMs += account.workingDurationMs
    if (account.hasUnknownPricing) hasUnknownPricing = true
    if (account.estimated) estimated = true
  }

  const tokens: UsageAnalyticsTokens = {
    cached,
    freshInput,
    output,
    reasoning,
    total: totalTokens
  }

  const cost: UsageAnalyticsCost | null = hasAnyCost
    ? {
        cached: costCached,
        freshInput: costFresh,
        output: costOutput,
        reasoning: costReasoning,
        total: costTotal
      }
    : null

  const totalInput = cached + freshInput
  const cacheHitRate = totalInput > 0 ? (cached / totalInput) * 100 : null

  const {
    cells: heatmap,
    activeDays: seriesActiveDays,
    peakDay
  } = buildHeatmap(scopedAccounts, response.range, response.trackingSince, nowMs)

  // Fall back to account.activeDays when a single account has summary counts but sparse dailySeries.
  const activeDays =
    seriesActiveDays > 0
      ? seriesActiveDays
      : scopedAccounts.reduce((maxDays, acc) => Math.max(maxDays, acc.activeDays), 0)

  const dailyAverageTokens = activeDays > 0 ? totalTokens / activeDays : 0

  const segmentTotal = cached + freshInput + output + reasoning
  const denom = segmentTotal > 0 ? segmentTotal : totalTokens

  const segments: TokenSegment[] = [
    {
      key: 'cached',
      tokens: cached,
      ratio: denom > 0 ? cached / denom : 0,
      cost: cost ? cost.cached : null
    },
    {
      key: 'freshInput',
      tokens: freshInput,
      ratio: denom > 0 ? freshInput / denom : 0,
      cost: cost ? cost.freshInput : null
    },
    {
      key: 'output',
      tokens: output,
      ratio: denom > 0 ? output / denom : 0,
      cost: cost ? cost.output : null
    },
    {
      key: 'reasoning',
      tokens: reasoning,
      ratio: denom > 0 ? reasoning / denom : 0,
      cost: cost ? cost.reasoning : null
    }
  ]

  return {
    scope: effectiveScope,
    selectedAccount,
    hasNoAccounts,
    allExcluded,
    totalAccounts,
    includedAccounts,
    tokens,
    cost,
    cacheSavedCost: hasAnySaved ? savedCost : null,
    cacheHitRate,
    hasUnknownPricing,
    estimated,
    sessions,
    turns,
    activeDays,
    rangeDays: rangeDayCount(response.range),
    dailyAverageTokens,
    peakDay,
    workingDurationMs,
    segments,
    heatmap
  }
}

export function sortAccounts(
  accounts: readonly UsageAnalyticsAccount[],
  sortBy: UsageSortKey
): UsageAnalyticsAccount[] {
  return [...accounts].sort((a, b) => {
    if (sortBy === 'cost') {
      const costDiff = (b.cost?.total ?? -1) - (a.cost?.total ?? -1)
      if (costDiff !== 0) return costDiff
    }
    const tokenDiff = b.tokens.total - a.tokens.total
    if (tokenDiff !== 0) return tokenDiff
    return a.accountLabel.localeCompare(b.accountLabel)
  })
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

export function formatUsd(
  value: number | null | undefined,
  options?: { prefixTilde?: boolean }
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  const prefix = options?.prefixTilde ? '~' : ''
  if (value === 0) return `${prefix}$0.00`
  if (value > 0 && value < 0.005) return `${prefix}<$0.01`
  return `${prefix}$${value.toFixed(2)}`
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  // A real rate just under 100% (for example 99.9975% from a huge cache hit)
  // must not be rounded up to a misleading "100.0%". Keep the honest value by
  // revealing more decimals; only an exact 100% prints 100.0%.
  if (value > 0 && value < 100 && value.toFixed(1) === '100.0') {
    for (const digits of [2, 3, 4]) {
      const text = value.toFixed(digits)
      if (Number(text) < 100) return `${text}%`
    }
    return '<100%'
  }
  return `${value.toFixed(1)}%`
}

export function formatUpdatedClock(updatedAtMs: number): string {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return ''
  const date = new Date(updatedAtMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatShortDate(isoDate: string, language: AppLanguage): string {
  const parsed = parseIsoDateLocal(isoDate)
  if (!parsed) return isoDate
  const month = parsed.getMonth() + 1
  const day = parsed.getDate()
  if (language === 'zh-CN') return `${month}月${day}日`
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

export function formatRelativeTimeMs(
  timestampMs: number,
  language: AppLanguage,
  nowMs: number = Date.now()
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '—'
  const diffMs = Math.max(0, nowMs - timestampMs)
  const mins = Math.floor(diffMs / 60_000)
  const hours = Math.floor(diffMs / 3_600_000)
  const days = Math.floor(diffMs / MS_PER_DAY)

  if (language === 'zh-CN') {
    if (mins < 1) return '刚刚'
    if (mins < 60) return `${mins} 分钟前`
    if (hours < 24) return `${hours} 小时前`
    if (days === 1) return '昨天'
    if (days < 30) return `${days} 天前`
    return formatShortDate(toLocalIsoDate(new Date(timestampMs)), language)
  }

  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  if (hours < 24) return `${hours}h ago`
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days}d ago`
  return formatShortDate(toLocalIsoDate(new Date(timestampMs)), language)
}
