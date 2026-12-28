/**
 * Pure selector for the Bots Rail's live "working" indicator. A bot is
 * working when any chat/task session bound to its slug is busy on the host's
 * `chat_activity` watch, or a tracked peer mail currently being delivered to
 * it is in a running phase. No component state or styles live here.
 */
import type { ChatActivityRecord } from '@shared/types/web-protocol.types'
import type { BotMail } from '@/lib/bot-mail-api'
import { resolveChatTurnBusy } from '@/stores/prompt-queue-orchestration'

export interface BotWorkingSessionEntry {
  id?: string
  botSlug?: string
  refId?: string
  activeTurn?: boolean
  openTurnId?: string | null
  agentWorking?: boolean
  status?: string
}

export type BotMailWorkingSource = Pick<BotMail, 'toBotSlug' | 'status' | 'msgType'> & {
  status: BotMail['status'] | 'running' | 'delivering'
}

const WORKING_MAIL_STATUSES = new Set<string>(['delivered', 'running', 'delivering'])

export interface WorkingBotSlugsInput {
  bots: readonly { slug: string }[]
  sessionIndex?: readonly BotWorkingSessionEntry[]
  sessions?: Readonly<Record<string, BotWorkingSessionEntry | undefined>>
  activity: Readonly<Record<string, Pick<ChatActivityRecord, 'busy'> | undefined>>
  mails?: readonly BotMailWorkingSource[]
}

/**
 * Slugs of the known bots that currently have live work: a busy session bound
 * to the bot in the host `chat_activity` records, or a mail in a running phase
 * addressed to the bot.
 */
export function workingBotSlugs({
  bots,
  sessionIndex,
  sessions,
  activity,
  mails
}: WorkingBotSlugsInput): ReadonlySet<string> {
  const known = new Set(bots.map((bot) => bot.slug))
  const working = new Set<string>()
  const botBySession = new Map<string, string>()

  for (const entry of sessionIndex ?? []) {
    if (entry.id && entry.botSlug) botBySession.set(entry.id, entry.botSlug)
  }
  for (const [key, session] of Object.entries(sessions ?? {})) {
    const id = session?.id ?? key
    if (id && session?.botSlug) botBySession.set(id, session.botSlug)
  }
  for (const [sessionId, record] of Object.entries(activity ?? {})) {
    if (!record?.busy) continue
    const local = sessions?.[sessionId]
    if (!resolveChatTurnBusy(local, record.busy)) continue
    const slug = botBySession.get(sessionId)
    if (slug && known.has(slug)) working.add(slug)
  }
  for (const mail of mails ?? []) {
    if (!mail.toBotSlug || !known.has(mail.toBotSlug)) continue
    if (WORKING_MAIL_STATUSES.has(mail.status)) working.add(mail.toBotSlug)
  }
  return working
}
