/**
 * Shared types and pure formatting helpers for the Bot Home side panel.
 * Every user-facing label is Simplified Chinese with no raw internal slugs.
 */

import type { Automation, AutomationRun } from '@shared/types/automation.types'
import type { BotHomeItemTaskSession, BotHomeMailThread } from '@/lib/bot-home-threads'
import type { BotItemAsk, BotItemDetail, BotItemStatus } from '@/lib/bot-items-api'
import type { BotMail } from '@/lib/bot-mail-api'
import { formatRelativeTimeFromMs } from '@/lib/relative-time'
import type { ChatMessage as ChatMessageType } from '@/stores/acp-store'

export type { BotHomeMailThread } from '@/lib/bot-home-threads'

/** Forward-compatible status union supporting parallel K3 `'snoozed'` without touching `bot-items-api.ts`. */
export type BotHomeItemStatus = BotItemStatus | 'snoozed'

export interface BotHomeItem {
  id: string
  /** Optional sequential display number (e.g. `#70`) synced from backend when present. */
  number?: number | null
  title: string
  detail?: string
  status?: BotHomeItemStatus | (string & {})
  description?: string
  waitingNote?: string | null
  cancelReason?: string | null
  /** Optional epoch ms when a `'snoozed'` item should resurface (K3 contract). */
  snoozedUntil?: number | null
  /** True only when a linked session for this item is actively running right now. */
  isLiveBusy?: boolean
  pendingAsk?: BotItemAsk | null
  doneMeans?: string
  closedAt?: number | null
  createdAt?: number
  updatedAt?: number
  events?: readonly BotHomeEvent[]
  /** Peer mail messages linked to this item. */
  mails?: readonly BotMail[]
  /** Primary linked chat session id when persisted directly on the item. */
  sessionId?: string | null
  /** Primary linked chat session title when persisted directly on the item. */
  sessionTitle?: string | null
  /** Linked task session id (`item:<id>` ref) for direct canvas navigation. */
  taskSessionId?: string | null
  /** Every task session linked to this item (`item:<id>`), best-first. */
  taskSessions?: readonly BotHomeItemTaskSession[]
  /** Explicit attachments; opaque `links` attachment entries are also parsed. */
  attachments?: readonly unknown[]
  /** Owning bot slug when items are aggregated across a group. */
  botSlug?: string
  /** Raw opaque item links (`bot_group`, `bot_mail_thread`, `automation_approval`, ...). */
  links?: readonly unknown[]
  /** Owning group id when this item belongs to a collaboration group. */
  groupId?: string | null
  /** Parent item number when this is a delegated child task. */
  parentItemId?: number | null
  /** Upstream bot slug when a delegated child item was handed back. */
  handoffToBotSlug?: string | null
  /** Managed worktree bound to this item while it is open. */
  worktreePath?: string | null
  worktreeBranch?: string | null
}

export type BotHomeEventKind = 'created' | 'linked' | 'comment' | 'status' | 'ask' | 'answer'

export interface BotHomeEvent {
  id: string
  authorKind: string
  /** Optional human-readable author display name from backend. */
  authorName?: string | null
  /** Optional bot slug when a specific bot authored this event. */
  authorSlug?: string | null
  kind: BotHomeEventKind | (string & {})
  body: string
  createdAt: number
  /** Optional attachments carried on a comment event. */
  attachments?: readonly unknown[]
}

export interface BotHomeAutomation {
  id: string
  name: string
  schedule?: string
  detail?: string
  enabled?: boolean
  approved?: boolean
}

export type BotHomeRunStatus = AutomationRun['status'] | 'needs_you'

export interface BotHomeAutomationRun {
  id: string
  automationName: string
  status: BotHomeRunStatus
  detail?: string | null
  finishedAt?: number | null
}

export type BotHomeReplay =
  | { kind: 'mail'; title: string; mails: readonly BotMail[] }
  | { kind: 'session'; title: string; messages: readonly ChatMessageType[] }

