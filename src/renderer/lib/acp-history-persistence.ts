/** Desktop ACP history persistence boundary. */

import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import type {
  BotSessionKind,
  HistoryMode,
  PersistedSessionSummary
} from '@shared/types/web-protocol.types'
import type {
  AvailableCommand,
  PlanEntry,
  SessionConfigOption,
  SessionModelState,
  SessionModeState,
  StopReason,
  ToolCall
} from '@/lib/acp-api'
import { acpHistoryApi } from '@/lib/acp-history-api'
import { getAcpTransport } from '@/lib/acp-transport'
import { persistenceApi } from '@/lib/api'
import { estimatePayloadBytes, payloadCacheByteBudget } from '@/lib/chat-history-budget'
import { replaceSelectionContextsWithMarkers } from '@/lib/composer/selection-context'
import { replaceToolTokensWithLabels } from '@/lib/composer/tool-tokens'
import { logFrontendError } from '@/lib/log-api'
import { startOfToday, startOfYesterday } from '@/lib/relative-time'
import { sanitizeDisplayText } from '@/lib/skill-tokens'
import type { ChatMessage, SessionStatus } from '@/stores/acp-store'

export const SESSION_INDEX_KEY = 'acp/sessions/index'
export const WIPE_MIGRATION_KEY = 'acp/sessions/migrated-v2'

/**
 * Default tail message count for lazy-load chat history open: only the recent
 * transcript is needed to render the chat immediately; older pages load on
 * scroll-up from the host. This is a fetch-window size, not a retention cap —
 * the full transcript is retained in the byte-budgeted live window.
 */
export const HISTORY_TAIL_MESSAGE_LIMIT = 50

export function sessionPayloadKey(id: string): string {
  return `acp/sessions/${id}`
}

export interface SessionIndexEntry {
  id: string
  agentId: string
  agentConfigId?: string
  title: string
  cwd: string
  projectId: string
  createdAt: number
  lastActivityAt: number
  messageCount: number
  /**
   * Highest persisted message `seq` for this session (R3 / parent-spec R2
   * index-list completeness). Optional: absent on entries loaded from a Rust
   * index that does not yet surface it (degrades to 0, the pre-R3 value).
   * `get_session_cursor` remains the authoritative functional cursor.
   */
  lastSeq?: number
  /**
   * Durable confirmation watermark from the host (`durable_watermark`),
   * decoupled from the dedup/cursor `lastSeq`. Only this proves durability.
   */
  durableSeq?: number
  /**
   * Identity of the session log incarnation `lastSeq` belongs to. Host-minted
   * (absent on entries from older hosts); a cursor is only valid with it.
   */
  logEpoch?: string
  status: SessionStatus
  /** Agent-owned metadata mirror created from ACP `session/list`; no local transcript. */
  discovered?: boolean
  /** The bot this chat runs as, when it was created from one. */
  botSlug?: string
  /** True for that bot's home chat, the row its tree lists first. */
  botHome?: boolean
  /** Home-chat launch transaction id (renderer-only correlation, never persisted). */
  botHomeTxn?: string
  /** Lifecycle category of a bot-bound session; absent means ordinary chat. */
  botSessionKind?: BotSessionKind
  /** Related item/group/run reference, when layered under one. */
  refId?: string
  /** Millisecond timestamp; when set the session is archived. */
  archivedAt?: number
  /**
   * Issue #838: true while a prompt turn is in progress on the host (a
   * `user_prompt` without a matching `prompt_complete`). Additive: absent on
   * older hosts; readers fall back to deriving the open turn from the
   * transcript tail.
   */
  turnActive?: boolean
  /**
   * How the last turn failed, when it ended in an `error`, `timeout` or
   * `crashed` terminator and no prompt followed. Present on session payloads
   * only; absent on older hosts.
   */
  lastTurnError?: PersistedTurnError
  /**
   * Worktree path + branch the agent runs in (CAP-3). Additive: absent on
   * pre-feature sessions. Powers the CAP-6 indicator + the deleted-worktree
   * fallback; state isolation still keys on `cwd`.
   */
  worktreePath?: string
  worktreeBranch?: string
  /**
   * Current model id + display-name snapshot (CAP-3). Additive: absent on old
   * entries and on discovered/imported sessions. The host
   * (`SessionPersistence`) is the durable writer. The renderer projection
   * copies these fields forward and refreshes them from the live session so
   * the sidebar does not keep the creation-time model.
   */
  modelId?: string
  modelName?: string
  /**
   * Ordered agent-config ids this conversation ran with (story 3 /
   * spec-in-chat-agent-switch): first = original, last = current. Additive
   * derived cache — absent on unswitched chats (readers fall back to
   * `agentConfigId`), recompute-derivable from the durable `agent_switch`
   * markers (which stay authoritative), and never a mutation of
   * `agentConfigId`'s historical attribution. Written through
   * `persistSession` at switch time; appended (consecutive-deduped) on
   * multi-switch.
   */
  agents?: string[]
  /**
   * Switch-chain edge (spec-in-chat-agent-switch): the previous session id
   * this session continues from — the `agent_switch` marker's
   * `newSessionId` target, stamped by the host at `record_agent_switch`.
   * Additive: absent on pre-feature sessions and on a chain's first
   * session. The durable markers stay authoritative; this is the O(1)
   * index lookup the history fold uses to collapse a chain into one row.
   * The renderer also stamps it optimistically at switch time and heals it
   * when a source payload's markers are installed, so chains recorded
   * before the host stamped the field still fold.
   */
  continuedFrom?: string
  startedBy?: string
  /**
   * `quick` for a chat with no project. Absent on project chats and on
   * sessions saved before quick chats existed. The unassigned project id is
   * not this flag.
   */
  kind?: 'quick'
}

/** The failure behind a failed turn's terminator, as the host recorded it. */
export interface PersistedTurnError {
  stopReason: StopReason
  /** Absent when the host recorded no detail (a `crashed` terminator). */
  message?: string
  code?: number
  providerCode?: string
}

export interface SessionPayload {
  metadata: SessionIndexEntry
  /** Top-level durable confirmation watermark reported with host payload reads. */
  durableSeq?: number
  messages: ChatMessage[]
  /**
   * Durable tool-call summaries projected by the host `SessionPersistence`
   * (the sole durable writer) so history reopens and post-reload resumes
   * restore the tool cards in the timeline. Absent on payloads persisted
   * before this field existed.
   */
  toolCalls?: ToolCall[]
  /**
   * CAP-2 (spec-in-chat-agent-switch): durable agent-switch markers, in seq
   * order. Host-authored (`acp:agent_switch` / `record_agent_switch`); the
   * renderer NEVER writes them. Absent on payloads persisted before this
   * field existed (pre-feature chats → no separators, rendering unchanged).
   */
  switches?: AgentSwitchRecord[]
  /**
   * Latest execution plan folded by the host from durable `plan_update`
   * records and plan/todo tool calls. Absent when the session never had a
   * plan; an empty array means the plan was explicitly cleared.
   */
  plan?: PlanEntry[]
  /**
   * The session's last known slash-command list. Absent when the host knows
   * of none, and on older hosts.
   */
  commands?: AvailableCommand[]
  /** Seq of the `commands_update` record that set `commands`. */
  commandsSeq?: number
  /**
   * The session's latest controls, folded from its newest
   * `config_options_update` / `mode_update` / `models_update` records over
   * `session_created`.
   * Each is absent when the fold has none, and all are absent on older hosts.
   */
  configOptions?: SessionConfigOption[]
  modes?: SessionModeState
  models?: SessionModelState
  /** Seq of the newest record that contributed to the controls above. */
  controlsSeq?: number
}

