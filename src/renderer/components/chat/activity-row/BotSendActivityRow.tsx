import { useEffect, useMemo, useState } from 'react'
import type { ToolCall } from '@/lib/acp-api'
import { type BotMailMessageType, getBotMail, getBotMailThread } from '@/lib/bot-mail-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotMailStore } from '@/stores/bot-mail-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { ActivityStatusRow } from './ActivityStatusRow'
import {
  type BotMailActivitySource,
  type BotMailActivityStatus,
  botMailToActivityRow,
  extractBotSendInput,
  extractBotSendResult
} from './adapters/bot-mail-activity'

function asMessageType(raw: string | undefined): BotMailMessageType {
  if (raw === 'question' || raw === 'status' || raw === 'handoff') return raw
  return 'handoff'
}

function isTerminalStatus(status: BotMailActivityStatus, msgType: string | undefined): boolean {
  return (
    status === 'replied' ||
    status === 'completed' ||
    status === 'done' ||
    status === 'nacked' ||
    status === 'nack' ||
    status === 'failed' ||
    status === 'timed_out' ||
    msgType === 'nack' ||
    msgType === 'reply'
  )
}

function rawMailStatus(status: string): BotMailActivityStatus {
  switch (status) {
    case 'delivered':
      return 'delivered'
    case 'replied':
      return 'replied'
    case 'nacked':
      return 'nacked'
    case 'running':
    case 'delivering':
    case 'completed':
    case 'done':
    case 'failed':
    case 'timed_out':
    case 'nack':
    case 'needs_attention':
    case 'needs_you':
      return status
    default:
      return 'queued'
  }
}

/**
 * Canvas adapter for one `bot_send` tool call: renders the shared
 * `<ActivityStatusRow />` and follows the durable mail record live. The host's
 * `bots` watch (`bot_items_changed`) refetches completed/nacked mail through
 * the store; the target bot's busy task session (`chat_activity`) supplies the
 * in-flight "running" phase between queueing and the final reply/NACK.
 */