/** What the presentational Home panel renders. */
export interface BotHomePanelData {
  needsYou: readonly BotHomeItem[]
  active: readonly BotHomeItem[]
  /** Planned items; when omitted they are split out of `active` by status. */
  planned?: readonly BotHomeItem[]
  /** Waiting items; when omitted they are split out of `active` by status. */
  waiting?: readonly BotHomeItem[]
  /** Snoozed items; when omitted they are split out of `active`/`waiting` by status. */
  snoozed?: readonly BotHomeItem[]
  closed: readonly BotHomeItem[]
  /** Item-less peer mail grouped one row per thread for the current bot. */
  mailThreads?: readonly BotHomeMailThread[]
  automations: readonly BotHomeAutomation[]
  /** Recent automation runs; failures and needs-you are surfaced, routine successes collapsed. */
  automationRuns?: readonly BotHomeAutomationRun[]
}

export const EMPTY_BOT_HOME_DATA: BotHomePanelData = {
  needsYou: [],
  active: [],
  planned: [],
  waiting: [],
  snoozed: [],
  closed: [],
  mailThreads: [],
  automations: [],
  automationRuns: []
}

export type BotNameLookup = ReadonlyMap<string, string>

/** Map each known bot slug to its display name; unknown slugs fall back below. */
export function buildBotNameLookup(
  bots: readonly { slug?: string | null; name?: string | null }[]
): Map<string, string> {
  const lookup = new Map<string, string>()
  for (const bot of bots) {
    const slug = bot.slug?.trim()
    const name = bot.name?.trim()
    if (slug && name) lookup.set(slug, name)
  }
  return lookup
}

/** Merge several slug -> display-name lookups; later lookups win. */
export function mergeBotNameLookups(
  ...lookups: ReadonlyArray<BotNameLookup | null | undefined>
): BotNameLookup {
  const merged = new Map<string, string>()
  for (const lookup of lookups) {
    if (!lookup) continue
    for (const [slug, name] of lookup) {
      const cleanSlug = slug.trim()
      const cleanName = name.trim()
      if (cleanSlug && cleanName) merged.set(cleanSlug, cleanName)
    }
  }
  return merged
}

/** Human-readable bot name; an unknown (deleted) bot falls back to its slug. */
export function resolveBotName(lookup: BotNameLookup, slug: string | null | undefined): string {
  const key = slug?.trim() ?? ''
  if (!key) return ''
  return lookup.get(key) ?? key
}

/**
 * Replace standalone `@<slug>` mentions of known bots with `@<Display Name>`.
 * Unknown (deleted) bots keep their slug so nothing disappears silently.
 * Emails, inline/fenced code and URLs are left untouched.
 */