/**
 * CAP-2: one durable agent-switch marker as materialized by the host fold.
 * camelCase; `id` is the stable `switch:seq-<seq>` key (virtualizer key +
 * remount-sensitive collapse state — the ThoughtGroup stable-key lesson).
 * `newSessionId` degrades to `''` on a corrupt record.
 */
export interface AgentSwitchRecord {
  id: string
  fromConfigId: string
  toConfigId: string
  newSessionId: string
  summaryText: string
  timestamp: number
  seq: number
}

/** True for a restorable tool-call record: a non-null object with a string id. */
function isRestorableToolCall(value: unknown): value is ToolCall {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as ToolCall
  return typeof candidate.toolCallId === 'string' && candidate.toolCallId.length > 0
}

/** Filter a raw payload array down to restorable tool-call records. */
function normalizedToolCalls(toolCalls: unknown): ToolCall[] {
  if (!Array.isArray(toolCalls)) return []
  return toolCalls.filter(isRestorableToolCall)
}

/**
 * Highest `seq` across a payload's messages, tool calls, and switch markers
 * (they share one timeline counter). Corrupt/partial payloads degrade to the
 * fields present — a non-array `toolCalls`/`switches`, or one containing
 * non-record entries (`null`, scalar, missing id), never throws on the
 * reopen hot path.
 */
export function maxPayloadSeq(
  payload: Pick<SessionPayload, 'messages' | 'toolCalls' | 'switches'>
): number {
  let maxSeq = 0
  for (const message of payload.messages) {
    if (typeof message.seq === 'number' && Number.isFinite(message.seq) && message.seq > maxSeq) {
      maxSeq = message.seq
    }
  }
  for (const toolCall of normalizedToolCalls(payload.toolCalls)) {
    if (
      typeof toolCall.seq === 'number' &&
      Number.isFinite(toolCall.seq) &&
      toolCall.seq > maxSeq
    ) {
      maxSeq = toolCall.seq
    }
  }
  for (const switchRecord of normalizedSwitches(payload.switches)) {
    if (switchRecord.seq > maxSeq) {
      maxSeq = switchRecord.seq
    }
  }
  return maxSeq
}

/**
 * Lowest the local seq counter may sit after installing `payload`: above
 * every timeline seq and every subagent message seq. A subagent message can
 * open after the last timeline item, and a later child tool call must still
 * sort after it.
 */
export function payloadSeqFloor(
  payload: Pick<SessionPayload, 'messages' | 'toolCalls' | 'switches'>
): number {
  let floor = maxPayloadSeq(payload)
  for (const toolCall of normalizedToolCalls(payload.toolCalls)) {
    const messages: unknown = toolCall.subagentMessages
    if (!Array.isArray(messages)) continue
    for (const message of messages) {
      const seq = (message as { seq?: unknown } | null)?.seq
      if (typeof seq === 'number' && Number.isFinite(seq) && seq > floor) floor = seq
    }
  }
  return floor
}

/** True for a restorable switch record: object + finite numeric seq + non-empty id. */
function isRestorableSwitch(value: unknown): value is AgentSwitchRecord {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<AgentSwitchRecord>
  return (
    typeof candidate.seq === 'number' &&
    Number.isFinite(candidate.seq) &&
    typeof candidate.id === 'string' &&
    candidate.id.length > 0
  )
}

/** Filter a raw payload array down to restorable switch records. */
function normalizedSwitches(switches: unknown): AgentSwitchRecord[] {
  if (!Array.isArray(switches)) return []
  return switches.filter(isRestorableSwitch)
}

/** Restored switch markers for a payload, tolerant of legacy/corrupt shapes. */
export function restoredSwitches(payload: Pick<SessionPayload, 'switches'>): AgentSwitchRecord[] {
  return normalizedSwitches(payload.switches)
}

/** Restored tool calls for a payload, tolerant of legacy/corrupt shapes. */
export function restoredToolCalls(payload: Pick<SessionPayload, 'toolCalls'>): ToolCall[] {
  return normalizedToolCalls(payload.toolCalls)
}

function stablePayload(payload: SessionPayload): string {
  return JSON.stringify(payload)
}

export function toPersistedSessionSummaries(
  entries: SessionIndexEntry[]
): PersistedSessionSummary[] {
  return entries.map((entry) => ({
    storageKey: entry.id,
    sessionId: entry.id,
    stableAgentNamespace: entry.agentConfigId ? `config:${entry.agentConfigId}` : null,
    runtimeAgentId: entry.agentId || undefined,
    projectId: entry.projectId || undefined,
    cwd: entry.cwd,
    title: entry.title,
    createdAt: entry.createdAt,
    lastActivityAt: entry.lastActivityAt,
    status: entry.status === 'initializing' ? 'active' : entry.status,
    messageCount: entry.messageCount,
    discovered: entry.discovered,
    toolCount: 0,
    lastSeq: entry.lastSeq ?? 0,
    resumeEligible: Boolean(entry.agentConfigId || entry.agentId),
    worktreePath: entry.worktreePath,
    worktreeBranch: entry.worktreeBranch,
    modelId: entry.modelId,
    modelName: entry.modelName,
    continuedFrom: entry.continuedFrom,
    startedBy: entry.startedBy,
    botSlug: entry.botSlug,
    botHome: entry.botHome,
    botSessionKind: entry.botSessionKind,
    refId: entry.refId,
    archivedAt: entry.archivedAt
  }))
}

export function deriveTitle(messages: ChatMessage[], fallbackTitle: string): string {
  const firstUser = messages.find((message) => message.role === 'user' && !message.subagentUpdate)
  if (firstUser) {
    // Stored display text may carry private-use pill sentinels (command/skill/
    // file tokens) — sanitize to readable text so a command-first message
    // yields a readable `/compact …` title instead of a blank-looking one.
    // A tool pill titles as its label, not the instruction the agent reads.
    const text = sanitizeDisplayText(
      replaceToolTokensWithLabels(
        replaceSelectionContextsWithMarkers(
          firstUser.blocks
            .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
            .join(' ')
        )
      )
    ).trim()
    const firstLine = text.split(/\r?\n/, 1)[0].trim()
    if (firstLine.length > 0) {
      const characters = Array.from(firstLine)
      return characters.length > 48 ? `${characters.slice(0, 48).join('')}…` : firstLine
    }
  }
  return fallbackTitle
}

export type RecencyGroup = 'Today' | 'Yesterday' | 'Earlier'

/**
 * Mobile Recents bucket for quick chats (`kind: 'quick'`). Legacy sessions
 * stamped only with the unassigned project id stay out of this group.
 */
