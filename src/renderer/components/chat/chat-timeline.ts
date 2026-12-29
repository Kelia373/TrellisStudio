import type { ToolCall } from '@/lib/acp-api'
import type { AgentSwitchRecord } from '@/lib/acp-history-persistence'
import { isOrcaItemWakeText } from '@/lib/bot-item-wake'
import { type PeerMailInfo, parsePeerMailBlocks } from '@/lib/peer-mail'
import { isPlanToolCall, stripTermulPlanFences } from '@/lib/plan-session'
import type { AgentReloadMark, ChatMessage } from '@/stores/acp-store'
import { isBotActivityToolCall } from './activity-row/adapters/bot-activity-tools'
import {
  extractBotItemInput,
  isBotItemToolCall,
  isPlaceholderBotItemToolCall
} from './activity-row/adapters/bot-item-activity'
import { extractBotSendResult, isBotSendToolCall } from './activity-row/adapters/bot-mail-activity'
import { isSubagentCall, type ParentTurn } from './tool-call-summary'

/** Parsed owner item-action wake prompt (`[Orca:ITEMS]`). */
export interface ItemWakeInfo {
  /** Source user-message id. */
  id: string
  itemId: string
  title: string
  action: string
  detail?: string
  number?: string
}

export type TimelineItem =
  | {
      kind: 'message'
      key: string
      message: ChatMessage
      /** Owner item wake rendered as a compact item capsule, not a user bubble. */
      itemWake?: ItemWakeInfo
      /** Peer mail delivered by another Bot, rendered as an Orca folded bubble. */
      peerMail?: PeerMailInfo
      /** True when this visible reply ends its turn. */
      isTurnTail?: boolean
      /** All agent narration in the turn, used by the turn-level copy action. */
      turnText?: string
    }
  | { kind: 'tool'; key: string; tool: ToolCall }
  | { kind: 'thought-group'; key: string; messages: ChatMessage[] }
  /**
   * Bot collaboration activity rows (`bot_send`, `bot_memory_*`, `bot_item_*`)
   * lifted out of the turn's folded activity block: rendered as a first-class
   * always-visible section below the fold and above the final reply.
   */
  | { kind: 'bot-status'; key: string; tools: ToolCall[] }
  /** CAP-2 (spec-in-chat-agent-switch): durable agent-switch marker. */
  | { kind: 'switch'; key: string; switch: AgentSwitchRecord }
  /**
   * Worktree-creation progress row: a session-lifetime record of the launch
   * `git worktree add` op. `AgentChatPanel` splices it into the render-time
   * timeline right after the first user message (index 0 when none exists).
   * Never persisted, but kept rendering for the session's lifetime.
   */
  | { kind: 'worktree'; key: string; progressId: string }
  /** In-memory divider after Reload this chat. Not persisted. */
  | { kind: 'reload'; key: string }

export interface TurnActivityItem {
  kind: 'activity'
  key: string
  items: TimelineItem[]
  active: boolean
  durationMs: number | null
  /** Wall-clock start (ms) for the live elapsed clock while `active`. */
  startedAt: number | null
  attentionRequired: boolean
  hasFinalResponse: boolean
}

export type TurnTimelineItem = TimelineItem | TurnActivityItem

interface Stamped {
  item: TimelineItem
  /** Monotonic arrival seq, or undefined for history persisted before seq. */
  seq?: number
  ts: number
  /** Source order, stable tiebreaker for equal timestamps. */
  order: number
}

/** Arrival timestamp for a tool call (stamped in the store), with a fallback. */
function toolTs(tool: ToolCall): number {
  return typeof tool.timestamp === 'number' ? tool.timestamp : 0
}

/**
 * Detect the host's `[Orca:ITEMS]` owner-action wake prompt carried by a
 * user-role message. The prompt carries the item id, title, action and
 * optional detail; absent fields degrade safely instead of hiding the event.
 */