export function resolveBotMentions(text: string, lookup: BotNameLookup): string {
  if (!text.includes('@') || lookup.size === 0) return text
  const protectedRanges: Array<{ start: number; end: number }> = []
  const protect = (pattern: RegExp): void => {
    const globalPattern = new RegExp(
      pattern.source,
      pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    )
    for (const match of text.matchAll(globalPattern)) {
      if (match.index === undefined) continue
      protectedRanges.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  // Fenced code blocks, inline code, markdown link destinations, bare URLs and
  // email addresses must never have their `@` treated as a bot mention.
  protect(/```[\s\S]*?```|~~~[\s\S]*?~~~/)
  protect(/`[^`\n]*`/)
  protect(/\]\([^)\n]*\)/)
  protect(/https?:\/\/[^\s<>()]+/)
  protect(/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/)
  const isProtected = (index: number): boolean =>
    protectedRanges.some((range) => index >= range.start && index < range.end)

  return text.replace(
    /(^|[^A-Za-z0-9._%+/@-])@([A-Za-z0-9][A-Za-z0-9_-]*)/g,
    (match, prefix: string, slug: string, offset: number) => {
      const atIndex = offset + prefix.length
      if (isProtected(atIndex)) return match
      const name = lookup.get(slug)
      return name ? `${prefix}@${name}` : match
    }
  )
}

/** Human-readable Chinese label for an item handed back to an upstream bot. */
export function handoffToBotLabel(lookup: BotNameLookup, slug: string | null | undefined): string {
  const key = slug?.trim() ?? ''
  if (!key) return ''
  return `已转交 @${resolveBotName(lookup, key)}`
}

const MAIL_TYPE_LABELS: Record<BotMail['msgType'], string> = {
  handoff: '派发任务',
  question: '询问',
  status: '状态同步',
  reply: '已回复',
  nack: '失败'
}

const MAIL_TYPE_CLASSES: Record<BotMail['msgType'], string> = {
  handoff: 'bg-primary/10 text-primary',
  question: 'bg-warning/10 text-warning',
  status: 'bg-muted text-muted-foreground',
  reply: 'bg-success/10 text-success',
  nack: 'bg-destructive/10 text-destructive'
}

export function mailTypeLabel(type: string): string {
  return MAIL_TYPE_LABELS[type as BotMail['msgType']] ?? type
}

export function mailTypeClass(type: string): string {
  return MAIL_TYPE_CLASSES[type as BotMail['msgType']] ?? 'bg-muted text-secondary-foreground'
}

export type MailThreadStatusKey = 'running' | 'done' | 'failed' | 'queued'

export function mailThreadStatusMeta(thread: BotHomeMailThread): {
  mark: MailThreadStatusKey
  label: string
} {
  const latest = thread.mails[thread.mails.length - 1]
  if (!latest) return { mark: 'queued', label: '排队中' }
  if (latest.msgType === 'nack' || latest.status === 'nacked') {
    return { mark: 'failed', label: '失败' }
  }
  if (latest.msgType === 'reply' || latest.status === 'replied') {
    return { mark: 'done', label: '已回复' }
  }
  if (latest.status === 'queued') return { mark: 'queued', label: '排队中' }
  return { mark: 'running', label: '进行中' }
}

export function singleLinePreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function mailTimestamp(ms: number): { relative: string; iso: string; full: string } {
  const relative = formatRelativeTimeFromMs(ms)
  if (!Number.isFinite(ms)) return { relative, iso: '', full: '' }
  const date = new Date(ms)
  return {
    relative,
    iso: Number.isNaN(date.getTime()) ? '' : date.toISOString(),
    full: date.toLocaleString()
  }
}

/**
 * Compact Orca-style absolute datetime: `12月4日 19:23` (adds year when not
 * the current year). Returns empty string for missing or invalid timestamps.
 */
export function formatItemDateTime(
  ms: number | null | undefined,
  nowMs = Date.now()
): { label: string; iso: string; full: string } {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    return { label: '', iso: '', full: '' }
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return { label: '', iso: '', full: '' }
  const now = new Date(nowMs)
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const sameYear = date.getFullYear() === now.getFullYear()
  const prefix = sameYear ? `${month}月${day}日` : `${date.getFullYear()}年${month}月${day}日`
  return {
    label: `${prefix} ${hours}:${minutes}`,
    iso: date.toISOString(),
    full: date.toLocaleString()
  }
}

export function runStatusLabel(status: BotHomeRunStatus): string {
  switch (status) {
    case 'needs_you':
      return '待审批'
    case 'failed':
      return '执行失败'
    case 'running':
      return '运行中'
    case 'cancelled':
      return '已取消'
    case 'skipped':
      return '已跳过'
    default:
      return '已完成'
  }
}

export function triggerSummary(automation: Pick<Automation, 'trigger'>): string {
  if (automation.trigger.kind === 'manual') return '手动触发'
  const schedule = automation.trigger.schedule
  if (schedule.kind === 'cron') return `${schedule.expr}（${schedule.timezone}）`
  if (schedule.kind === 'every') {
    const minutes = Math.max(1, Math.round(schedule.every_ms / 60_000))
    return minutes >= 60 ? `每 ${Math.round(minutes / 60)} 小时` : `每 ${minutes} 分钟`
  }
  return new Date(schedule.at).toLocaleString()
}

export function parseAskBody(body: string): BotItemAsk | null {
  const trimmed = body.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const question = typeof record.question === 'string' ? record.question.trim() : ''
    if (!question) return null
    const options = Array.isArray(record.options)
      ? record.options.filter((entry): entry is string => typeof entry === 'string')
      : undefined
    return { question, options }
  } catch {
    return null
  }
}

export function eventKindLabel(kind: string): string {
  switch (kind) {
    case 'created':
      return '创建'
    case 'linked':
      return '关联'
    case 'answer':
      return '拍板'
    case 'ask':
      return '询问'
    case 'comment':
      return '评论'
    case 'status':
      return '状态变更'
    default:
      return '记录'
  }
}

export function eventAuthorLabel(authorKind: string): string {
  switch (authorKind) {
    case 'owner':
      return '你'
    case 'bot':
      return 'Bot'
    case 'system':
      return '系统'
    default:
      return authorKind
  }
}

export function resolveEventAuthor(
  event: Pick<BotHomeEvent, 'authorKind' | 'authorName' | 'authorSlug'>,
  botNames: BotNameLookup,
  fallbackBotSlug?: string
): { name: string; botSlug: string | null; isOwner: boolean; isSystem: boolean } {
  const isOwner = event.authorKind === 'owner'
  const isSystem = event.authorKind === 'system'
  const explicitName = event.authorName?.trim()
  const isGenericOwnerName = Boolean(explicitName && /^owner$/i.test(explicitName))
  const slug =
    event.authorSlug?.trim() || (event.authorKind === 'bot' ? fallbackBotSlug?.trim() : '') || null

  if (isOwner && (!explicitName || isGenericOwnerName)) {
    return { name: '你', botSlug: null, isOwner: true, isSystem: false }
  }
  if (isGenericOwnerName) {
    return { name: '你', botSlug: null, isOwner: true, isSystem: false }
  }
  if (explicitName) {
    const mapped =
      botNames.get(explicitName) ??
      (slug && (explicitName === slug || /^bot-\d+$/i.test(explicitName))
        ? botNames.get(slug)
        : undefined)
    return { name: mapped ?? explicitName, botSlug: slug, isOwner, isSystem }
  }
  if (slug) {
    return {
      name: resolveBotName(botNames, slug) || 'Bot',
      botSlug: slug,
      isOwner: false,
      isSystem: false
    }
  }
  return { name: eventAuthorLabel(event.authorKind), botSlug: null, isOwner, isSystem }
}

export function eventBodyText(event: BotHomeEvent): string {
  if (event.kind !== 'ask') return event.body
  const ask = parseAskBody(event.body)
  if (!ask) return event.body
  return ask.options?.length ? `${ask.question}（${ask.options.join(' / ')}）` : ask.question
}

export function itemStatusMeta(status: string | undefined): {
  label: string
  mark: 'queued' | 'running' | 'done' | 'needs_attention' | 'failed'
} {
  switch (status) {
    case 'in_progress':
      return { label: '进行中', mark: 'running' }
    case 'planned':
      return { label: '已计划', mark: 'queued' }
    case 'waiting':
      return { label: '等待中', mark: 'queued' }
    case 'snoozed':
      return { label: '已暂缓', mark: 'queued' }
    case 'done':
      return { label: '已完成', mark: 'done' }
    case 'cancelled':
      return { label: '已取消', mark: 'queued' }
    case 'needs_you':
      return { label: '需你介入', mark: 'needs_attention' }
    default:
      return { label: '已计划', mark: 'queued' }
  }
}

export interface SnoozePreset {
  id: '1h' | '3h' | 'tomorrow-9' | 'next-monday-9'
  label: string
  until: number
  hint: string
}

/** Compact due-time label for snoozed items (e.g. `今天 15:00`, `明天 09:00`, `12月28日 09:00`). */
export function formatSnoozedUntil(ms: number | null | undefined, nowMs = Date.now()): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const target = new Date(ms)
  if (Number.isNaN(target.getTime())) return ''
  const now = new Date(nowMs)
  const hh = String(target.getHours()).padStart(2, '0')
  const mm = String(target.getMinutes()).padStart(2, '0')
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate()
  ).getTime()
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000)
  if (dayDiff === 0) return `今天 ${hh}:${mm}`
  if (dayDiff === 1) return `明天 ${hh}:${mm}`
  const month = target.getMonth() + 1
  const day = target.getDate()
  if (target.getFullYear() === now.getFullYear()) return `${month}月${day}日 ${hh}:${mm}`
  return `${target.getFullYear()}年${month}月${day}日 ${hh}:${mm}`
}

/** Four standard snooze presets for item context menu & detail status dropdown. */
export function getSnoozePresets(nowMs = Date.now()): readonly SnoozePreset[] {
  const now = new Date(nowMs)
  const oneHour = nowMs + 60 * 60 * 1000
  const threeHours = nowMs + 3 * 60 * 60 * 1000

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0)
  const daysUntilMonday = (8 - now.getDay()) % 7 || 7
  const nextMonday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + daysUntilMonday,
    9,
    0,
    0,
    0
  )

  return [
    { id: '1h', label: '1 小时后', until: oneHour, hint: formatSnoozedUntil(oneHour, nowMs) },
    {
      id: '3h',
      label: '3 小时后',
      until: threeHours,
      hint: formatSnoozedUntil(threeHours, nowMs)
    },
    {
      id: 'tomorrow-9',
      label: '明天 09:00',
      until: tomorrow.getTime(),
      hint: `${tomorrow.getMonth() + 1}月${tomorrow.getDate()}日`
    },
    {
      id: 'next-monday-9',
      label: '下周一 09:00',
      until: nextMonday.getTime(),
      hint: `${nextMonday.getMonth() + 1}月${nextMonday.getDate()}日`
    }
  ]
}

type SnoozeBotItemFn = (
  botSlug: string,
  itemId: string,
  snoozedUntil: number
) => Promise<{ ok: boolean; data?: BotItemDetail; message?: string }>

/**
 * Dynamically probes `@/lib/bot-items-api` for K3's `snoozeBotItem(slug, itemId, snoozedUntil)`.
 * Falls back cleanly to `setBotItemStatus` before K3 lands so this branch passes typecheck and
 * works end-to-end with zero merge conflicts.
 */
export async function callSnoozeBotItem(
  botSlug: string,
  itemId: string,
  snoozedUntil: number
): Promise<{ ok: boolean; data?: BotItemDetail; message?: string }> {
  try {
    const mod = (await import('@/lib/bot-items-api')) as Record<string, unknown>
    if (
      Object.prototype.hasOwnProperty.call(mod, 'snoozeBotItem') &&
      typeof mod.snoozeBotItem === 'function'
    ) {
      return await (mod.snoozeBotItem as SnoozeBotItemFn)(botSlug, itemId, snoozedUntil)
    }
    const setStatus = mod.setBotItemStatus as typeof import('@/lib/bot-items-api').setBotItemStatus
    const untilLabel = formatSnoozedUntil(snoozedUntil)
    return await setStatus(botSlug, itemId, {
      status: 'waiting',
      waitingNote: untilLabel ? `暂缓至 ${untilLabel}` : '已暂缓'
    })
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '无法暂缓该事项'
    }
  }
}

export const ITEM_STATUS_CHOICES: readonly { status: BotItemStatus; label: string }[] = [
  { status: 'in_progress', label: '进行中' },
  { status: 'planned', label: '已计划' },
  { status: 'waiting', label: '等待中' },
  { status: 'done', label: '已完成' },
  { status: 'cancelled', label: '已取消' }
]

/** Selectable non-snooze statuses in the Item Detail dropdown (snooze renders as a quick-time submenu). */
export const ITEM_DETAIL_STATUS_CHOICES: readonly { status: BotItemStatus; label: string }[] = [
  { status: 'in_progress', label: '进行中' },
  { status: 'planned', label: '已计划' },
  { status: 'waiting', label: '等待中' },
  { status: 'needs_you', label: '需你介入' },
  { status: 'done', label: '已完成' },
  { status: 'cancelled', label: '已取消' }
]

/** Detect a GitHub/GitLab PR URL or `pr:owner/repo#123` ref and return a short badge label like `PR #35`. */
export function parsePrBadgeLabel(
  urlOrRef: string | null | undefined,
  explicitLabel?: string | null
): string | null {
  const source = urlOrRef?.trim() ?? ''
  const label = explicitLabel?.trim() ?? ''
  const urlMatch = source.match(/\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/i)
  if (urlMatch?.[1]) return `PR #${urlMatch[1]}`
  const refMatch = source.match(/^pr:[^#\s]+#(\d+)$/i)
  if (refMatch?.[1]) return `PR #${refMatch[1]}`
  if (/^pr\s*#\d+$/i.test(label)) return label.replace(/^pr\s*/i, 'PR ')
  return null
}

/** Detect the target status mentioned by a `status` event body (e.g. `planned -> done`). */
export function statusEventTarget(body: string): BotHomeItemStatus | null {
  const lower = body.toLowerCase()
  if (/(?:->|→)\s*done\b|\bcompleted\b|已完成/.test(lower)) return 'done'
  if (/(?:->|→)\s*cancelled\b|\bcancelled\b|已取消/.test(lower)) return 'cancelled'
  if (/(?:->|→)\s*snoozed\b|\bsnoozed\b|已暂缓|暂缓/.test(lower)) return 'snoozed'
  if (/(?:->|→)\s*waiting\b|\bwaiting\b|等待中/.test(lower)) return 'waiting'
  if (/(?:->|→)\s*needs_you\b|\bneeds_you\b|需你介入|需要你/.test(lower)) return 'needs_you'
  if (/(?:->|→)\s*in_progress\b|\bin_progress\b|进行中/.test(lower)) return 'in_progress'
  if (/(?:->|→)\s*planned\b|\bplanned\b|已计划/.test(lower)) return 'planned'
  return null
}

/** Format a lightweight system event sentence matching Orca's calm timeline tone. */
export function formatSystemEventSentence(event: BotHomeEvent): string {
  const body = event.body.trim()
  if (event.kind === 'created') {
    const normalized = body.toLowerCase()
    if (!body || normalized === 'created' || normalized === 'item created') {
      return '添加了此事项'
    }
    return `添加了此事项：${body}`
  }
  if (event.kind === 'linked') {
    return body ? `关联了 ${body}` : '关联了资源'
  }
  if (event.kind === 'status') {
    const target = statusEventTarget(body)
    const reasonMatch = body.match(/(?::|：)\s*(.+)$/)
    const reason = reasonMatch?.[1]?.trim()
    if (target === 'done')
      return reason ? `将此事项标记为已完成：${reason}` : '将此事项标记为已完成'
    if (target === 'cancelled') return reason ? `已取消此事项：${reason}` : '已取消此事项'
    if (target === 'snoozed') return reason ? `已暂缓此事项：${reason}` : '已暂缓此事项'
    if (target === 'waiting') return reason ? `将此事项移至等待中：${reason}` : '将此事项移至等待中'
    if (target === 'needs_you')
      return reason ? `将此事项移至需你介入：${reason}` : '将此事项移至需你介入'
    if (target === 'in_progress')
      return reason ? `将此事项移至进行中：${reason}` : '将此事项移至进行中'
    if (target === 'planned') return reason ? `将此事项移至已计划：${reason}` : '将此事项移至已计划'
    return body ? `更新了状态：${body}` : '更新了状态'
  }
  if (event.kind === 'ask') {
    return `发起询问：${eventBodyText(event)}`
  }
  if (event.kind === 'answer') {
    return body ? `拍板回复：${body}` : '完成了拍板回复'
  }
  return body
}

export function waitingElapsed(item: BotHomeItem): string {
  const timestamp = item.updatedAt ?? item.createdAt
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return ''
  return formatRelativeTimeFromMs(timestamp)
}

export function worktreeStatusLabel(item: BotHomeItem): string | null {
  if (!item.worktreePath) return null
  return item.worktreeBranch ? `${item.worktreeBranch} · ${item.worktreePath}` : item.worktreePath
}