export const QUICK_CHATS_GROUP = 'Quick chats'
/** Legacy chats with no project. They are not quick chats. */
export const OLDER_CHATS_GROUP = 'Older chats'
/** @deprecated Use {@link QUICK_CHATS_GROUP}. Kept so older imports still compile. */
export const UNASSIGNED_GROUP = QUICK_CHATS_GROUP
/** The mobile Recents bucket for chats open in the active project's tree, listed first. */
export const ACTIVE_GROUP = 'Active'
export type HistoryGroup =
  | typeof ACTIVE_GROUP
  | RecencyGroup
  | typeof QUICK_CHATS_GROUP
  | typeof OLDER_CHATS_GROUP

/**
 * The timestamp that buckets and orders history: last activity (the desktop
 * History) or creation (the mobile Recents, so reopening a chat never moves it).
 */
export type RecencyKey = 'lastActivityAt' | 'createdAt'

/** Index entries stamped with the host's unassigned-project sentinel. */
export function unassignedSessions(entries: SessionIndexEntry[]): SessionIndexEntry[] {
  return entries.filter((entry) => entry.projectId === UNASSIGNED_PROJECT_ID)
}

/** Quick chats only. A legacy unassigned session (no `kind`) is not included. */
export function quickSessions(entries: SessionIndexEntry[]): SessionIndexEntry[] {
  return entries.filter((entry) => entry.kind === 'quick' && isChatLayer(entry))
}

/** Legacy chats with no project. Quick chats are not included. */
export function olderChats(entries: SessionIndexEntry[]): SessionIndexEntry[] {
  return entries.filter(
    (entry) =>
      entry.projectId === UNASSIGNED_PROJECT_ID &&
      entry.kind !== 'quick' &&
      !entry.botSlug &&
      isChatLayer(entry)
  )
}

/** A layered bot session (`automation`, `task`, `group`) never lists as a chat. */
export function isChatLayer(entry: Pick<SessionIndexEntry, 'botSessionKind'>): boolean {
  return entry.botSessionKind === undefined || entry.botSessionKind === 'chat'
}

/** An entry's `key` timestamp; a missing `createdAt` reads as 0 (oldest). */
export function recencyTime(
  entry: { lastActivityAt: number; createdAt?: number },
  key: RecencyKey
): number {
  return entry[key] ?? 0
}

/** Bucket entries into Today / Yesterday / Earlier by `key`, newest first in each. */
export function groupSessionsByRecency<T extends { lastActivityAt: number; createdAt?: number }>(
  entries: T[],
  now: number,
  key: RecencyKey = 'lastActivityAt'
): { group: RecencyGroup; entries: T[] }[] {
  const todayMs = startOfToday(now)
  const yesterdayMs = startOfYesterday(now)
  const buckets: Record<RecencyGroup, T[]> = { Today: [], Yesterday: [], Earlier: [] }
  for (const entry of entries) {
    const at = recencyTime(entry, key)
    if (at >= todayMs) buckets.Today.push(entry)
    else if (at >= yesterdayMs) buckets.Yesterday.push(entry)
    else buckets.Earlier.push(entry)
  }
  return (['Today', 'Yesterday', 'Earlier'] as const)
    .map((group) => ({
      group,
      entries: buckets[group].slice().sort((a, b) => recencyTime(b, key) - recencyTime(a, key))
    }))
    .filter(({ entries: grouped }) => grouped.length > 0)
}

export function scopeSessionIndex(
  entries: SessionIndexEntry[],
  projectId: string,
  cwd: string,
  worktreePaths: string[] = []
): SessionIndexEntry[] {
  if (!projectId || !cwd) return []
  // ADR 0002 scoping with worktree-inclusive reachability: in addition to an
  // exact-cwd match, a session whose cwd is one of the active project's
  // registered worktree paths stays listed. This keeps a worktree chat
  // reachable from the project root view and across restarts where
  // no worktree is picked (the sidebar would otherwise hide it because
  // its cwd differs from the root). Falls back to projectId-only matching when
  // the scoped set is empty, preserving the prior drift-tolerant behavior.
  //
  // `normalizeCwdForScope` is required: the host persists session cwds via Rust
  // `Path::canonicalize`, which on Windows yields the verbatim `\\?\` prefix
  // with backslash separators (`\\?\E:\…\wt`), while the project store's
  // worktree paths come from `worktreeApi.list` in forward-slash form
  // (`E:/…/wt`). A raw `===`/`Set.has` never equates the two and would
  // silently hide worktree chats from the root view.
  const normalizedCwd = normalizeCwdForScope(cwd)
  const worktreePathSet =
    worktreePaths.length > 0 ? new Set(worktreePaths.map(normalizeCwdForScope)) : null
  const scoped = entries.filter((entry) => {
    if (entry.projectId !== projectId || !isChatLayer(entry)) return false
    const entryCwd = normalizeCwdForScope(entry.cwd)
    if (entryCwd === normalizedCwd) return true
    return worktreePathSet?.has(entryCwd) ?? false
  })
  return scoped.length > 0
    ? scoped
    : entries.filter((entry) => entry.projectId === projectId && isChatLayer(entry))
}

