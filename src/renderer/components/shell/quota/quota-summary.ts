import type {
  AntigravityAccountsSnapshot,
  AntigravityAccountUsage,
  AntigravityUsageWindow
} from '@shared/types/antigravity-accounts.types'
import type {
  ClaudeAccountsSnapshot,
  ClaudeAccountUsage,
  ClaudeUsageWindow
} from '@shared/types/claude-accounts.types'
import type {
  CodexAccountsSnapshot,
  CodexAccountUsage,
  CodexUsageWindow
} from '@shared/types/codex-accounts.types'
import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage,
  CommandCodeUsageWindow
} from '@shared/types/commandcode-accounts.types'
import { type AccountTone, accountReadiness } from '@/components/settings/provider/account-status'
import { antigravityAccountReadiness } from '@/components/settings/provider/antigravity-account-status'
import type { ApiProviderQuota } from '@/components/settings/provider/api-provider-quota'
import { codexAccountReadiness } from '@/components/settings/provider/codex-account-status'
import { canonicalAgentId } from '@/lib/agents/agent-aliases'
import {
  planLabel as antigravityPlanLabel,
  antigravityWindowLabel,
  antigravityWindowOpen,
  primaryAntigravityWindow
} from '@/lib/antigravity-usage-format'
import type { ApiProviderView } from '@/lib/api-providers'
import {
  planLabel as claudePlanLabel,
  usageWindowLabel as claudeWindowLabel,
  formatUsageReset,
  primaryUsageWindow as primaryClaudeWindow,
  type UsageTone,
  usageTone
} from '@/lib/claude-usage-format'
import {
  planLabel as codexPlanLabel,
  codexResetSeconds,
  codexWindowLabel,
  codexWindowShort,
  primaryCodexWindow
} from '@/lib/codex-usage-format'

export type BuiltinQuotaProviderId = 'antigravity' | 'claude' | 'codex' | 'commandcode'
/** API account quota rows use `api:<saved provider id>`. */
export type QuotaProviderId = BuiltinQuotaProviderId | `api:${string}`
export type QuotaDisplayMode = 'remaining' | 'used'
export type QuotaDensity = 'detailed' | 'compact'

export interface QuotaWindowItem {
  id: string
  /** Full label for Level-2 flyout, e.g. "Gemini · Weekly" or "5-hour". */
  label: string
  /** Compact label for Level-1 mini-bar grid, e.g. "Gemini Wk" or "5h". */
  shortLabel: string
  /** Percent used (0–100) as reported by the host. */
  usedPercent: number
  /** Tone derived from usedPercent (warning >= 80%, critical >= 100%). */
  tone: UsageTone
  /** ISO-8601 reset time when known. */
  resetsAt: string | null
  /** Human-readable reset text, e.g. "resets in 4h 42m". */
  resetLabel: string | null
}

export interface QuotaAccountSummary {
  id: string
  name: string
  isDefault: boolean
  plan: string | null
  tone: AccountTone
  /** Readiness / usage summary when there are no windows to show. */
  statusLabel: string
  usageStatus: 'ok' | 'signed_out' | 'not_checked' | 'unavailable' | 'error' | 'loading'
  /**
   * Confirmed signed in. The popover only lists a provider while at least one
   * of its accounts is activated: an account the host could not confirm (or
   * one with no accounts at all) has nothing to query.
   */
  activated: boolean
  checkedAt: number | null
  windows: QuotaWindowItem[]
  primaryWindow: QuotaWindowItem | null
}

export interface ProviderQuotaSummary {
  id: QuotaProviderId
  name: string
  iconKey: string
  loading: boolean
  refreshing: boolean
  error: string | null
  activeAccount: QuotaAccountSummary | null
  savedAccounts: QuotaAccountSummary[]
  /** Tightest (most used) active window on the active account. */
  primaryWindow: QuotaWindowItem | null
  /** Earliest upcoming reset label on the active account. */
  nearestReset: string | null
  /** Oldest checkedAt across loaded accounts for this provider (epoch ms). */
  lastChecked: number | null
  /** Short status copy when the provider has no windows to show. */
  statusLabel: string
  tone: UsageTone | 'muted'
}

