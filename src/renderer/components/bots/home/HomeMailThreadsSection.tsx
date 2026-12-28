/**
 * Peer-mail collaboration threads section inside the Bot Home panel.
 * Renders a single hairline-divided card (no nested boxes) with real bot names,
 * semantic badges, one-line previews and inline expandable message timelines.
 */

import { useState } from 'react'
import { ActivityStatusMark } from '@/components/chat/activity-row/ActivityStatusRow'
import { ChevronRight, MessageSquare } from '@/components/icons'
import { CollapseExpandMotion } from '@/components/ui/collapse-expand-motion'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'
import {
  type BotHomeMailThread,
  type BotNameLookup,
  mailThreadStatusMeta,
  mailTimestamp,
  resolveBotName,
  singleLinePreview
} from './bot-home-types'
import { MailTypeBadge } from './HomeItemAttachments'
import { MailThreadTimeline } from './HomeReplayDrawer'

function MailThreadRow({
  thread,
  botNames,
  onOpenThreadMail,
  onOpenTaskSession
}: {
  thread: BotHomeMailThread
  botNames: BotNameLookup
  onOpenThreadMail: (thread: BotHomeMailThread) => void
  onOpenTaskSession?: (sessionId: string) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const first = thread.mails[0]
  const latest = thread.mails[thread.mails.length - 1]
  const from = resolveBotName(botNames, first?.fromBotSlug)
  const to = resolveBotName(botNames, first?.toBotSlug)
  const status = mailThreadStatusMeta(thread)
  const countLabel = `${thread.mails.length} 条`
  const latestStamp = latest ? mailTimestamp(latest.createdAt) : null
  const preview = singleLinePreview(latest?.body ?? '') || latest?.subject || ''

  return (
    <div
      data-testid={`bot-home-mail-thread-row-${thread.threadId}`}
      data-thread-status={status.mark}
      className="flex flex-col"
    >
      <div className="flex flex-col gap-1 px-3 py-2.5 transition-colors duration-150 ease-out hover:bg-foreground/[0.03]">
        <button
          type="button"
          data-testid={`bot-home-mail-thread-${thread.threadId}`}
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((open) => !open)
            onOpenThreadMail(thread)
          }}
          className={cn(
            'flex w-full min-w-0 flex-col gap-1 rounded-sm text-left',
            FOCUS_RING_CLASS
          )}
        >
          <span className="flex w-full min-w-0 items-center gap-1.5">
            <ActivityStatusMark status={status.mark} size={8} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {thread.title}
            </span>
            <span
              data-testid={`bot-home-mail-thread-count-${thread.threadId}`}
              className="shrink-0 text-2xs tabular-nums text-muted-foreground"
            >
              {countLabel}
            </span>
            {latestStamp?.relative ? (
              <time
                data-testid={`bot-home-mail-thread-time-${thread.threadId}`}
                dateTime={latestStamp.iso || undefined}
                title={latestStamp.full || undefined}
                className="shrink-0 text-2xs tabular-nums text-muted-foreground"
              >
                {latestStamp.relative}
              </time>
            ) : null}
            <ChevronRight
              size={12}
              aria-hidden="true"
              className={cn(
                'shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none',
                expanded && 'rotate-90'
              )}
            />
          </span>

          <span className="flex w-full min-w-0 items-center gap-1.5 pl-3.5 text-2xs text-muted-foreground">
            {from || to ? (
              <span
                data-testid={`bot-home-mail-thread-participants-${thread.threadId}`}
                className="max-w-[52%] shrink-0 truncate text-secondary-foreground"
              >
                {from} → {to}
              </span>
            ) : null}
            {latest ? <MailTypeBadge type={latest.msgType} /> : null}
            {preview ? (
              <span
                data-testid={`bot-home-mail-thread-preview-${thread.threadId}`}
                className="min-w-0 flex-1 truncate"
              >
                {preview}
              </span>
            ) : null}
          </span>
        </button>

        <div className="flex items-center gap-1.5 pl-3.5">
          {thread.taskSessionId ? (
            <button
              type="button"
              data-testid={`bot-home-thread-session-${thread.threadId}`}
              data-session-id={thread.taskSessionId}
              onClick={() => onOpenTaskSession?.(thread.taskSessionId ?? '')}
              className="inline-flex items-center gap-1 rounded-md bg-foreground/[0.04] px-2 py-0.5 text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <MessageSquare size={11} aria-hidden="true" className="shrink-0" />
              关联会话
            </button>
          ) : (
            <span
              data-testid={`bot-home-thread-no-session-${thread.threadId}`}
              className="text-2xs text-muted-foreground/80"
            >
              无关联会话
            </span>
          )}
        </div>
      </div>

      <CollapseExpandMotion open={expanded}>
        <div
          data-testid={`bot-home-mail-thread-detail-${thread.threadId}`}
          className="border-t-[0.5px] border-border/70 bg-background/40 px-3 py-2.5"
        >
          <MailThreadTimeline
            mails={thread.mails}
            botNames={botNames}
            onOpenTaskSession={onOpenTaskSession}
            testIdPrefix="bot-home-mail-detail"
            sessionTestIdPrefix="bot-home-mail-detail-session"
          />
        </div>
      </CollapseExpandMotion>
    </div>
  )
}

export function HomeMailThreadsSection({
  threads,
  botNames,
  onOpenThreadMail,
  onOpenTaskSession
}: {
  threads: readonly BotHomeMailThread[]
  botNames: BotNameLookup
  onOpenThreadMail: (thread: BotHomeMailThread) => void
  onOpenTaskSession?: (sessionId: string) => void
}): React.JSX.Element | null {
  if (threads.length === 0) return null
  return (
    <section
      data-testid="bot-home-mail-threads"
      data-group="mail-threads"
      aria-label="协作线程"
      className="flex flex-col py-2.5"
    >
      <div className="flex items-center justify-between px-3 pb-1.5">
        <h3 className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <MessageSquare size={12} aria-hidden="true" />
          <span>协作线程</span>
        </h3>
        <span className="text-2xs tabular-nums text-muted-foreground">{threads.length}</span>
      </div>
      <div className="divide-y-[0.5px] divide-border/60">
        {threads.map((thread) => (
          <MailThreadRow
            key={thread.threadId}
            thread={thread}
            botNames={botNames}
            onOpenThreadMail={onOpenThreadMail}
            onOpenTaskSession={onOpenTaskSession}
          />
        ))}
      </div>
    </section>
  )
}