// Canonicalize a cwd/path for comparison: strip the Windows verbatim `\\?\`
// prefix, collapse the extended UNC verbatim prefix `\\?\UNC\` to `//` so it
// matches standard UNC `\\server\share`, unify separators to `/`, and trim
// trailing slashes. Shared between `scopeSessionIndex` (session cwd vs project
// worktree paths) and the launcher's worktree-registration dedup (new worktree
// path vs already-stored paths), so a trailing-slash or verbatim-prefix form
// mismatch can't defeat either check. No lowercasing — preserves case-sensitive
// matching on POSIX where the prefix and backslashes never occur (the transform
// is a no-op there).
export function normalizeCwdForScope(p: string): string {
  if (!p) return p
  return (
    p
      // Extended UNC verbatim prefix `\\?\UNC\server\share` → `//server/share`:
      // collapse to `//` BEFORE the generic verbatim-prefix strip so extended and
      // standard UNC (`\\server\share`) normalize identically.
      .replace(/^\\\\\?\\UNC\\/i, '//')
      .replace(/^\\\\\?\\/, '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
  )
}

function historyMode(): 'server' | 'live_only' | 'tauri_store' | undefined {
  return getAcpTransport().historyMode?.()
}

/**
 * The host persistence mode negotiated over the `/ws` auth handshake (see
 * `src-tauri/src/web/mod.rs`: `server` when the relay attached durable
 * `SessionPersistence`, else `live_only`). Desktop's `historyMode()` reports
 * `tauri_store` for its Tauri history API surface, so this method reads the
 * handshake mode instead; test doubles without `hostHistoryMode` fall back to
 * `historyMode()`.
 */
export function hostHistoryPersistenceMode(): HistoryMode | 'tauri_store' | undefined {
  const transport = getAcpTransport()
  return transport.hostHistoryMode?.() ?? transport.historyMode?.()
}

/** True only when the host has durable history that can be reloaded. */
export function isHostPersistenceAvailable(): boolean {
  return hostHistoryPersistenceMode() !== 'live_only'
}

/**
 * What the host has confirmed is durable, per session: the host log watermark
 * and the ids host-authored payload reads or live durable events proved. A
 * renderer-local `sessionIndex` row or cached copy alone is never proof.
 */
export interface HostConfirmedCoverage {
  /** Highest durable seq confirmed by a host-authored read-back (durable_watermark). */
  lastSeq: number
  /** Durable confirmation watermark (same value as `lastSeq`, explicit name). */
  durableSeq: number
  logEpoch?: string
  messageIds: ReadonlySet<string>
  toolCallIds: ReadonlySet<string>
}

interface MutableHostCoverage {
  lastSeq: number
  durableSeq: number
  logEpoch?: string
  messageIds: Set<string>
  toolCallIds: Set<string>
}

const hostConfirmedCoverage = new Map<string, MutableHostCoverage>()

function coverageFor(id: string, epoch?: string): MutableHostCoverage {
  const existing = hostConfirmedCoverage.get(id)
  if (existing && existing.logEpoch !== epoch) {
    const reset = {
      lastSeq: 0,
      durableSeq: 0,
      logEpoch: epoch,
      messageIds: new Set<string>(),
      toolCallIds: new Set<string>()
    }
    hostConfirmedCoverage.set(id, reset)
    return reset
  }
  if (existing) return existing
  const created = {
    lastSeq: 0,
    durableSeq: 0,
    logEpoch: epoch,
    messageIds: new Set<string>(),
    toolCallIds: new Set<string>()
  }
  hostConfirmedCoverage.set(id, created)
  return created
}

/**
 * Record what a host-authored read-back proved durable. Durability comes ONLY
 * from the host's explicit `metadata.durableSeq` (aligned with the host's
 * `durable_watermark`), never from `lastSeq` or the payload's own records: a
 * payload advertising `lastSeq: 999` without a durable confirmation cannot
 * prove anything, and an in-memory record never confirms itself.
 */
export function noteHostConfirmedPayload(id: string, payload: SessionPayload): void {
  const metadata = payload.metadata ?? {}
  const durableValue =
    typeof metadata.durableSeq === 'number' && Number.isFinite(metadata.durableSeq)
      ? metadata.durableSeq
      : payload.durableSeq
  const durable =
    typeof durableValue === 'number' && Number.isFinite(durableValue)
      ? Math.max(0, durableValue)
      : null
  if (durable === null) return
  const epoch = typeof metadata.logEpoch === 'string' ? metadata.logEpoch : undefined
  const coverage = coverageFor(id, epoch)
  coverage.lastSeq = Math.max(coverage.lastSeq, durable)
  coverage.durableSeq = coverage.lastSeq
  for (const message of payload.messages ?? []) {
    if (typeof message?.id !== 'string' || message.id.length === 0) continue
    const seq =
      typeof message.hostSeq === 'number' && Number.isFinite(message.hostSeq)
        ? message.hostSeq
        : message.seq
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > durable) continue
    coverage.messageIds.add(message.id)
  }
  for (const call of normalizedToolCalls(payload.toolCalls)) {
    if (typeof call.seq === 'number' && Number.isFinite(call.seq) && call.seq > durable) continue
    coverage.toolCallIds.add(call.toolCallId)
  }
}

/**
 * Record durable coverage from a recovery snapshot (`recover_session_snapshot`):
 * its `durableSeq` is the host's durable watermark while `watermark` stays the
 * separate event-dedupe boundary. Only ids whose event seq is within
 * `durableSeq` are confirmed.
 */
export function noteHostConfirmedSnapshot(
  id: string,
  snapshot: {
    durableSeq?: number
    logEpoch?: string | null
    messages?: readonly { id?: string; seq?: number }[]
    toolCalls?: readonly { toolCallId?: string; seq?: number }[]
  }
): void {
  if (typeof snapshot.durableSeq !== 'number' || !Number.isFinite(snapshot.durableSeq)) return
  const durable = Math.max(0, snapshot.durableSeq)
  const epoch = typeof snapshot.logEpoch === 'string' ? snapshot.logEpoch : undefined
  const coverage = coverageFor(id, epoch)
  coverage.lastSeq = Math.max(coverage.lastSeq, durable)
  coverage.durableSeq = coverage.lastSeq
  for (const message of snapshot.messages ?? []) {
    if (
      typeof message?.id === 'string' &&
      message.id.length > 0 &&
      typeof message.seq === 'number' &&
      Number.isFinite(message.seq) &&
      message.seq > 0 &&
      message.seq <= durable
    ) {
      coverage.messageIds.add(message.id)
    }
  }
  for (const call of snapshot.toolCalls ?? []) {
    if (
      typeof call?.toolCallId === 'string' &&
      call.toolCallId.length > 0 &&
      typeof call.seq === 'number' &&
      Number.isFinite(call.seq) &&
      call.seq > 0 &&
      call.seq <= durable
    ) {
      coverage.toolCallIds.add(call.toolCallId)
    }
  }
}

export function getHostConfirmedCoverage(id: string): HostConfirmedCoverage | undefined {
  return hostConfirmedCoverage.get(id)
}

export function forgetHostConfirmedCoverage(id: string): void {
  hostConfirmedCoverage.delete(id)
}

/**
 * The title both host readers (desktop `acp_history` list, web summary
 * conversion) give a session the host has not titled yet.
 */
export const UNTITLED_HOST_TITLE = 'Untitled Chat'

/** Matches an `Untitled Chat N` placeholder and captures its numeric suffix. */
export const UNTITLED_CHAT_RE = /^Untitled Chat (\d+)$/

/**
 * True when `title` is a placeholder shown before a real title is derived from
 * the first message: the bare host placeholder `Untitled Chat` or the
 * renderer's numbered `Untitled Chat N` (see `nextUntitledTitle`). A
 * placeholder must never overwrite a real derived/host title on the shared
 * session index (issue #1798) — a watching device captures the placeholder in
 * its live session before the host derives the title, and re-stamping it at
 * turn end would clobber the derived title the chat list already shows.
 */
export function isUntitledTitle(title: string | null | undefined): boolean {
  return title === UNTITLED_HOST_TITLE || UNTITLED_CHAT_RE.test(title ?? '')
}

export function fromPersistedSessionSummary(entry: PersistedSessionSummary): SessionIndexEntry {
  return {
    id: entry.sessionId,
    agentId: entry.runtimeAgentId ?? '',
    agentConfigId: entry.stableAgentNamespace?.startsWith('config:')
      ? entry.stableAgentNamespace.slice('config:'.length)
      : undefined,
    title: entry.title ?? UNTITLED_HOST_TITLE,
    cwd: entry.cwd,
    projectId: entry.projectId ?? '',
    createdAt: entry.createdAt,
    lastActivityAt: entry.lastActivityAt,
    messageCount: entry.messageCount,
    lastSeq: entry.lastSeq,
    status: entry.status,
    turnActive: entry.turnActive === true ? true : undefined,
    discovered:
      entry.discovered ??
      (entry.messageCount === 0 && entry.toolCount === 0 && entry.lastSeq === 0),
    worktreePath: entry.worktreePath,
    worktreeBranch: entry.worktreeBranch,
    modelId: entry.modelId,
    modelName: entry.modelName,
    continuedFrom: entry.continuedFrom,
    startedBy: entry.startedBy,
    // A bot chat's bot is how the tree lists it and why it is never an
    // "older" chat: keep both across a host index read.
    ...(entry.botSlug ? { botSlug: entry.botSlug } : {}),
    ...(entry.botHome ? { botHome: true } : {}),
    ...(entry.botSessionKind ? { botSessionKind: entry.botSessionKind } : {}),
    ...(entry.refId ? { refId: entry.refId } : {}),
    ...(entry.archivedAt !== undefined ? { archivedAt: entry.archivedAt } : {}),
    kind: entry.kind === 'quick' ? 'quick' : undefined
  }
}