export interface QuotaTriggerSummary {
  /** Tightest display percent (0–100) across signed-in providers with meters, or null if none. */
  percent: number | null
  /** Underlying used percent (0–100) of the tightest window, or null if none. */
  usedPercent: number | null
  /** Name of the provider driving the tightest window (for tooltips). */
  providerName: string | null
  tone: UsageTone | 'muted'
}

/** Convert host used% (0–100) to the displayed percentage for Remaining or Used mode. */
export function displayPercent(usedPercent: number, mode: QuotaDisplayMode): number {
  const clamped = Math.max(0, Math.min(100, Math.round(usedPercent)))
  return mode === 'remaining' ? 100 - clamped : clamped
}

/** Width (0–100) of a quota bar track. Non-zero values keep a small visible sliver. */
export function barFillPercent(usedPercent: number, mode: QuotaDisplayMode): number {
  const value = displayPercent(usedPercent, mode)
  if (value <= 0) return 0
  return Math.min(100, Math.max(2, value))
}

/** Sentence-case reset label, e.g. "Resets in 4h 42m". */
export function sentenceResetLabel(resetsAt: string | null, now = Date.now()): string | null {
  const raw = formatUsageReset(resetsAt, now)
  if (!raw) return null
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

function shortAntigravityLabel(window: AntigravityUsageWindow): string {
  const label = antigravityWindowLabel(window)
  // Compress common long host labels like "Gemini Models · Weekly Limit Remaining"
  const compact = label
    .replace(/\s*Models?\b/gi, '')
    .replace(/\s*Limit\s*Remaining/gi, '')
    .replace(/\s*Remaining/gi, '')
    .replace(/\s*·\s*/g, ' ')
    .replace(/\bWeekly\b/gi, 'Wk')
    .replace(/\b5-hour\b/gi, '5h')
    .replace(/\s+/g, ' ')
    .trim()
  return compact || label
}

function shortClaudeLabel(window: ClaudeUsageWindow): string {
  if (window.kind === 'session') return '5h'
  if (window.kind === 'weekly_all') return 'Weekly'
  if (window.kind === 'weekly_scoped' && window.scope) return `${window.scope} Wk`
  return claudeWindowLabel(window)
}

function mapClaudeWindow(window: ClaudeUsageWindow, now: number): QuotaWindowItem {
  return {
    id: `${window.kind}:${window.scope ?? ''}`,
    label: claudeWindowLabel(window),
    shortLabel: shortClaudeLabel(window),
    usedPercent: window.percent,
    tone: usageTone(window.percent),
    resetsAt: window.resetsAt,
    resetLabel: sentenceResetLabel(window.resetsAt, now)
  }
}

function mapCodexWindow(window: CodexUsageWindow, now: number): QuotaWindowItem {
  return {
    id: window.kind,
    label: codexWindowLabel(window),
    shortLabel: codexWindowShort(window),
    usedPercent: window.percent,
    tone: usageTone(window.percent),
    resetsAt: window.resetsAt,
    resetLabel: sentenceResetLabel(window.resetsAt, now)
  }
}

function mapAntigravityWindow(window: AntigravityUsageWindow, now: number): QuotaWindowItem {
  const full = antigravityWindowLabel(window)
    .replace(/\s*Limit\s*Remaining/gi, '')
    .replace(/\s*Remaining/gi, '')
    .trim()
  return {
    id: window.modelId,
    label: full || antigravityWindowLabel(window),
    shortLabel: shortAntigravityLabel(window),
    usedPercent: window.percent,
    tone: usageTone(window.percent),
    resetsAt: window.resetsAt,
    resetLabel: sentenceResetLabel(window.resetsAt, now)
  }
}

function earliestResetLabel(windows: readonly QuotaWindowItem[], now: number): string | null {
  let bestAt: number | null = null
  let bestResetsAt: string | null = null
  for (const w of windows) {
    if (!w.resetsAt) continue
    const ms = Date.parse(w.resetsAt)
    if (!Number.isFinite(ms)) continue
    if (bestAt === null || ms < bestAt) {
      bestAt = ms
      bestResetsAt = w.resetsAt
    }
  }
  return sentenceResetLabel(bestResetsAt, now)
}

function oldestCheckedAt(accounts: readonly QuotaAccountSummary[]): number | null {
  let oldest: number | null = null
  for (const account of accounts) {
    if (!account.checkedAt || account.checkedAt <= 0) continue
    if (oldest === null || account.checkedAt < oldest) oldest = account.checkedAt
  }
  return oldest
}

function pickActiveAndSaved(accounts: QuotaAccountSummary[]): {
  activeAccount: QuotaAccountSummary | null
  savedAccounts: QuotaAccountSummary[]
} {
  if (accounts.length === 0) return { activeAccount: null, savedAccounts: [] }
  const defaultIdx = accounts.findIndex((a) => a.isDefault)
  const activeIdx = defaultIdx >= 0 ? defaultIdx : 0
  const activeAccount = accounts[activeIdx] ?? null
  const savedAccounts = accounts.filter((_, idx) => idx !== activeIdx)
  return { activeAccount, savedAccounts }
}

function providerTone(
  activeAccount: QuotaAccountSummary | null,
  primaryWindow: QuotaWindowItem | null
): UsageTone | 'muted' {
  if (!activeAccount || !primaryWindow) return 'muted'
  return primaryWindow.tone
}

function accountStatusText(
  usageStatus: QuotaAccountSummary['usageStatus'],
  hasWindows: boolean
): string {
  switch (usageStatus) {
    case 'signed_out':
      return 'Signed out'
    case 'not_checked':
      return 'Usage unknown: not checked yet'
    case 'unavailable':
      return 'No plan limits'
    case 'error':
      return 'Usage unavailable'
    case 'loading':
      return 'Loading…'
    case 'ok':
      return hasWindows ? 'Signed in' : 'No usage yet'
  }
}

function providerStatusText(
  loading: boolean,
  error: string | null,
  activeAccount: QuotaAccountSummary | null
): string {
  if (loading) return 'Loading…'
  if (error) return 'Unavailable'
  if (!activeAccount) return 'No accounts'
  switch (activeAccount.usageStatus) {
    case 'signed_out':
      return 'Signed out'
    case 'not_checked':
      return 'Not checked yet'
    case 'unavailable':
      return 'No subscription'
    case 'error':
      return 'Usage unavailable'
    case 'loading':
      return 'Loading…'
    case 'ok':
      return activeAccount.windows.length > 0 ? 'Active' : 'No usage yet'
  }
}

export function buildAntigravitySummary(
  snapshot: AntigravityAccountsSnapshot | null,
  usage: Record<string, AntigravityAccountUsage>,
  state: { loading: boolean; refreshing: boolean; error: string | null },
  now = Date.now()
): ProviderQuotaSummary {
  const accounts: QuotaAccountSummary[] = (snapshot?.accounts ?? []).map((account) => {
    const read = usage[account.id]
    const readiness = antigravityAccountReadiness(account, read)
    const isSignedOut = readiness === 'signed-out'
    const usageStatus: QuotaAccountSummary['usageStatus'] = isSignedOut
      ? 'signed_out'
      : !read
        ? state.loading
          ? 'loading'
          : 'not_checked'
        : read.status
    const windows =
      usageStatus === 'ok' && read
        ? read.windows
            .filter((w) => antigravityWindowOpen(w, now))
            .map((w) => mapAntigravityWindow(w, now))
        : []
    const primaryRaw = primaryAntigravityWindow(read, now)
    const primaryWindow = primaryRaw ? mapAntigravityWindow(primaryRaw, now) : (windows[0] ?? null)
    const tone: AccountTone = isSignedOut
      ? 'signed-out'
      : readiness === 'unconfirmed'
        ? 'unknown'
        : primaryWindow?.tone === 'critical'
          ? 'critical'
          : primaryWindow?.tone === 'warning'
            ? 'warning'
            : 'ok'
    return {
      id: account.id,
      name: account.name,
      isDefault: account.id === snapshot?.defaultAccountId,
      plan: antigravityPlanLabel(read?.planType ?? null),
      tone,
      statusLabel: accountStatusText(usageStatus, windows.length > 0),
      usageStatus,
      activated: readiness === 'ready',
      checkedAt: read && read.checkedAt > 0 ? read.checkedAt : null,
      windows,
      primaryWindow
    }
  })

  const { activeAccount, savedAccounts } = pickActiveAndSaved(accounts)
  const primaryWindow = activeAccount?.primaryWindow ?? null
  return {
    id: 'antigravity',
    name: 'Antigravity',
    iconKey: 'acp:antigravity-acp',
    loading: state.loading,
    refreshing: state.refreshing,
    error: state.error,
    activeAccount,
    savedAccounts,
    primaryWindow,
    nearestReset: activeAccount ? earliestResetLabel(activeAccount.windows, now) : null,
    lastChecked: oldestCheckedAt(accounts),
    statusLabel: providerStatusText(state.loading, state.error, activeAccount),
    tone: providerTone(activeAccount, primaryWindow)
  }
}

export function buildClaudeSummary(
  snapshot: ClaudeAccountsSnapshot | null,
  usage: Record<string, ClaudeAccountUsage>,
  state: { loading: boolean; refreshing: boolean; error: string | null },
  now = Date.now()
): ProviderQuotaSummary {
  const accounts: QuotaAccountSummary[] = (snapshot?.accounts ?? []).map((account) => {
    const read = usage[account.id]
    const readiness = accountReadiness(account, read)
    const isSignedOut = readiness === 'signed-out'
    const usageStatus: QuotaAccountSummary['usageStatus'] = isSignedOut
      ? 'signed_out'
      : !read
        ? state.loading
          ? 'loading'
          : 'unavailable'
        : read.status
    const windows =
      usageStatus === 'ok' && read ? read.windows.map((w) => mapClaudeWindow(w, now)) : []
    const primaryRaw = primaryClaudeWindow(read)
    const primaryWindow = primaryRaw ? mapClaudeWindow(primaryRaw, now) : (windows[0] ?? null)
    const tone: AccountTone = isSignedOut
      ? 'signed-out'
      : readiness === 'unconfirmed'
        ? 'unknown'
        : primaryWindow?.tone === 'critical'
          ? 'critical'
          : primaryWindow?.tone === 'warning'
            ? 'warning'
            : 'ok'
    return {
      id: account.id,
      name: account.name,
      isDefault: account.id === snapshot?.defaultAccountId,
      plan: claudePlanLabel(read?.subscriptionType ?? null),
      tone,
      statusLabel: accountStatusText(usageStatus, windows.length > 0),
      usageStatus,
      activated: readiness === 'ready',
      checkedAt: read && read.checkedAt > 0 ? read.checkedAt : null,
      windows,
      primaryWindow
    }
  })

  const { activeAccount, savedAccounts } = pickActiveAndSaved(accounts)
  const primaryWindow = activeAccount?.primaryWindow ?? null
  return {
    id: 'claude',
    name: 'Claude Code',
    iconKey: 'acp:claude-acp',
    loading: state.loading,
    refreshing: state.refreshing,
    error: state.error,
    activeAccount,
    savedAccounts,
    primaryWindow,
    nearestReset: activeAccount ? earliestResetLabel(activeAccount.windows, now) : null,
    lastChecked: oldestCheckedAt(accounts),
    statusLabel: providerStatusText(state.loading, state.error, activeAccount),
    tone: providerTone(activeAccount, primaryWindow)
  }
}

export function buildCodexSummary(
  snapshot: CodexAccountsSnapshot | null,
  usage: Record<string, CodexAccountUsage>,
  state: { loading: boolean; refreshing: boolean; error: string | null },
  now = Date.now()
): ProviderQuotaSummary {
  const accounts: QuotaAccountSummary[] = (snapshot?.accounts ?? []).map((account) => {
    const read = usage[account.id]
    const readiness = codexAccountReadiness(account, read)
    const isSignedOut = readiness === 'signed-out'
    const usageStatus: QuotaAccountSummary['usageStatus'] = isSignedOut
      ? 'signed_out'
      : !read
        ? state.loading
          ? 'loading'
          : 'unavailable'
        : read.status
    const windows =
      usageStatus === 'ok' && read
        ? read.windows
            .filter((w) => {
              const resetAt = codexResetSeconds(w)
              return resetAt === null || resetAt * 1000 > now
            })
            .map((w) => mapCodexWindow(w, now))
        : []
    const primaryRaw = primaryCodexWindow(read, now)
    const primaryWindow = primaryRaw ? mapCodexWindow(primaryRaw, now) : (windows[0] ?? null)
    const tone: AccountTone = isSignedOut
      ? 'signed-out'
      : readiness === 'unconfirmed'
        ? 'unknown'
        : primaryWindow?.tone === 'critical'
          ? 'critical'
          : primaryWindow?.tone === 'warning'
            ? 'warning'
            : 'ok'
    return {
      id: account.id,
      name: account.name,
      isDefault: account.id === snapshot?.defaultAccountId,
      plan: codexPlanLabel(read?.planType ?? null),
      tone,
      statusLabel: accountStatusText(usageStatus, windows.length > 0),
      usageStatus,
      activated: readiness === 'ready',
      checkedAt: read && read.checkedAt > 0 ? read.checkedAt : null,
      windows,
      primaryWindow
    }
  })

  const { activeAccount, savedAccounts } = pickActiveAndSaved(accounts)
  const primaryWindow = activeAccount?.primaryWindow ?? null
  return {
    id: 'codex',
    name: 'Codex',
    iconKey: 'acp:codex-acp',
    loading: state.loading,
    refreshing: state.refreshing,
    error: state.error,
    activeAccount,
    savedAccounts,
    primaryWindow,
    nearestReset: activeAccount ? earliestResetLabel(activeAccount.windows, now) : null,
    lastChecked: oldestCheckedAt(accounts),
    statusLabel: providerStatusText(state.loading, state.error, activeAccount),
    tone: providerTone(activeAccount, primaryWindow)
  }
}

function mapCommandCodeWindow(window: CommandCodeUsageWindow, now: number): QuotaWindowItem {
  return {
    id: window.kind,
    label: 'Credits',
    shortLabel: 'Credits',
    usedPercent: window.percent,
    tone: usageTone(window.percent),
    resetsAt: window.resetsAt,
    resetLabel: sentenceResetLabel(window.resetsAt, now)
  }
}

export function buildCommandCodeSummary(
  snapshot: CommandCodeAccountsSnapshot | null,
  usage: Record<string, CommandCodeAccountUsage>,
  state: { loading: boolean; refreshing: boolean; error: string | null },
  now = Date.now()
): ProviderQuotaSummary {
  const accounts: QuotaAccountSummary[] = (snapshot?.accounts ?? []).map((account) => {
    const read = usage[account.id]
    const signedIn = account.signedIn === true
    const isSignedOut = account.signedIn === false || read?.status === 'signed_out'
    const usageStatus: QuotaAccountSummary['usageStatus'] = isSignedOut
      ? 'signed_out'
      : read?.status === 'ok'
        ? 'ok'
        : read?.status === 'error'
          ? 'error'
          : read?.status === 'unavailable'
            ? 'unavailable'
            : state.loading || state.refreshing
              ? 'loading'
              : 'not_checked'
    const windows =
      usageStatus === 'ok' && read
        ? read.windows.map((window) => mapCommandCodeWindow(window, now))
        : []
    const primaryWindow = windows[0] ?? null
    const tone: AccountTone = isSignedOut
      ? 'signed-out'
      : !signedIn
        ? 'unknown'
        : primaryWindow?.tone === 'critical'
          ? 'critical'
          : primaryWindow?.tone === 'warning'
            ? 'warning'
            : 'ok'
    return {
      id: account.id,
      name: account.name,
      isDefault: account.id === snapshot?.defaultAccountId,
      plan: claudePlanLabel(read?.planType ?? null),
      tone,
      statusLabel: accountStatusText(usageStatus, windows.length > 0),
      usageStatus,
      activated: signedIn && !isSignedOut,
      checkedAt: read && read.checkedAt > 0 ? read.checkedAt : null,
      windows,
      primaryWindow
    }
  })

  const { activeAccount, savedAccounts } = pickActiveAndSaved(accounts)
  const primaryWindow = activeAccount?.primaryWindow ?? null
  return {
    id: 'commandcode',
    name: 'Command Code',
    iconKey: 'acp:command-code-acp',
    loading: state.loading,
    refreshing: state.refreshing,
    error: state.error,
    activeAccount,
    savedAccounts,
    primaryWindow,
    nearestReset: activeAccount ? earliestResetLabel(activeAccount.windows, now) : null,
    lastChecked: oldestCheckedAt(accounts),
    statusLabel: providerStatusText(state.loading, state.error, activeAccount),
    tone: providerTone(activeAccount, primaryWindow)
  }
}

const API_CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  CNY: '¥',
  RMB: '¥',
  EUR: '€',
  GBP: '£',
  JPY: '¥'
}