export function parseItemWake(message: ChatMessage): ItemWakeInfo | null {
  if (message.role !== 'user') return null
  const text = message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
  const trimmed = text.trimStart()
  if (!isOrcaItemWakeText(trimmed)) return null
  const lines = text.split(/\r?\n/)
  const field = (name: string): string => {
    const pattern = new RegExp(`^\\s*${name}\\s*:\\s*(.*)$`, 'i')
    for (const line of lines) {
      const match = line.match(pattern)
      if (match?.[1]?.trim()) return match[1].trim()
    }
    return ''
  }
  const itemId = field('item').replace(/^#/, '').trim()
  const subject = field('subject')
  let title = field('title')
  if (!title && subject) {
    title = subject.replace(/^Item\s+#[^\s:]+\s*:\s*/i, '').trim()
  }
  title = title.replace(/\s+/g, ' ').trim()
  if (!itemId && !title) return null
  const action = field('action').toLowerCase()
  const detail = field('detail')
  const number = /^\d+$/.test(itemId) ? itemId : undefined
  return {
    id: message.id,
    itemId,
    title,
    action,
    ...(detail ? { detail } : {}),
    ...(number ? { number } : {})
  }
}

function sameItemWake(a: ItemWakeInfo | undefined, b: ItemWakeInfo | undefined): boolean {
  if (!a || !b) return a === b
  return (
    a.id === b.id &&
    a.itemId === b.itemId &&
    a.title === b.title &&
    a.action === b.action &&
    a.detail === b.detail &&
    a.number === b.number
  )
}

/**
 * Merge messages, tool calls, and agent-switch markers (CAP-2) into one
 * timeline in true chronological arrival order, so text, tools, and
 * separators interleave exactly as the host recorded them
 * (`text → tool → switch → text`).
 *
 * Ordering key, in priority: monotonic `seq` (stamped at append time, robust
 * against same-millisecond ties); items lacking a seq (history persisted before
 * seq existed) sort first, by `timestamp`; source order breaks any remaining
 * ties. The `switches` parameter is optional — existing call sites (two-source
 * form) are unchanged.
 */
export function buildTimeline(
  messages: ChatMessage[],
  toolCalls: ToolCall[],
  switches: AgentSwitchRecord[] = []
): TimelineItem[] {
  const stamped: Stamped[] = []

  messages.forEach((message, i) => {
    const itemWake = parseItemWake(message) ?? undefined
    const peerMail =
      message.role === 'user' && !itemWake && !message.subagentUpdate
        ? (parsePeerMailBlocks(message.blocks) ?? undefined)
        : undefined
    stamped.push({
      item: {
        kind: 'message',
        key: message.id,
        message,
        ...(itemWake ? { itemWake } : {}),
        ...(peerMail ? { peerMail } : {})
      },
      seq: message.seq,
      ts: message.timestamp,
      order: i
    })
  })

  const callIds = new Set(toolCalls.map((tool) => tool.toolCallId))
  const seenToolIds = new Set<string>()
  const seenMailIds = new Set<string>()
  toolCalls.forEach((tool, i) => {
    // Restored durable file-change summaries feed the changed-files list
    // only — they never render as timeline cards, so a restored chat looks
    // exactly as it did before summaries were materialized.
    if (tool.restoredSummary === true) return
    // The plan lives in the sticky panel. The tool call must not also be a card.
    if (isPlanToolCall(tool)) return
    // A subagent's own tool calls show inside its dispatch card's details.
    if (tool.parentToolCallId && callIds.has(tool.parentToolCallId)) return
    // Re-emitted or recovered duplicates of one tool call render once.
    if (tool.toolCallId) {
      if (seenToolIds.has(tool.toolCallId)) return
      seenToolIds.add(tool.toolCallId)
    }
    const mailId = isBotSendToolCall(tool) ? extractBotSendResult(tool)?.mailId : undefined
    if (mailId) {
      if (seenMailIds.has(mailId)) return
      seenMailIds.add(mailId)
    }
    stamped.push({
      item: { kind: 'tool', key: tool.toolCallId, tool },
      seq: typeof tool.seq === 'number' ? tool.seq : undefined,
      ts: toolTs(tool),
      order: 1000 + i
    })
  })

  // CAP-2: switch markers join the same seq-ordered merge — the third
  // timeline source. `order` offsets above the tools range so a seqless tie
  // (corrupt record) keeps a stable, distinct position.
  switches.forEach((switchRecord, i) => {
    stamped.push({
      item: { kind: 'switch', key: switchRecord.id, switch: switchRecord },
      seq: switchRecord.seq,
      ts: switchRecord.timestamp,
      order: 2000 + i
    })
  })

  stamped.sort((a, b) => {
    const aHas = a.seq != null
    const bHas = b.seq != null
    // Seqless history sorts before any seq-stamped (live) item.
    if (aHas !== bHas) return aHas ? 1 : -1
    if (aHas && bHas) return a.seq! - b.seq!
    if (a.ts !== b.ts) return a.ts - b.ts
    return a.order - b.order
  })

  return stamped.map((s) => s.item)
}

/**
 * Merge adjacent thought messages into a single display group (one Reasoning
 * block per thinking stretch, per AI SDK Elements pattern).
 */
export function consolidateThoughtGroups(items: TimelineItem[]): TimelineItem[] {
  const out: TimelineItem[] = []
  let batch: ChatMessage[] = []

  const flush = (): void => {
    if (batch.length === 0) return
    out.push({
      kind: 'thought-group',
      // Stable key: the first message id of the run. Using every id in the
      // batch would change the key each time a new thought chunk arrives and
      // remount the ThoughtGroup, dropping its local open/userOverride state.
      key: batch[0]!.id,
      messages: batch
    })
    batch = []
  }

  for (const it of items) {
    if (it.kind === 'message' && it.message.role === 'thought') {
      batch.push(it.message)
    } else {
      flush()
      out.push(it)
    }
  }
  flush()

  return out
}

/** Per-turn metadata for agent replies in a timeline. */
export interface AgentTurnMeta {
  /** Message ids that end an agent turn (the last agent reply before the next user turn). */
  tail: Set<string>
  /** Full turn text per tail id — every agent reply in that turn joined together. */
  text: Map<string, string>
}

/**
 * Joined message text per message object, keyed by object identity.
 * `groupTurnActivity` calls this for every agent message on every timeline
 * rebuild; during a stream, transcript messages are stable objects, so the
 * join cost collapses to one computation per distinct message version
 * instead of per commit per turn.
 */
const agentTextCache = new WeakMap<ChatMessage, string>()

function agentText(message: ChatMessage): string {
  const cached = agentTextCache.get(message)
  if (cached !== undefined) return cached
  const text = stripTermulPlanFences(
    message.blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
  )
  agentTextCache.set(message, text)
  return text
}

/** `hasSubstantiveText` per message object (same identity contract as `agentTextCache`). */
const substantiveTextCache = new WeakMap<ChatMessage, boolean>()

function hasSubstantiveText(message: ChatMessage): boolean {
  const cached = substantiveTextCache.get(message)
  if (cached !== undefined) return cached
  const substantive = message.blocks.some((block) => {
    if (block.type !== 'text') return false
    return stripTermulPlanFences(block.text ?? '').trim().length > 0
  })
  substantiveTextCache.set(message, substantive)
  return substantive
}

/**
 * The joined agent text of one turn, cached by the turn's first agent message
 * and reused while the turn's agent messages are the same objects. Without it
 * every timeline rebuild (each stream flush) re-joined every turn in the
 * window into a fresh string.
 */
const turnTextCache = new WeakMap<ChatMessage, { messages: ChatMessage[]; text: string }>()

function joinedTurnText(agentMessages: ChatMessage[]): string {
  const head = agentMessages[0]
  if (!head) return ''
  const cached = turnTextCache.get(head)
  if (
    cached &&
    cached.messages.length === agentMessages.length &&
    cached.messages.every((message, i) => message === agentMessages[i])
  ) {
    return cached.text
  }
  const text = agentMessages
    .map(agentText)
    .filter((part) => part.length > 0)
    .join('\n\n')
  turnTextCache.set(head, { messages: agentMessages, text })
  return text
}

function hasMediaContent(message: ChatMessage): boolean {
  return message.blocks.some((block) => block.type !== 'text')
}

function itemTimestamp(item: TimelineItem | undefined): number | null {
  if (!item) return null
  if (item.kind === 'tool') {
    return typeof item.tool.timestamp === 'number' && item.tool.timestamp > 0
      ? item.tool.timestamp
      : null
  }
  if (item.kind === 'bot-status') {
    const timestamps = item.tools
      .map((tool) =>
        typeof tool.timestamp === 'number' && tool.timestamp > 0 ? tool.timestamp : 0
      )
      .filter((ts) => ts > 0)
    return timestamps.length > 0 ? Math.max(...timestamps) : null
  }
  if (item.kind === 'thought-group') {
    const timestamps = item.messages.map((message) => message.timestamp).filter((ts) => ts > 0)
    return timestamps.length > 0 ? Math.max(...timestamps) : null
  }
  if (item.kind === 'switch') {
    return item.switch.timestamp > 0 ? item.switch.timestamp : null
  }
  if (item.kind === 'message') {
    return item.message.timestamp > 0 ? item.message.timestamp : null
  }
  return null
}

/** Earliest positive timestamp among a turn's steps (for the live timer). */
function earliestTimestamp(items: readonly TimelineItem[]): number | null {
  let earliest: number | null = null
  const consider = (value: number | null): void => {
    if (value !== null && (earliest === null || value < earliest)) earliest = value
  }
  for (const item of items) {
    if (item.kind === 'thought-group') {
      for (const message of item.messages) {
        consider(message.timestamp > 0 ? message.timestamp : null)
      }
      continue
    }
    if (item.kind === 'bot-status') {
      for (const tool of item.tools) {
        consider(typeof tool.timestamp === 'number' && tool.timestamp > 0 ? tool.timestamp : null)
      }
      continue
    }
    consider(itemTimestamp(item))
  }
  return earliest
}

function itemSeq(item: TimelineItem): number | undefined {
  switch (item.kind) {
    case 'message':
      return item.message.seq
    case 'tool':
      return typeof item.tool.seq === 'number' ? item.tool.seq : undefined
    case 'thought-group':
      return item.messages[0]?.seq
    case 'switch':
      return item.switch.seq
    default:
      return undefined
  }
}

/** True when `item` arrived after the reload. Unordered rows (worktree) never count. */
function isAfterReload(item: TimelineItem, mark: AgentReloadMark): boolean {
  const seq = itemSeq(item)
  if (typeof seq === 'number' && typeof mark.afterSeq === 'number') return seq > mark.afterSeq
  const ts = itemTimestamp(item)
  return ts !== null && typeof mark.reloadedAt === 'number' && ts > mark.reloadedAt
}

/**
 * Splice the "Agent reloaded" divider into `items`: after the anchor message
 * when it is still in the window, else before the first item that arrived
 * after the reload, else at the end (nothing arrived yet). When the live
 * window trimmed every item before the reload, the divider is older than the
 * whole window, so it is not shown (it would pin to the top of the window).
 */
export function spliceReloadMarker(
  items: TimelineItem[],
  mark: AgentReloadMark,
  key: string
): void {
  const marker: TimelineItem = { kind: 'reload', key }
  const anchor = mark.afterMessageId
    ? items.findIndex((item) => item.kind === 'message' && item.message.id === mark.afterMessageId)
    : -1
  if (anchor >= 0) {
    items.splice(anchor + 1, 0, marker)
    return
  }
  const emptyAtReload = mark.afterMessageId === null && mark.afterSeq == null
  const first = items.findIndex((item) => isAfterReload(item, mark))
  if (first === -1) {
    items.push(marker)
    return
  }
  const hasOlderItem = items.slice(0, first).some((item) => item.kind !== 'worktree')
  if (hasOlderItem || emptyAtReload) items.splice(first, 0, marker)
}

const USER_ACTION_FAILURE_PATTERN =
  /\b(rejected|denied|declined|refused|not\s+approved|permission\s+denied)\b|拒绝|拒绝授权|未批准/i

/**
 * A failed tool call that asks the owner to do something (a rejected
 * permission, an explicit denial) is still an attention item even when the
 * agent managed to write a closing reply. Ordinary intermediate failures
 * (a 404/401 fetch, a failed command the agent routed around) are not.
 */
function toolFailureNeedsUserAction(
  tool: Extract<TimelineItem, { kind: 'tool' }>['tool']
): boolean {
  const error = typeof tool.error === 'string' ? tool.error : ''
  let text = `${tool.title ?? ''} ${error}`
  const output = tool.rawOutput
  if (typeof output === 'string') text += ` ${output}`
  const content = tool.content ?? []
  for (const item of content) {
    if (item.type === 'content') {
      const inner = (item as { content?: { text?: string } }).content
      if (inner?.text) text += ` ${inner.text}`
    }
  }
  return USER_ACTION_FAILURE_PATTERN.test(text)
}

/**
 * A failed or unfinished tool call flags the turn. Subagents are left out:
 * their group shows each one's state, and a background one is meant to
 * outlive the turn.
 *
 * Once the turn has settled with a substantive final response, an ordinary
 * intermediate tool failure is not a turn failure: the agent recovered and
 * answered. Only a failure that itself needs the owner (a denied/rejected
 * action) keeps the top-level alert, while the failing row stays legible in
 * the expanded steps with a quiet hint.
 */
export function activityNeedsAttention(
  items: TimelineItem[],
  { settledWithFinalResponse = false }: { settledWithFinalResponse?: boolean } = {}
): boolean {
  return items.some((item) => {
    if (item.kind !== 'tool' || isSubagentCall(item.tool)) return false
    const status = item.tool.status
    if (status === 'pending' || status === 'in_progress') return true
    if (status !== 'failed') return false
    if (settledWithFinalResponse && !toolFailureNeedsUserAction(item.tool)) return false
    return true
  })
}

/**
 * Partition user-to-user turns into one activity disclosure plus visible
 * assistant response content. Media-bearing agent messages always remain
 * outside activity. The trailing substantive agent text also stays outside
 * while the turn is live, so the readable response renders below bot-status
 * from its first character and completion does not move it. Intermediate
 * narration followed by a new tool or thought stays in the activity fold.
 */
export function groupTurnActivity(items: TimelineItem[], activeTurn: boolean): TurnTimelineItem[] {
  const out: TurnTimelineItem[] = []
  let user: TimelineItem | null = null
  let turn: TimelineItem[] = []
  let turnIndex = 0
  let turnStartedAt: number | null = null
  let turnAnchorKey: string | null = null

  const flush = (active: boolean): void => {
    if (!user && turn.length === 0 && !active) return

    // The trailing agent text is the turn's final response whether the turn is
    // still streaming or has completed: lift it out of activity from the first
    // substantive character so it renders below bot-status without jumping when
    // `active` flips false. A later tool/thought breaks the trailing run, so a
    // mid-turn narration folds back into activity as usual.
    let finalTextIndex = -1
    for (let i = turn.length - 1; i >= 0; i--) {
      const item = turn[i]!
      if (item.kind !== 'message' || item.message.role !== 'agent') break
      if (hasSubstantiveText(item.message)) {
        finalTextIndex = i
        break
      }
      // Empty text-only tails and attachment-only replies are skipped: they
      // stay visible independently and don't disqualify the preceding final text.
    }

    const visibleResponseIndices = new Set<number>()
    turn.forEach((item, index) => {
      if (item.kind !== 'message' || item.message.role !== 'agent') return
      if (hasMediaContent(item.message)) visibleResponseIndices.add(index)
      // Intermediate narration renders INSIDE the activity collapsible; the
      // trailing final response (finalTextIndex, live or completed) stays outside.
    })
    if (finalTextIndex >= 0) visibleResponseIndices.add(finalTextIndex)

    const visibleResponses = turn.filter(
      (item, index): item is Extract<TimelineItem, { kind: 'message' }> =>
        visibleResponseIndices.has(index) && item.kind === 'message'
    )
    const activityItems = turn.filter((item, index) => {
      if (visibleResponseIndices.has(index)) return false
      // Keep only the TRAILING empty streaming live tail inside the collapsible
      // (so the caret renders there); non-trailing empty streaming messages are
      // dropped to avoid spurious blank bubbles. A residual `streaming` flag on
      // a settled turn is never a live tail — once `activeTurn` is false the
      // turn's activity has ended even if a snapshot/close missed finalization.
      return !(
        item.kind === 'message' &&
        item.message.role === 'agent' &&
        !hasSubstantiveText(item.message) &&
        !hasMediaContent(item.message) &&
        !(active && index === turn.length - 1 && item.message.streaming)
      )
    })
    const allAgentText = joinedTurnText(
      turn.flatMap((item) =>
        item.kind === 'message' && item.message.role === 'agent' ? [item.message] : []
      )
    )

    const seenBotToolIds = new Set<string>()
    const seenBotMailIds = new Set<string>()
    const botItemRealOps = new Set<string>()
    for (const item of activityItems) {
      if (item.kind !== 'tool' || !isBotItemToolCall(item.tool)) continue
      if (isPlaceholderBotItemToolCall(item.tool)) continue
      const operation = extractBotItemInput(item.tool)?.operation
      if (operation) botItemRealOps.add(operation)
    }
    const seenBotItemPlaceholders = new Set<string>()
    const botStatusTools: ToolCall[] = []
    for (const item of activityItems) {
      if (item.kind !== 'tool' || !isBotActivityToolCall(item.tool)) continue
      const tool = item.tool
      if (seenBotToolIds.has(tool.toolCallId)) continue
      const mailId = isBotSendToolCall(tool) ? extractBotSendResult(tool)?.mailId : undefined
      if (mailId && seenBotMailIds.has(mailId)) continue
      if (isBotItemToolCall(tool) && isPlaceholderBotItemToolCall(tool)) {
        const operation = extractBotItemInput(tool)?.operation ?? 'add'
        if (botItemRealOps.has(operation) || seenBotItemPlaceholders.has(operation)) continue
        seenBotItemPlaceholders.add(operation)
      }
      seenBotToolIds.add(tool.toolCallId)
      if (mailId) seenBotMailIds.add(mailId)
      botStatusTools.push(tool)
    }
    const foldedActivityItems =
      botStatusTools.length === 0
        ? activityItems
        : activityItems.filter(
            (item) => !(item.kind === 'tool' && isBotActivityToolCall(item.tool))
          )

    if (user) out.push(user)

    if (foldedActivityItems.length > 0 || (active && activityItems.length === 0)) {
      const userStartedAt =
        user?.kind === 'message' && user.message.timestamp > 0 ? user.message.timestamp : null
      const startedAt = userStartedAt ?? turnStartedAt
      const endTimestamps = turn
        .map((turnItem) => itemTimestamp(turnItem))
        .filter((timestamp): timestamp is number => timestamp !== null)
      const endedAt = endTimestamps.length > 0 ? Math.max(...endTimestamps) : null
      const durationMs =
        !active && startedAt !== null && endedAt !== null && endedAt > startedAt
          ? endedAt - startedAt
          : null
      const liveStartedAt = startedAt ?? earliestTimestamp(turn)

      out.push({
        kind: 'activity',
        // Key off the turn's first stable non-user row (message/tool/thought
        // id), not the user prompt: loading older history can insert the
        // user_prompt ahead of an already-rendered tail turn, and the key
        // must stay stable so an expanded TurnActivity is never remounted.
        key: `activity:${turnAnchorKey ?? turn[0]?.key ?? user?.key ?? turnIndex}`,
        items: foldedActivityItems,
        active,
        durationMs,
        startedAt: liveStartedAt,
        attentionRequired: activityNeedsAttention(activityItems, {
          settledWithFinalResponse: !active && visibleResponses.length > 0
        }),
        hasFinalResponse: visibleResponses.length > 0
      })
    }

    if (botStatusTools.length > 0) {
      out.push({
        kind: 'bot-status',
        key: `bot-status:${turn[0]?.key ?? user?.key ?? turnIndex}`,
        tools: botStatusTools
      })
    }

    // The turn tail carries the turn-level copy action. Prefer the last visible
    // response with substantive text so attachment-only positional tails don't
    // receive copy text; fall back to the final positional response when none of
    // the visible responses contain text.
    let turnTailIndex = visibleResponses.length - 1
    for (let i = visibleResponses.length - 1; i >= 0; i--) {
      if (hasSubstantiveText(visibleResponses[i]!.message)) {
        turnTailIndex = i
        break
      }
    }
    visibleResponses.forEach((response, index) => {
      const isTurnTail = index === turnTailIndex
      out.push({
        ...response,
        isTurnTail,
        turnText: isTurnTail && allAgentText.length > 0 ? allAgentText : undefined
      })
    })

    user = null
    turn = []
    turnStartedAt = null
    turnAnchorKey = null
    turnIndex += 1
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.kind === 'message' && item.message.role === 'user' && item.itemWake) {
      // Owner item-action wake is a forced turn boundary: the previous reply
      // stays visible (not folded into activity), the capsule renders as its
      // own top-level row, and the next turn's clock restarts at the wake.
      if (user || turn.length > 0) flush(false)
      out.push(item)
      user = null
      turn = []
      turnStartedAt = item.message.timestamp > 0 ? item.message.timestamp : null
      turnAnchorKey = item.key
    } else if (item.kind === 'message' && item.message.role === 'user') {
      if (user || turn.length > 0) flush(false)
      user = item
      turnStartedAt = null
      turnAnchorKey = null
    } else if (item.kind === 'switch' || item.kind === 'worktree' || item.kind === 'reload') {
      // CAP-2 / worktree progress: TOP-LEVEL timeline rows — they flush the
      // open turn (like a user message) so the following activity groups into
      // a fresh turn, and NEVER land inside the turn bucket.
      flush(false)
      out.push(item)
    } else {
      turn.push(item)
    }

    if (i === items.length - 1) flush(activeTurn)
  }

  if (items.length === 0 && activeTurn) flush(true)

  return out
}

/**
 * Group consecutive agent replies into turns. Retained for callers that only
 * need action metadata without the activity presentation grouping.
 */
export function agentTurnMeta(items: TimelineItem[]): AgentTurnMeta {
  const tail = new Set<string>()
  const text = new Map<string, string>()

  let lastAgentId: string | null = null
  let turnTexts: string[] = []

  const flush = (): void => {
    if (lastAgentId) {
      tail.add(lastAgentId)
      text.set(lastAgentId, turnTexts.filter((t) => t.length > 0).join('\n\n'))
    }
    lastAgentId = null
    turnTexts = []
  }

  for (const it of items) {
    if (it.kind !== 'message') continue
    if (it.message.role === 'user') {
      flush()
      continue
    }
    if (it.message.role === 'agent') {
      lastAgentId = it.message.id
      turnTexts.push(agentText(it.message))
    }
  }
  flush()

  return { tail, text }
}

/**
 * Structural equality for pipeline items: same kind + same underlying
 * payload object. `TimelineItem`s mint fresh wrappers each rebuild, but
 * their payloads (message/tool/switch) are stable store objects — this is
 * the comparison that distinguishes "wrapper was rebuilt" from "content
 * actually changed".
 */
function samePayload(a: TimelineItem, b: TimelineItem): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'message': {
      const bm = b as Extract<TimelineItem, { kind: 'message' }>
      return (
        a.message === bm.message &&
        a.isTurnTail === bm.isTurnTail &&
        a.turnText === bm.turnText &&
        sameItemWake(a.itemWake, bm.itemWake)
      )
    }
    case 'tool':
      return a.tool === (b as Extract<TimelineItem, { kind: 'tool' }>).tool
    case 'bot-status': {
      const bs = b as Extract<TimelineItem, { kind: 'bot-status' }>
      return a.tools.length === bs.tools.length && a.tools.every((tool, i) => tool === bs.tools[i])
    }
    case 'thought-group': {
      const bg = b as Extract<TimelineItem, { kind: 'thought-group' }>
      return (
        a.messages.length === bg.messages.length && a.messages.every((m, i) => m === bg.messages[i])
      )
    }
    case 'switch':
      return a.switch === (b as Extract<TimelineItem, { kind: 'switch' }>).switch
    case 'worktree':
      return a.progressId === (b as Extract<TimelineItem, { kind: 'worktree' }>).progressId
    case 'reload':
      return a.key === (b as Extract<TimelineItem, { kind: 'reload' }>).key
  }
}