export async function loadSessionIndex(): Promise<SessionIndexEntry[]> {
  const transport = getAcpTransport()
  let mode = transport.historyMode?.()
  if (mode === 'live_only' && transport.listPersistedSessions) {
    // Boot race (F13): the WS transport reports the pre-handshake default
    // 'live_only' until connect()'s authenticate handshake negotiates the real
    // mode ('server' on termul-server). Await the handshake and re-read the
    // mode before concluding there is no server-side history. connect() is
    // idempotent (fast-returns on an OPEN+authed socket); the Tauri transport
    // has no historyMode, so this branch never triggers on desktop. connect()
    // can reject when the server is unreachable (closed/timeout) — the
    // rejection propagates to callers, which log a warning and preserve the
    // current index; the existing reconnect refetch recovers.
    try {
      await transport.connect()
    } catch (error) {
      // Boundary log (CodeRabbit PR #699): surface handshake failures with
      // safe context only — the negotiated history mode (never credentials or
      // tokens; connect() rejections carry static AcpTransportError messages).
      // The rejection still propagates so callers keep their existing
      // preserve-and-recover behavior.
      const description = error instanceof Error ? error.message : String(error)
      void logFrontendError({
        level: 'warn',
        source: 'acp.historyPersistence',
        message: `History-mode handshake failed in loadSessionIndex (negotiated mode: ${historyMode() ?? 'unknown'}): ${description}`
      })
      throw error
    }
    mode = historyMode()
  }
  if (mode === 'server' && transport.listPersistedSessions) {
    return (await transport.listPersistedSessions()).map(fromPersistedSessionSummary)
  }
  if (mode === 'live_only') return []
  return (await acpHistoryApi.list()).sessions
}

type PendingHistoryWaiter = {
  resolve: () => void
  reject: (error: unknown) => void
}

type PendingHistoryOperation =
  | { kind: 'save'; payload: SessionPayload; waiters: PendingHistoryWaiter[] }
  | { kind: 'delete'; waiters: PendingHistoryWaiter[] }

const pendingHistoryOperations = new Map<string, PendingHistoryOperation>()
const deletedSessionIds = new Set<string>()
let historyDrain: Promise<void> | null = null
let pendingGenericWrite: Promise<void> = Promise.resolve()
let pendingGenericWriteCount = 0
/**
 * Memoized in-flight backend `acp_history_flush` promise. `beforeunload` +
 * `pagehide` + `closeAppWithPersistenceFlush` can all fire on close,
 * previously triggering 3× concurrent backend flush calls (race + the
 * Windows `Access is denied` os-error-5 failure). Concurrent callers await
 * the SAME promise so exactly one `acpHistoryApi.flush()` reaches the
 * backend. Mirrors the `waitForPendingSessionIndexWrite` in-flight-promise
 * pattern already in this file.
 */
let pendingHistoryFlush: Promise<void> | null = null

async function drainHistoryOperations(): Promise<void> {
  while (pendingHistoryOperations.size > 0) {
    const next = pendingHistoryOperations.entries().next().value as
      | [string, PendingHistoryOperation]
      | undefined
    if (!next) break
    const [sessionId, operation] = next
    pendingHistoryOperations.delete(sessionId)
    try {
      if (operation.kind === 'save') {
        await saveSessionPayload(sessionId, operation.payload)
      } else {
        await deleteSessionPayload(sessionId)
        deletedSessionIds.delete(sessionId)
      }
      for (const waiter of operation.waiters) waiter.resolve()
    } catch (error) {
      if (operation.kind === 'delete') {
        // Boundary log: queued delete failures surface in the renderer log;
        // session id and error internals are excluded (never logged).
        void logFrontendError({
          level: 'error',
          source: 'acp.historyPersistence',
          message: 'Queued session delete failed — host record may persist'
        })
        // CAP-11: the delete failed, so the host record still exists — clear
        // the tombstone so future saves for this session flow again (a stuck
        // tombstone would suppress them forever).
        deletedSessionIds.delete(sessionId)
        for (const waiter of operation.waiters) waiter.reject(error)
      } else {
        console.error('[acp] failed to persist session history', error)
        for (const waiter of operation.waiters) waiter.resolve()
      }
    }
  }
}

function ensureHistoryDrain(): void {
  if (historyDrain) return
  historyDrain = drainHistoryOperations().finally(() => {
    historyDrain = null
    if (pendingHistoryOperations.size > 0) ensureHistoryDrain()
  })
}

/** Coalesce streaming writes so only the latest full payload per session is retained. */
export function queueSessionPayloadSave(id: string, payload: SessionPayload): Promise<void> {
  if (deletedSessionIds.has(id)) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const existing = pendingHistoryOperations.get(id)
    const waiter = { resolve, reject }
    const waiters = existing ? [...existing.waiters, waiter] : [waiter]
    pendingHistoryOperations.set(id, { kind: 'save', payload, waiters })
    ensureHistoryDrain()
  })
}

/** Delete is ordered with writes and supersedes every stale pending save for the session. */
export function queueSessionPayloadDelete(id: string): Promise<void> {
  deletedSessionIds.add(id)
  invalidateSessionPayloadReads(id)
  removeCachedPayload(id)
  forgetHostConfirmedCoverage(id)
  planFences.delete(id)
  return new Promise<void>((resolve, reject) => {
    const existing = pendingHistoryOperations.get(id)
    const waiter = { resolve, reject }
    const waiters = existing ? [...existing.waiters, waiter] : [waiter]
    pendingHistoryOperations.set(id, { kind: 'delete', waiters })
    ensureHistoryDrain()
  })
}

/** Compatibility tracker for non-session test/legacy callers. */
export function trackPendingIndexWrite(write: () => Promise<void>): Promise<void> {
  pendingGenericWriteCount += 1
  const chained = pendingGenericWrite.then(async () => {
    try {
      await write()
    } catch (error) {
      console.error('[acp] failed to persist session history', error)
    } finally {
      pendingGenericWriteCount = Math.max(0, pendingGenericWriteCount - 1)
    }
  })
  pendingGenericWrite = chained
  return chained
}

export async function waitForPendingSessionIndexWrite(): Promise<void> {
  while (historyDrain || pendingHistoryOperations.size > 0 || pendingGenericWriteCount > 0) {
    await Promise.all([historyDrain ?? Promise.resolve(), pendingGenericWrite])
  }
}

export function _resetPendingIndexWriteTrackerForTesting(): void {
  pendingHistoryOperations.clear()
  deletedSessionIds.clear()
  historyDrain = null
  pendingGenericWrite = Promise.resolve()
  pendingGenericWriteCount = 0
  pendingHistoryFlush = null
}

export async function saveSessionIndex(_entries: SessionIndexEntry[]): Promise<void> {
  // Index ownership moved to Rust; every payload save atomically updates it.
}

const payloadCache = new Map<string, SessionPayload>()
const payloadCacheBytes = new Map<string, number>()
const pinnedPayloads = new Set<string>()
let oversizedPayloadBudgetLogged = false