export function BotSendActivityRow({ toolCall }: { toolCall: ToolCall }): React.JSX.Element {
  const send = useMemo(() => extractBotSendInput(toolCall), [toolCall])
  const result = useMemo(() => extractBotSendResult(toolCall), [toolCall])
  const mailId = result?.mailId
  const trackedMail = useBotMailStore((state) => (mailId ? state.mailsById[mailId] : undefined))
  const trackMail = useBotMailStore((state) => state.track)
  const refreshMail = useBotMailStore((state) => state.refresh)
  const upsertMail = useBotMailStore((state) => state.upsert)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const sessions = useAcpStore((state) => state.sessions)
  const activitySessions = useChatActivityStore((state) => state.sessions)

  const toBotSlug = trackedMail?.toBotSlug ?? send?.toBotSlug ?? result?.toBotSlug ?? ''
  const refreshSlug = toBotSlug || trackedMail?.fromBotSlug || ''

  useEffect(() => {
    if (!mailId) return
    if (refreshSlug) {
      trackMail(mailId, refreshSlug)
      void refreshMail(refreshSlug, mailId, true)
      return
    }
    // A persisted result can carry the mail id before the target slug is
    // known (older hosts omit it). Probe the known bots and adopt the first
    // participant so the row still tracks the real durable state.
    let cancelled = false
    void (async () => {
      for (const bot of bots ?? []) {
        if (!bot?.slug) continue
        const outcome = await getBotMail(bot.slug, mailId)
        if (cancelled) return
        if (outcome.ok && outcome.data) {
          upsertMail(outcome.data)
          trackMail(mailId, bot.slug)
          return
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [bots, mailId, refreshSlug, trackMail, refreshMail, upsertMail])

  const threadId = trackedMail?.threadId ?? result?.threadId ?? send?.threadId ?? ''
  const itemId = trackedMail?.itemId ?? send?.itemId ?? ''

  const targetBusy = useMemo(() => {
    if (!toBotSlug) return false
    const entries = new Map<string, { botSlug?: string; refId?: string }>()
    for (const entry of sessionIndex ?? []) {
      if (!entry?.id) continue
      entries.set(entry.id, { botSlug: entry.botSlug, refId: entry.refId })
    }
    for (const [id, session] of Object.entries(sessions ?? {})) {
      if (!session) continue
      const record = session as { botSlug?: string; refId?: string }
      const previous = entries.get(id)
      entries.set(id, {
        botSlug: record.botSlug ?? previous?.botSlug,
        refId: record.refId ?? previous?.refId
      })
    }
    for (const [sessionId, entry] of entries) {
      if (entry.botSlug !== toBotSlug) continue
      if (!activitySessions?.[sessionId]?.busy) continue
      if (!threadId && !itemId) return true
      if (threadId && entry.refId === `thread:${threadId}`) return true
      if (itemId && entry.refId === `item:${itemId}`) return true
    }
    return false
  }, [activitySessions, itemId, sessionIndex, sessions, threadId, toBotSlug])

  const storedMailId = trackedMail?.id ?? ''
  const storedMailStatus = trackedMail?.status ?? ''
  const storedMailMsgType = trackedMail?.msgType
  const storedMailUpdatedAt = trackedMail?.updatedAt ?? 0
  const storedMailThreadId = trackedMail?.threadId ?? ''
  const terminal = trackedMail
    ? storedMailStatus === 'replied' ||
      storedMailStatus === 'nacked' ||
      storedMailMsgType === 'nack'
    : false

  const [replyInfo, setReplyInfo] = useState<{
    key: string
    body?: string
    error?: string
  } | null>(null)
  const replyKey = trackedMail ? `${storedMailId}:${storedMailStatus}:${storedMailUpdatedAt}` : ''

  useEffect(() => {
    if (!trackedMail || !terminal || !storedMailThreadId || !toBotSlug) return
    let cancelled = false
    void getBotMailThread(toBotSlug, storedMailThreadId)
      .then((outcome) => {
        if (cancelled || !outcome.ok || !outcome.data) return
        const messages = outcome.data.messages ?? []
        const reply = [...messages]
          .reverse()
          .find(
            (mail) =>
              mail.msgType === 'reply' && (!mail.replyToId || mail.replyToId === storedMailId)
          )
        const nack = [...messages]
          .reverse()
          .find(
            (mail) =>
              mail.msgType === 'nack' && (!mail.replyToId || mail.replyToId === storedMailId)
          )
        if (!reply && !nack) return
        setReplyInfo({ key: replyKey, body: reply?.body, error: nack?.body })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [replyKey, storedMailId, storedMailThreadId, terminal, toBotSlug, trackedMail])

  const source = useMemo<BotMailActivitySource>(() => {
    const baseStatus = trackedMail
      ? rawMailStatus(trackedMail.status)
      : (result?.status ?? 'queued')
    let status: BotMailActivityStatus = baseStatus
    if (toolCall.status === 'failed') status = 'failed'
    else if (!trackedMail && (toolCall.status === 'pending' || toolCall.status === 'in_progress')) {
      status = 'running'
    } else if (targetBusy && !isTerminalStatus(baseStatus, trackedMail?.msgType ?? send?.msgType)) {
      status = 'running'
    }
    const reply = replyInfo?.key === replyKey ? replyInfo : null
    const error = result?.error
    if (trackedMail) {
      return {
        ...trackedMail,
        status,
        ...(reply?.body ? { replyBody: reply.body } : {}),
        ...(reply?.error ? { failureReason: reply.error } : {}),
        ...(error ? { error } : {})
      }
    }
    return {
      id: result?.mailId ?? `bot-send:${toolCall.toolCallId}`,
      threadId: result?.threadId ?? send?.threadId ?? '',
      ...(send?.itemId ? { itemId: send.itemId } : {}),
      fromBotSlug: '',
      toBotSlug,
      msgType: asMessageType(send?.msgType),
      subject: send?.subject ?? '',
      body: send?.body ?? '',
      hopCount: 0,
      status,
      ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
      createdAt: toolCall.timestamp ?? 0,
      updatedAt: toolCall.timestamp ?? 0,
      diffOnly: false,
      ...(error ? { error } : {})
    }
  }, [
    replyInfo,
    replyKey,
    result,
    send,
    targetBusy,
    toBotSlug,
    toolCall.status,
    toolCall.toolCallId,
    toolCall.timestamp,
    trackedMail
  ])

  const model = useMemo(() => botMailToActivityRow(source, bots), [bots, source])

  return <ActivityStatusRow model={model} />
}
