import { useState } from 'react'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { ChevronDown, ChevronRight } from '@/components/icons'
import type { PeerMailInfo } from '@/lib/peer-mail'
import { cn } from '@/lib/utils'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

type ViewState = 'collapsed' | 'preview' | 'expanded'

const PREVIEW_LINES = 3
const PREVIEW_CHARS = 220

function formatTime(timestamp: number | undefined): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return ''
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

function previewBody(body: string): string {
  const lines = body.split('\n')
  const head = lines.slice(0, PREVIEW_LINES).join('\n')
  if (lines.length > PREVIEW_LINES || head.length > PREVIEW_CHARS) {
    const clipped = head.length > PREVIEW_CHARS ? head.slice(0, PREVIEW_CHARS).trimEnd() : head
    return `${clipped}…`
  }
  return head
}

export interface PeerMailBubbleProps {
  peerMail: PeerMailInfo
  messageId: string
  timestamp?: number
}

/**
 * Peer mail received by a Bot: left-aligned, full-width weak card in three
 * states (single-line capsule -> preview card -> full clean body). Visually
 * distinct from the owner's right-aligned tinted user bubble.
 */
export function PeerMailBubble({
  peerMail,
  messageId,
  timestamp
}: PeerMailBubbleProps): React.JSX.Element {
  const [view, setView] = useState<ViewState>('collapsed')
  const sender = useBotWorkspaceStore((state) =>
    state.bots.find((bot) => bot.slug === peerMail.fromSlug)
  )
  const senderName = sender?.name?.trim() || peerMail.fromSlug || 'Bot'
  const time = formatTime(timestamp)
  const subject = peerMail.subject || peerMail.body.split('\n')[0]?.trim() || peerMail.msgType
  const stateTestId = `peer-mail-${messageId}`

  const avatar = <BotAvatar avatar={sender?.avatar} seed={peerMail.fromSlug || 'bot'} size="sm" />

  if (view === 'collapsed') {
    return (
      <div
        data-testid={stateTestId}
        data-state="collapsed"
        data-peer-mail-type={peerMail.msgType}
        className="my-1.5 flex min-w-0 items-center justify-start"
      >
        <button
          type="button"
          aria-label={`来自 ${senderName} 的协作消息：${subject}`}
          onClick={() => setView('preview')}
          className={cn(
            'group inline-flex max-w-full items-center gap-2 rounded-lg border border-border/70 bg-card/60 px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors duration-150 ease-out',
            'hover:border-border hover:bg-card hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring'
          )}
        >
          {avatar}
          <span className="shrink-0 font-medium text-foreground/90">{senderName}</span>
          <span className="max-w-[min(36rem,55vw)] truncate">{subject}</span>
          <ChevronRight
            size={13}
            aria-hidden="true"
            className="shrink-0 text-muted-foreground/60 transition-transform duration-150 ease-out group-hover:translate-x-0.5"
          />
          {time ? (
            <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">{time}</span>
          ) : null}
        </button>
      </div>
    )
  }

  const expanded = view === 'expanded'
  const shownBody = expanded ? peerMail.body : previewBody(peerMail.body)
  return (
    <div
      data-testid={stateTestId}
      data-state={view}
      data-peer-mail-type={peerMail.msgType}
      className="my-2 flex min-w-0 justify-start"
    >
      <section
        aria-label={`来自 ${senderName} 的协作消息`}
        className="w-full max-w-2xl overflow-hidden rounded-xl border border-border/70 bg-card/60 text-left"
      >
        <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          {avatar}
          <span className="min-w-0 truncate">
            <span className="text-muted-foreground">来自 </span>
            <span className="font-medium text-foreground">{senderName}</span>
            {time ? <span className="text-muted-foreground"> · {time}</span> : null}
          </span>
          <span className="ml-auto shrink-0 rounded bg-muted/70 px-1.5 py-px text-3xs font-medium text-muted-foreground">
            {peerMail.msgType}
          </span>
        </div>
        <div className="border-t border-border/50 px-3 py-2">
          {peerMail.subject ? (
            <div className="mb-1 text-xs font-medium text-foreground">{peerMail.subject}</div>
          ) : null}
          <div
            data-testid={`${stateTestId}-body`}
            className={cn(
              'whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90',
              expanded && 'max-h-80 overflow-y-auto overscroll-contain'
            )}
          >
            {shownBody || '（无正文）'}
          </div>
        </div>
        <div className="flex items-center justify-end gap-1 border-t border-border/50 px-2 py-1.5">
          {expanded ? (
            <>
              <button
                type="button"
                onClick={() => setView('preview')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                <ChevronDown size={12} aria-hidden="true" className="mr-1 inline" />
                收起
              </button>
              <button
                type="button"
                onClick={() => setView('collapsed')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                折叠为单行
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setView('collapsed')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                折叠
              </button>
              <button
                type="button"
                onClick={() => setView('expanded')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                展开
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  )
}