/**
 * Per-session generation for asynchronous host payload reads. Closing/deleting
 * a session bumps its generation immediately; a reply captured under an older
 * generation is discarded BEFORE it may write the full-payload cache or
 * advance host-confirmed coverage. A late read can therefore never resurrect a
 * closed chat's cache or durability proof.
 */
const payloadReadGenerations = new Map<string, number>()

function currentPayloadReadGeneration(id: string): number {
  return payloadReadGenerations.get(id) ?? 0
}

/** Generation token to capture before starting an async host payload read. */
export function sessionPayloadReadGeneration(id: string): number {
  return currentPayloadReadGeneration(id)
}

/** True while no close/delete has invalidated the captured read generation. */
export function isSessionPayloadReadCurrent(id: string, generation: number): boolean {
  return currentPayloadReadGeneration(id) === generation
}

/** Invalidate every in-flight host payload read for a session. */
export function invalidateSessionPayloadReads(id: string): void {
  payloadReadGenerations.set(id, currentPayloadReadGeneration(id) + 1)
}

function removeCachedPayload(id: string): void {
  payloadCache.delete(id)
  payloadCacheBytes.delete(id)
  pinnedPayloads.delete(id)
}

/**
 * Enforce the global payload-cache byte budget: evict least-recently-used
 * unpinned entries first, then least-recently-used pinned entries when the
 * pinned set alone exceeds the budget. The most recently touched entry is
 * retained even if it is alone above budget — it is the active session's
 * scroll-back source and evicting it immediately would only force a host
 * re-read loop. Disk/host history is untouched, so every eviction is lossless.
 */
function evictPayloadCacheToBudget(keepId?: string): void {
  let total = 0
  for (const bytes of payloadCacheBytes.values()) total += bytes
  const budget = payloadCacheByteBudget()
  if (total <= budget) return
  let evictedPinned = false
  for (const pinnedPass of [false, true]) {
    if (total <= budget) break
    for (const id of [...payloadCache.keys()]) {
      if (total <= budget) break
      if (payloadCache.size <= 1) break
      if (id === keepId) continue
      if (pinnedPayloads.has(id) !== pinnedPass) continue
      const bytes = payloadCacheBytes.get(id) ?? 0
      if (pinnedPass) evictedPinned = true
      removeCachedPayload(id)
      total -= bytes
    }
  }
  if (evictedPinned) {
    // Boundary log: session id excluded — no payload content logged.
    void logFrontendError({
      level: 'warn',
      source: 'acp.historyPersistence',
      message: 'Pinned payload cache exceeded the global byte budget — evicted oldest pins'
    })
  }
  if (total > budget && !oversizedPayloadBudgetLogged && payloadCache.size <= 1) {
    oversizedPayloadBudgetLogged = true
    void logFrontendError({
      level: 'warn',
      source: 'acp.historyPersistence',
      message:
        'One cached session payload alone exceeds the payload-cache byte budget; kept as the active scroll-back source'
    })
  }
}

function touchPayload(id: string, payload: SessionPayload): void {
  payloadCache.delete(id)
  payloadCacheBytes.delete(id)
  payloadCache.set(id, payload)
  payloadCacheBytes.set(id, estimatePayloadBytes(payload))
  evictPayloadCacheToBudget(id)
}

/**
 * Pin a session's cached full payload so ordinary inactive-cache pressure
 * evicts it last. Pins no longer have a fixed count cap: the global byte
 * budget bounds the cache, and the oldest pin is released only when the
 * pinned entries themselves exceed that budget (lossless host reload).
 * No-op for an already-pinned id (re-pinning does not refresh its age).
 */
export function markSessionPayloadPinned(id: string): void {
  if (pinnedPayloads.has(id)) return
  pinnedPayloads.add(id)
  evictPayloadCacheToBudget()
}

/** Session ids whose cached payload is pinned right now. */
export function getPinnedSessionPayloadIds(): string[] {
  return [...pinnedPayloads]
}

export function unpinSessionPayload(id: string): void {
  pinnedPayloads.delete(id)
  evictPayloadCacheToBudget()
}

/**
 * Drop every renderer-memory payload cache entry for a session whose
 * transcript was evicted (closed tab, delete, prune). Disk/host history is
 * untouched, so reopening lazily reads it again. Also releases the plan-fence
 * auxiliary map for that session.
 */
export function releaseSessionPayloadCache(id: string): void {
  invalidateSessionPayloadReads(id)
  removeCachedPayload(id)
  planFences.delete(id)
  forgetHostConfirmedCoverage(id)
  evictPayloadCacheToBudget()
}

/** Test-only: measured bytes currently retained by the full-payload cache. */
export function getPayloadCacheBytesForTesting(): number {
  let total = 0
  for (const bytes of payloadCacheBytes.values()) total += bytes
  return total
}

/** Test-only: cached payload ids in least-recently-used order. */
export function getCachedSessionPayloadIdsForTesting(): string[] {
  return [...payloadCache.keys()]
}

export function getCachedSessionPayload(id: string): SessionPayload | undefined {
  const payload = payloadCache.get(id)
  if (payload) touchPayload(id, payload)
  return payload
}

export function setCachedSessionPayload(
  id: string,
  payload: SessionPayload,
  options: { hostConfirmed?: boolean } = {}
): void {
  // No default confirmation fallback: a locally mutated cache or test seed is
  // not host read-back proof unless the caller explicitly marks it so.
  if (options.hostConfirmed === true) noteHostConfirmedPayload(id, payload)
  touchPayload(id, payload)
}

export async function loadSessionPayload(id: string): Promise<SessionPayload | null> {
  const transport = getAcpTransport()
  const mode = transport.historyMode?.()
  const generation = currentPayloadReadGeneration(id)
  if (mode === 'server' && transport.getSessionPayload) {
    const raw = await transport.getSessionPayload(id)
    if (!isSessionPayloadReadCurrent(id, generation)) return null
    const payload = withPlanFences(id, raw)
    if (payload) {
      noteHostConfirmedPayload(id, payload)
      touchPayload(id, payload)
    }
    return payload
  }
  const cached = payloadCache.get(id)
  if (cached) {
    // Serving the renderer-memory cache is not a new host read-back: the cache
    // may carry local-only updates (plan fences), so it must not advance
    // coverage here.
    touchPayload(id, cached)
    return cached
  }
  if (mode === 'live_only') return null
  const raw = await acpHistoryApi.get(id)
  if (!isSessionPayloadReadCurrent(id, generation)) return null
  const payload = withPlanFences(id, raw)
  if (payload) {
    noteHostConfirmedPayload(id, payload)
    touchPayload(id, payload)
  }
  return payload
}

/**
 * Re-read a session's full payload from the host, replacing the cached copy
 * in place (pin and plan fences kept). `null` in server and `live_only` modes.
 */
export async function reloadSessionPayloadFromHost(id: string): Promise<SessionPayload | null> {
  const transport = getAcpTransport()
  const mode = transport.historyMode?.()
  if ((mode === 'server' && transport.getSessionPayload) || mode === 'live_only') return null
  const generation = currentPayloadReadGeneration(id)
  const stale = payloadCache.get(id)
  if (stale) rememberPlanFences(id, stale)
  const raw = await acpHistoryApi.get(id)
  if (!isSessionPayloadReadCurrent(id, generation)) return null
  const payload = withPlanFences(id, raw)
  if (payload) {
    noteHostConfirmedPayload(id, payload)
    touchPayload(id, payload)
  }
  void logFrontendError({
    level: 'info',
    source: 'acp.historyPersistence',
    message: `Re-read session ${id.slice(0, 8)}… from the host: the cached copy ended at seq ${stale?.metadata.lastSeq ?? 'unknown'}, the host is at seq ${payload?.metadata.lastSeq ?? 'unknown'}`
  })
  return payload
}

