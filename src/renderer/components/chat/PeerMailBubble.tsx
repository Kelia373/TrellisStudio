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
 * Peer mail received by a Bot. Defaults to the same compact status capsule
 * used for dispatch/item activity rows (`[avatar] 来自 Bot · Subject`), then
 * opens in place into a clean bubble card with a preview and full-body view.
 * Visually distinct from the owner's right-aligned tinted user bubble.
 */
export function PeerMailBubble({
  peerMail,
  messageId,
  timestamp
}: PeerMailBubbleProps): React.JSX.Element {
  const [view, setView] = useState<ViewState>('collapsed')
  const [showOriginal, setShowOriginal] = useState(false)
  const sender = useBotWorkspaceStore((state) =>
    state.bots.find((bot) => bot.slug === peerMail.fromSlug)
  )
  const senderName = sender?.name?.trim() || peerMail.fromName?.trim() || peerMail.fromSlug || 'Bot'
  const time = formatTime(timestamp)
  const subject = peerMail.subject || peerMail.body.split('\n')[0]?.trim() || peerMail.msgType
  const stateTestId = `peer-mail-${messageId}`
  const preview = previewBody(peerMail.body)
  const hasMoreBody = preview !== peerMail.body
  const hasOriginal = Boolean(peerMail.rawText && peerMail.rawText !== peerMail.body)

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
          <span className="shrink-0 font-medium text-foreground/90">来自 {senderName}</span>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">
            ·
          </span>
          <span className="max-w-[min(36rem,55vw)] truncate">{subject}</span>
          {time ? (
            <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">{time}</span>
          ) : null}
          <ChevronRight
            size={13}
            aria-hidden="true"
            className="shrink-0 text-muted-foreground/60 transition-transform duration-150 ease-out group-hover:translate-x-0.5"
          />
        </button>
      </div>
    )
  }

  const expanded = view === 'expanded'
  const showingOriginal = showOriginal && hasOriginal
  const shownBody = showingOriginal ? (peerMail.rawText ?? '') : expanded ? peerMail.body : preview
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
        <button
          type="button"
          aria-label={`收起来自 ${senderName} 的协作消息`}
          onClick={() => setView('collapsed')}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-muted/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {avatar}
          <span className="min-w-0 truncate">
            <span className="text-muted-foreground">来自 </span>
            <span className="font-medium text-foreground">{senderName}</span>
            {time ? <span className="text-muted-foreground"> · {time}</span> : null}
          </span>
          <span className="ml-auto shrink-0 rounded bg-muted/70 px-1.5 py-px text-3xs font-medium text-muted-foreground">
            {peerMail.msgType}
          </span>
          <ChevronDown size={13} aria-hidden="true" className="shrink-0 text-muted-foreground/70" />
        </button>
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
          {hasOriginal ? (
            <button
              type="button"
              onClick={() => setShowOriginal((shown) => !shown)}
              className="mr-auto rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              {showingOriginal ? '查看正文' : '查看原文'}
            </button>
          ) : null}
          {showingOriginal ? null : expanded ? (
            <>
              <button
                type="button"
                onClick={() => setView('preview')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                <ChevronDown size={12} aria-hidden="true" className="mr-1 inline" />
                收起全文
              </button>
              <button
                type="button"
                onClick={() => setView('collapsed')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                折叠为卡片
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setView('collapsed')}
                className="rounded-md px-2 py-1 text-2xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                收起
              </button>
              {hasMoreBody ? (
                <button
                  type="button"
                  onClick={() => setView('expanded')}
                  className="rounded-md px-2 py-1 text-2xs font-medium text-foreground transition-colors hover:bg-muted/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
                >
                  展开全文
                </button>
              ) : null}
            </>
          )}
        </div>
      </section>
    </div>
  )
}