function formatApiBalance(quota: ApiProviderQuota | undefined): string | null {
  const balance = quota?.balance
  if (!balance) return null
  if (balance.formatted?.trim()) return balance.formatted.trim()
  const code = balance.currency.trim().toUpperCase()
  const symbol = API_CURRENCY_SYMBOLS[code]
  const abs = Math.abs(balance.amount)
  const digits = abs > 0 && abs < 1 ? 4 : 2
  const number = balance.amount.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits
  })
  if (symbol) return `${symbol}${number}`
  return code ? `${number} ${code}` : number
}

/**
 * One activated API account (MiniMaxPlan, DeepSeek, …) as a provider quota row.
 * Windows become percentage bars; pay-as-you-go balances render as the status
 * text so the Rail popover lists every activated account alongside OAuth ones.
 */
export function buildApiProviderSummary(
  provider: ApiProviderView,
  quota: ApiProviderQuota | undefined,
  state: { loading: boolean; refreshing: boolean; error: string | null },
  now = Date.now()
): ProviderQuotaSummary {
  const providerId: QuotaProviderId = `api:${provider.id}`
  const hasApiKey = provider.hasApiKey !== false
  const quotaStatus = quota?.status
  const quotaWindows = hasApiKey
    ? (quota?.windows ?? []).map<QuotaWindowItem>((window, index) => {
        const percent = Math.max(0, Math.min(100, window.percent))
        return {
          id: `${window.id || window.label || 'window'}:${index}`,
          label: window.label || window.id || 'Window',
          shortLabel: window.label || window.id || 'Window',
          usedPercent: percent,
          tone: usageTone(percent),
          resetsAt: window.resetsAt ?? null,
          resetLabel: sentenceResetLabel(window.resetsAt ?? null, now)
        }
      })
    : []
  const windows = quotaWindows
  const primaryWindow =
    windows.length > 0
      ? windows.reduce((tightest, window) =>
          window.usedPercent > tightest.usedPercent ? window : tightest
        )
      : null
  const usageStatus: QuotaAccountSummary['usageStatus'] = !hasApiKey
    ? 'unavailable'
    : quotaStatus === 'ok'
      ? 'ok'
      : quotaStatus === 'error'
        ? 'error'
        : quotaStatus === 'unsupported'
          ? 'unavailable'
          : state.loading || state.refreshing
            ? 'loading'
            : 'not_checked'
  const balanceLabel = hasApiKey && quotaStatus === 'ok' ? formatApiBalance(quota) : null
  const errorLabel: string | null =
    quotaStatus === 'error' ? quota?.message?.trim() || 'Usage unavailable' : state.error
  const statusLabel: string = !hasApiKey
    ? '待配置密钥'
    : (balanceLabel ??
      (quotaStatus === 'error'
        ? (errorLabel ?? 'Usage unavailable')
        : quotaStatus === 'unsupported'
          ? 'No plan limits'
          : quotaStatus === 'ok'
            ? windows.length > 0
              ? 'Active'
              : 'No usage yet'
            : state.loading || state.refreshing
              ? 'Loading…'
              : 'Not checked yet'))
  const plan = hasApiKey ? quota?.planName?.trim() || null : null
  const tone: AccountTone = !hasApiKey
    ? 'waiting'
    : provider.enabled === false
      ? 'signed-out'
      : quotaStatus === 'error'
        ? 'unknown'
        : 'ok'
  const account: QuotaAccountSummary = {
    id: provider.id,
    name: provider.name,
    isDefault: true,
    plan,
    tone,
    statusLabel,
    usageStatus,
    activated: provider.enabled !== false && hasApiKey,
    checkedAt: hasApiKey ? (quota?.checkedAt ?? null) : null,
    windows,
    primaryWindow
  }
  const providerToneValue = providerTone(account, primaryWindow)
  return {
    id: providerId,
    name: provider.name,
    iconKey: '',
    loading: hasApiKey && state.loading && quotaStatus === undefined,
    refreshing: hasApiKey && (state.refreshing || usageStatus === 'loading'),
    error: !hasApiKey
      ? null
      : quotaStatus === 'error'
        ? errorLabel
        : provider.enabled === false
          ? state.error
          : null,
    activeAccount: account,
    savedAccounts: [],
    primaryWindow,
    nearestReset: earliestResetLabel(windows, now),
    lastChecked: account.checkedAt,
    statusLabel: account.statusLabel,
    tone: providerToneValue
  }
}