/** Fetch a tail window through the server transport or the desktop history API. */
async function readSessionTail(
  transport: ReturnType<typeof getAcpTransport>,
  mode: string | undefined,
  id: string,
  limit: number
): Promise<SessionPayload | null> {
  return withPlanFences(
    id,
    mode === 'server' && transport.getSessionPayloadTail
      ? await transport.getSessionPayloadTail(id, limit)
      : await acpHistoryApi.getTail(id, limit)
  )
}

/** Stop a tail that cuts a long final turn before its user prompt at `limit`. */
const MAX_TAIL_PROMPT_LIMIT = 400
const tailContainsUserPrompt = (payload: SessionPayload): boolean =>
  payload.messages.some((message) => message.role === 'user')

/**
 * Tail-first variant of {@link loadSessionPayload}: fetches only the last
 * `limit` messages + matching tool calls so the renderer can install the
 * recent transcript immediately and lazy-load the full payload on scroll-up.
 *
 * Always asks the host: every caller (reopen, crash retry, account-switch
 * restart, web resume, launch recovery) needs the session as the host holds it
 * now. A cached full payload is not that: since host-owned history (CAP-2),
 * live events no longer refresh it, so a copy cached by an earlier scroll-up
 * misses everything streamed after it and would replace the live transcript.
 * The tail itself is never cached; the session's cached full payload is
 * dropped before the read (see {@link takeCachedPayload}). Plan fences that
 * only that copy carried are kept and merged into the host read.
 */
export async function loadSessionPayloadTail(
  id: string,
  limit: number = HISTORY_TAIL_MESSAGE_LIMIT
): Promise<SessionPayload | null> {
  // Transport tail (web/remote) → API tail (desktop) → null.
  const transport = getAcpTransport()
  const mode = transport.historyMode?.()
  // No host history to re-read: the cache stays as it is.
  if (mode === 'live_only') return null
  const generation = currentPayloadReadGeneration(id)
  const cached = takeCachedPayload(id)
  let currentLimit = Math.max(1, limit)
  let tail = await readSessionTail(transport, mode, id, currentLimit)
  if (!isSessionPayloadReadCurrent(id, generation)) return null
  // A full window cut mid-turn can hold only the final assistant/tool
  // messages (its last user_prompt is just before the cut). Deepen the
  // window automatically until that prompt is included.
  while (
    tail &&
    tail.messages.length >= currentLimit &&
    !tailContainsUserPrompt(tail) &&
    currentLimit < MAX_TAIL_PROMPT_LIMIT
  ) {
    const nextLimit = Math.min(MAX_TAIL_PROMPT_LIMIT, currentLimit * 2)
    const deeper = await readSessionTail(transport, mode, id, nextLimit).catch(() => null)
    if (!isSessionPayloadReadCurrent(id, generation)) return null
    if (!deeper) break
    tail = deeper
    currentLimit = nextLimit
  }
  if (!isSessionPayloadReadCurrent(id, generation)) return null
  if (tail) noteHostConfirmedPayload(id, tail)
  const cachedMeta = cached?.metadata
  if (
    cachedMeta &&
    tail &&
    (cachedMeta.lastSeq !== tail.metadata.lastSeq || cachedMeta.logEpoch !== tail.metadata.logEpoch)
  ) {
    void logFrontendError({
      level: 'info',
      source: 'acp.historyPersistence',
      message: `Re-read session ${id.slice(0, 8)}… from the host: the dropped cached copy ended at seq ${cachedMeta.lastSeq ?? 'unknown'}, the host is at seq ${tail.metadata.lastSeq ?? 'unknown'}`
    })
  }
  return tail
}

/**
 * Remove (and unpin) a session's cached full payload before a host re-read,
 * returning it. Whether it is stale is not knowable from the cache: a reply
 * still streaming when it was cached keeps its first chunk's seq. Without it,
 * the fallback full read after a failed tail read and the next desktop
 * scroll-up both refetch from the host instead of the old snapshot.
 */
function takeCachedPayload(id: string): SessionPayload | undefined {
  const cached = payloadCache.get(id)
  removeCachedPayload(id)
  if (cached) rememberPlanFences(id, cached)
  return cached
}

type ContentBlock = ChatMessage['blocks'][number]

/** A text block that IS a `termul-plan` fence (mirrors `isTermulPlanFenceBlock`). */
const PLAN_FENCE_BLOCK = /^```termul-plan\r?\n[\s\S]*?\r?\n```$/

const isPlanFenceBlock = (block: ContentBlock): boolean =>
  block.type === 'text' && typeof block.text === 'string' && PLAN_FENCE_BLOCK.test(block.text)

/**
 * Plan-snapshot fences by session, then message id. `_onPromptComplete` stamps
 * the fence on the cached payload only (the host never stores it), so when a
 * host re-read drops that copy the fences are kept here and merged back.
 */
const planFences = new Map<string, Map<string, ContentBlock>>()

function rememberPlanFences(id: string, payload: SessionPayload): void {
  for (const message of payload.messages) {
    if (message.role !== 'agent') continue
    const fence = message.blocks.find(isPlanFenceBlock)
    if (!fence) continue
    let byMessage = planFences.get(id)
    if (!byMessage) {
      byMessage = new Map()
      planFences.set(id, byMessage)
    }
    byMessage.set(message.id, fence)
  }
}

/** Add remembered fences to host messages (by id) that do not carry one. */
function withPlanFences(id: string, payload: SessionPayload | null): SessionPayload | null {
  const byMessage = planFences.get(id)
  if (!payload || !byMessage || byMessage.size === 0) return payload
  let changed = false
  const messages = payload.messages.map((message) => {
    const fence = byMessage.get(message.id)
    if (!fence || message.blocks.some(isPlanFenceBlock)) return message
    changed = true
    const lastText = [...message.blocks]
      .reverse()
      .find((block) => block.type === 'text' && (block.text ?? '').length > 0)
    // The fence opener must start a line once text blocks are joined.
    const separator: ContentBlock[] =
      lastText && !(lastText.text ?? '').endsWith('\n') ? [{ type: 'text', text: '\n' }] : []
    return { ...message, blocks: [...message.blocks, ...separator, fence] }
  })
  return changed ? { ...payload, messages } : payload
}

export async function saveSessionPayload(id: string, payload: SessionPayload): Promise<void> {
  // CAP-2: the host event/session layer is now the sole author of durable
  // history in every mode (desktop shared-live included). Renderer payload
  // writes are retired; this stays a no-op so any residual queued save never
  // reaches a store. The payload cache still records the projection locally.
  if (deletedSessionIds.has(id)) return
  touchPayload(id, payload)
}