/**
 * Structural equality for grouped (top-level) items: `samePayload` plus
 * activity items compared by fields + element-wise inner payloads.
 */
function sameItem(a: TurnTimelineItem, b: TurnTimelineItem): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === 'activity') {
    const ba = b as TurnActivityItem
    return (
      a.active === ba.active &&
      a.durationMs === ba.durationMs &&
      a.attentionRequired === ba.attentionRequired &&
      a.hasFinalResponse === ba.hasFinalResponse &&
      a.items.length === ba.items.length &&
      a.items.every((it, i) => samePayload(it, ba.items[i]!))
    )
  }
  return samePayload(a, b as TimelineItem)
}

/**
 * Where a turn's activity group stands: `active` while its turn runs, `ended`
 * for the latest turn (no user message after it), else `superseded`.
 */
export function activityParentTurn(
  items: readonly TurnTimelineItem[],
  group: TurnActivityItem
): ParentTurn {
  if (group.active) return 'active'
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item?.kind === 'activity') return item.key === group.key ? 'ended' : 'superseded'
    if (item?.kind === 'message' && item.message.role === 'user') return 'superseded'
  }
  return 'superseded'
}

/**
 * Reuse the previous timeline's item objects for entries whose content is
 * unchanged, keyed by `item.key`. The pipeline (buildTimeline →
 * consolidateThoughtGroups → groupTurnActivity) rebuilds every wrapper on
 * every store commit, which forces every visible row through render even
 * though row components are memoized. Stabilizing item identity lets memo
 * bail: a streaming chunk re-renders only the rows it actually changed.
 */
export function stabilizedTimeline(
  prev: readonly TurnTimelineItem[] | undefined,
  next: readonly TurnTimelineItem[]
): TurnTimelineItem[] {
  if (!prev) return [...next]
  const byKey = new Map<string, TurnTimelineItem>()
  for (const item of prev) byKey.set(item.key, item)
  return next.map((item) => {
    const old = byKey.get(item.key)
    return old !== undefined && sameItem(old, item) ? old : item
  })
}