const QUOTA_PROVIDER_BY_AGENT_ID: Record<string, QuotaProviderId> = {
  'codex-acp': 'codex',
  'claude-acp': 'claude',
  'antigravity-acp': 'antigravity',
  'command-code-acp': 'commandcode'
}

/** Map the agent a conversation runs on to the account-quota source it uses. */
export function quotaProviderForAgentId(
  agentConfigId: string | null | undefined
): QuotaProviderId | null {
  if (!agentConfigId) return null
  return QUOTA_PROVIDER_BY_AGENT_ID[canonicalAgentId(agentConfigId)] ?? null
}

/** Trigger summary for one provider, or null when it has no active usage window. */
export function quotaTriggerForProvider(
  provider: ProviderQuotaSummary | null | undefined,
  mode: QuotaDisplayMode
): QuotaTriggerSummary | null {
  const win = provider?.primaryWindow
  if (!provider || !win) return null
  return {
    percent: displayPercent(win.usedPercent, mode),
    usedPercent: Math.max(0, Math.min(100, Math.round(win.usedPercent))),
    providerName: provider.name,
    tone: win.tone
  }
}

/**
 * Compute the Rail footer trigger summary from the tightest (most used) active
 * window across all providers so low or exhausted quota surfaces immediately.
 * Callers with an active chat prefer {@link quotaTriggerForProvider} for that
 * chat's provider and fall back to this global summary.
 */
export function overallQuotaTrigger(
  providers: readonly ProviderQuotaSummary[],
  mode: QuotaDisplayMode
): QuotaTriggerSummary {
  let tightest: { usedPercent: number; providerName: string; tone: UsageTone } | null = null
  for (const provider of providers) {
    const win = provider.primaryWindow
    if (!win) continue
    if (!tightest || win.usedPercent > tightest.usedPercent) {
      tightest = {
        usedPercent: win.usedPercent,
        providerName: provider.name,
        tone: win.tone
      }
    }
  }
  if (!tightest) {
    return { percent: null, usedPercent: null, providerName: null, tone: 'muted' }
  }
  return {
    percent: displayPercent(tightest.usedPercent, mode),
    usedPercent: Math.max(0, Math.min(100, Math.round(tightest.usedPercent))),
    providerName: tightest.providerName,
    tone: tightest.tone
  }
}