export async function deleteSessionPayload(id: string): Promise<void> {
  invalidateSessionPayloadReads(id)
  removeCachedPayload(id)
  forgetHostConfirmedCoverage(id)
  planFences.delete(id)
  const mode = historyMode()
  // CAP-11: server mode deletes through the WS transport (`delete_session`) —
  // previously a silent no-op that left the host record on disk.
  if (mode === 'server') {
    const transport = getAcpTransport()
    if (typeof transport.deleteSession !== 'function') {
      // A server-mode transport without deleteSession is a misconfiguration,
      // not a no-op — fail loudly instead of leaving the host record behind.
      throw new Error(
        'server-mode history delete requires a transport with deleteSession (WS delete_session)'
      )
    }
    try {
      // Boolean contract (finding 6): `true` = deleted, `false` = the record
      // was already absent — both are the desired end state, so the result
      // itself needs no branching; genuine failures reject below.
      await transport.deleteSession(id)
    } catch (error) {
      // Rollout twin of the boolean contract: an older server still reports
      // an absent record as a `not_found` error — the desired end state
      // already holds, so treat it as success.
      if ((error as { code?: unknown } | null)?.code === 'not_found') return
      // Boundary log: session id and error internals (server messages, URLs,
      // credentials) are intentionally excluded — never logged.
      void logFrontendError({
        level: 'error',
        source: 'acp.historyPersistence',
        message: 'Server-mode session delete failed — host record may persist'
      })
      throw error
    }
    return
  }
  if (mode === 'live_only') return
  // Boolean contract (finding 6): the host answers `IpcResult<boolean>` —
  // `true` = deleted, `false` = record already absent (idempotent no-op).
  // Both are the desired end state, so resolution is success and only a
  // genuine failure rejects. This replaces the old error-string sniffing
  // (`message.includes('persisted session not found')`), which coupled the
  // renderer to the host's error text.
  await acpHistoryApi.delete(id)
}

export async function flushSessionHistory(): Promise<void> {
  const mode = historyMode()
  if (mode === 'server' || mode === 'live_only') return
  // Memoize the in-flight flush promise so `beforeunload` + `pagehide` +
  // `closeAppWithPersistenceFlush` (which can all fire on close) await the
  // SAME backend `acp_history_flush` call instead of racing 3× concurrent
  // flushes (the race produced the Windows `Access is denied` os-error-5
  // failure). A later caller attaches to the in-flight promise and resolves
  // with it; the promise is cleared on settle so a fresh flush after close
  // is not deduped against a stale one.
  if (pendingHistoryFlush) return pendingHistoryFlush
  const flushPromise = (async () => {
    await waitForPendingSessionIndexWrite()
    await acpHistoryApi.flush()
  })()
  pendingHistoryFlush = flushPromise
  try {
    await flushPromise
  } finally {
    // Clear so a subsequent close-path flush (e.g. a second window close
    // after the first settled) can invoke the backend again.
    if (pendingHistoryFlush === flushPromise) {
      pendingHistoryFlush = null
    }
  }
}

export function _clearPayloadCacheForTesting(): void {
  payloadCache.clear()
  payloadCacheBytes.clear()
  pinnedPayloads.clear()
  planFences.clear()
  hostConfirmedCoverage.clear()
  payloadReadGenerations.clear()
  oversizedPayloadBudgetLogged = false
}

export async function runHistoryWipeMigration(): Promise<void> {
  const mode = historyMode()
  if (mode === 'server' || mode === 'live_only') return

  // Reads/verification target the LEGACY store (read-your-writes). Host
  // convergence happens inside `save` / `markLegacyImportComplete`.
  const rustState = await acpHistoryApi.listLegacy()
  if (rustState.legacyImportComplete) return

  const indexResult = await persistenceApi.read<SessionIndexEntry[]>(SESSION_INDEX_KEY)
  if (!indexResult.success && indexResult.code !== 'KEY_NOT_FOUND') {
    throw new Error(indexResult.error)
  }
  if (indexResult.success && !Array.isArray(indexResult.data)) {
    throw new Error('Legacy session index is not an array')
  }
  const legacyIndex = indexResult.success ? indexResult.data : []
  const payloads: SessionPayload[] = []
  for (const entry of legacyIndex) {
    const payloadResult = await persistenceApi.read<SessionPayload>(sessionPayloadKey(entry.id))
    if (!payloadResult.success || !payloadResult.data) {
      throw new Error(payloadResult.success ? 'Legacy payload is empty' : payloadResult.error)
    }
    if (payloadResult.data.metadata.id !== entry.id) {
      throw new Error(`Legacy payload id mismatch for ${entry.id}`)
    }
    if (payloadResult.data.messages.length !== entry.messageCount) {
      throw new Error(`Legacy payload message count mismatch for ${entry.id}`)
    }
    payloads.push(payloadResult.data)
  }

  const legacyById = new Map(payloads.map((payload) => [payload.metadata.id, payload]))
  for (const entry of rustState.sessions) {
    const legacy = legacyById.get(entry.id)
    if (!legacy) continue
    const existing = await acpHistoryApi.getLegacy(entry.id)
    if (!existing || stablePayload(existing) !== stablePayload(legacy)) {
      throw new Error(`Durable history differs from legacy session ${entry.id}; import left intact`)
    }
  }
  for (const payload of payloads) {
    if (!rustState.sessions.some((entry) => entry.id === payload.metadata.id)) {
      await acpHistoryApi.save(payload.metadata.id, payload)
    }
  }

  const verified = await acpHistoryApi.listLegacy()
  for (const legacy of payloads) {
    const verifiedEntry = verified.sessions.find((entry) => entry.id === legacy.metadata.id)
    if (
      !verifiedEntry ||
      verifiedEntry.messageCount !== legacy.messages.length ||
      verifiedEntry.title !== legacy.metadata.title ||
      verifiedEntry.projectId !== legacy.metadata.projectId ||
      verifiedEntry.cwd !== legacy.metadata.cwd
    ) {
      throw new Error(`Legacy import metadata verification failed for ${legacy.metadata.id}`)
    }
    const durable = await acpHistoryApi.getLegacy(legacy.metadata.id)
    if (!durable || stablePayload(durable) !== stablePayload(legacy)) {
      throw new Error(`Legacy payload verification failed for ${legacy.metadata.id}`)
    }
  }

  try {
    for (const entry of legacyIndex) {
      const result = await persistenceApi.delete(sessionPayloadKey(entry.id))
      if (!result.success) throw new Error(result.error)
    }
    if (indexResult.success) {
      const result = await persistenceApi.delete(SESSION_INDEX_KEY)
      if (!result.success) throw new Error(result.error)
    }
    await acpHistoryApi.markLegacyImportComplete()
  } catch (error) {
    // Fail closed even if cleanup fails part-way: restore the complete legacy
    // source so the next launch can retry instead of inheriting a partial set.
    const rollbackFailures: string[] = []
    for (const payload of payloads) {
      const result = await persistenceApi.write(sessionPayloadKey(payload.metadata.id), payload)
      if (!result.success) rollbackFailures.push(result.error)
    }
    if (indexResult.success) {
      const result = await persistenceApi.write(SESSION_INDEX_KEY, legacyIndex)
      if (!result.success) rollbackFailures.push(result.error)
    }
    if (rollbackFailures.length > 0) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; rollback failed: ${rollbackFailures.join('; ')}`
      )
    }
    throw error
  }
}
