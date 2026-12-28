/**
 * Read-only slide-over replay drawer for peer mail threads and linked task
 * sessions inside the Bot Home panel.
 */

import { ChatMessage } from '@/components/chat/ChatMessage'
import { ArrowLeft, MessageSquare, X } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { PANEL_ICON_BUTTON_CLASS, SIDEBAR_SCROLL_CLASS } from '@/components/ui/panel-styles'
import type { BotMail } from '@/lib/bot-mail-api'
import {
  type BotHomeReplay,
  type BotNameLookup,
  mailTimestamp,
  resolveBotName
} from './bot-home-types'
import { MailTypeBadge } from './HomeItemAttachments'

export function MailThreadTimeline({
  mails,
  botNames,
  onOpenTaskSession,
  testIdPrefix,
  sessionTestIdPrefix
}: {
  mails: readonly BotMail[]
  botNames: BotNameLookup
  onOpenTaskSession?: (sessionId: string) => void
  testIdPrefix: string
  sessionTestIdPrefix: string
}): React.JSX.Element {
  return (
    <ol className="flex flex-col gap-2">
      {mails.map((mail) => {
        const from = resolveBotName(botNames, mail.fromBotSlug)
        const to = resolveBotName(botNames, mail.toBotSlug)
        const stamp = mailTimestamp(mail.createdAt)
        return (
          <li
            key={mail.id}
            data-testid={`${testIdPrefix}-message-${mail.id}`}
            className="flex flex-col gap-1.5 rounded-lg bg-card/80 px-2.5 py-2 shadow-[inset_0_0_0_0.5px_oklch(var(--border))]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="inline-flex min-w-0 items-center gap-1 text-2xs font-medium text-foreground">
                <span className="max-w-[8rem] truncate">{from}</span>
                <span aria-hidden="true" className="shrink-0 text-muted-foreground">
                  →
                </span>
                <span className="max-w-[8rem] truncate">{to}</span>
              </span>
              <MailTypeBadge type={mail.msgType} />
              {stamp.relative ? (
                <time
                  dateTime={stamp.iso || undefined}
                  title={stamp.full || undefined}
                  className="ml-auto shrink-0 text-2xs tabular-nums text-muted-foreground"
                >
                  {stamp.relative}
                </time>
              ) : null}
            </div>
            {mail.body ? (
              <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-secondary-foreground">
                {mail.body}
              </p>
            ) : null}
            {mail.sessionId ? (
              <button
                type="button"
                data-testid={`${sessionTestIdPrefix}-${mail.id}`}
                data-session-id={mail.sessionId}
                onClick={() => onOpenTaskSession?.(mail.sessionId ?? '')}
                className="inline-flex w-fit max-w-full items-center gap-1 rounded-md bg-foreground/[0.04] px-2 py-0.5 text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
              >
                <MessageSquare size={11} aria-hidden="true" className="shrink-0" />
                关联会话
              </button>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}

export function HomeReplayDrawer({
  replay,
  onClose,
  botNames,
  onOpenTaskSession
}: {
  replay: BotHomeReplay
  onClose: () => void
  botNames: BotNameLookup
  onOpenTaskSession?: (sessionId: string) => void
}): React.JSX.Element {
  const messages =
    replay.kind === 'session'
      ? replay.messages.map((message) => ({ key: message.id, message }))
      : []
  const empty = replay.kind === 'mail' ? replay.mails.length === 0 : messages.length === 0

  return (
    <aside
      data-testid="bot-home-replay"
      role="dialog"
      aria-label="只读回放"
      className="absolute inset-0 z-30 flex flex-col bg-background animate-panel-forward motion-reduce:animate-none"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b-[0.5px] border-border pr-2 pl-2">
        <button
          type="button"
          onClick={onClose}
          aria-label="返回"
          className={PANEL_ICON_BUTTON_CLASS}
        >
          <ArrowLeft size={14} aria-hidden="true" />
        </button>
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{replay.title}</span>
          <Badge
            variant="secondary"
            className="shrink-0 rounded-sm px-1.5 py-0 text-[10px] font-medium"
          >
            只读回放
          </Badge>
        </div>
        <button
          type="button"
          aria-label="关闭回放"
          onClick={onClose}
          className={PANEL_ICON_BUTTON_CLASS}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>

      <div
        className={`${SIDEBAR_SCROLL_CLASS} flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden py-3 pr-1.5 pl-3`}
      >
        {empty ? (
          <div className="m-auto flex max-w-[16rem] flex-col items-center gap-1 text-center">
            <p className="text-xs font-medium text-secondary-foreground">暂无回放记录</p>
            <p className="text-2xs leading-relaxed text-muted-foreground">
              该线程或任务会话尚未产生可展示的消息。
            </p>
          </div>
        ) : replay.kind === 'mail' ? (
          <MailThreadTimeline
            mails={replay.mails}
            botNames={botNames}
            onOpenTaskSession={onOpenTaskSession}
            testIdPrefix="bot-home-replay-mail"
            sessionTestIdPrefix="bot-home-replay-mail-session"
          />
        ) : (
          messages.map(({ key, message }) => (
            <div key={key} data-testid={`bot-home-replay-message-${key}`}>
              <ChatMessage message={message} showHeader={false} animateEnter={false} />
            </div>
          ))
        )}
      </div>
    </aside>
  )
}
