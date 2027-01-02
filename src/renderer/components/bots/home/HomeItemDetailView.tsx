/**
 * Orca-grade Item Detail subview for the Bot Home side panel.
 *
 * Clean, distraction-free full-height detail view featuring:
 * 1. Top `← 事项` breadcrumb back to the list
 * 2. Minimal header with `#<number> <title>`, full status pill dropdown
 *    (including `已计划` and `暂缓` quick time presets, plus inline reason
 *    prompt for waiting / cancelled), and creation timestamp
 * 3. Two-column metadata block (`聊天` direct canvas jump, `完成标准`, `描述`)
 * 4. Activity timeline combining lightweight system event rows (with vertical
 *    connector rail), Markdown-rendered comment cards (with long-comment
 *    gradient fold & expand/collapse), and embedded `needs_you` decision cards
 * 5. Pinned bottom comment composer (`Enter` sends, `Shift+Enter` newline)
 */

import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatar } from '@/components/bots/BotAvatar'
import {
  ActivityStatusMark,
  RUNNING_STATUS_COLOR_CLASS,
  RUNNING_STATUS_TEXT_CLASS
} from '@/components/chat/activity-row/ActivityStatusRow'
import { handleExternalLinkClick } from '@/components/external-link/ExternalLinkConfirm'
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  CalendarClock,
  Check,
  ChevronDown,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  Clock,
  ExternalLink,
  FileText,
  GitPullRequest,
  Globe,
  HelpCircle,
  Link2,
  MessageSquare,
  Plus,
  User
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ImageGalleryLightbox } from '@/components/ui/image-gallery-lightbox'
import {
  BAND_FOCUS_CLASS,
  FOCUS_RING_CLASS,
  INNER_FIELD_FOCUS_CLASS,
  PANEL_FIELD_CLASS,
  SIDEBAR_SCROLL_CLASS
} from '@/components/ui/panel-styles'
import { Spinner } from '@/components/ui/spinner'
import { useMediaObjectUrlState } from '@/hooks/use-media-object-url'
import type { BotHomeItemTaskSession } from '@/lib/bot-home-threads'
import { type BotItemAttachmentView, parseBotItemAttachments } from '@/lib/bot-item-attachments'
import type {
  BotApprovalOriginLink,
  BotGroupOriginLink,
  BotMailThreadOriginLink
} from '@/lib/bot-item-origin-links'
import type { BotItemStatus } from '@/lib/bot-items-api'
import type { BotMail } from '@/lib/bot-mail-api'
import { renderChatMarkdown } from '@/lib/chat-markdown'
import { openFilePathFromTerminal } from '@/lib/file-path-links'
import { downloadImage } from '@/lib/image-download'
import { cn } from '@/lib/utils'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import {
  type BotHomeEvent,
  type BotHomeItem,
  type BotNameLookup,
  buildBotNameLookup,
  formatItemDateTime,
  formatSnoozedUntil,
  formatSystemEventSentence,
  getSnoozePresets,
  handoffToBotLabel,
  itemStatusMeta,
  mergeBotNameLookups,
  parsePrBadgeLabel,
  resolveBotMentions,
  resolveBotName,
  resolveEventAuthor,
  statusEventTarget
} from './bot-home-types'

const LONG_COMMENT_CHAR_THRESHOLD = 260
const LONG_COMMENT_LINE_THRESHOLD = 6

const LINK_CAPSULE_CLASS =
  'inline-flex max-w-full items-center gap-1.5 rounded-md border-[0.5px] border-border bg-card px-2 py-1 text-left text-xs leading-4 text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.05] hover:text-foreground'

const OPEN_STATUS_CHOICES: readonly { status: BotItemStatus; label: string }[] = [
  { status: 'in_progress', label: '进行中' },
  { status: 'planned', label: '已计划' },
  { status: 'waiting', label: '等待中' },
  { status: 'needs_you', label: '需你介入' }
]

const CLOSED_STATUS_CHOICES: readonly { status: BotItemStatus; label: string }[] = [
  { status: 'done', label: '已完成' },
  { status: 'cancelled', label: '已取消' }
]

export interface HomeItemDetailViewProps {
  item: BotHomeItem
  botNames: BotNameLookup
  busy?: boolean
  readOnly?: boolean
  readOnlyReason?: string
  onBack: () => void
  onAnswer?: (item: BotHomeItem, input: { answer?: string; optionIndex?: number }) => void
  onComment?: (item: BotHomeItem, body: string) => void
  onDone?: (item: BotHomeItem) => void
  onSnooze?: (item: BotHomeItem, snoozedUntil: number) => void
  onCancel?: (item: BotHomeItem, note?: string) => void
  onSetStatus?: (item: BotHomeItem, status: BotItemStatus, note?: string) => void
  onOpenMailThread?: (mail: BotMail) => void
  onOpenTaskSession?: (sessionId: string) => void
  onOpenGroupSource?: (item: BotHomeItem, link: BotGroupOriginLink) => void
  onOpenMailSource?: (item: BotHomeItem, link: BotMailThreadOriginLink) => void
  onOpenApprovalSource?: (item: BotHomeItem, link: BotApprovalOriginLink) => void
}

function StatusGlyph({
  status,
  size = 13,
  spinInProgress = true
}: {
  status: string | undefined
  size?: number
  spinInProgress?: boolean
}): React.JSX.Element {
  switch (status) {
    case 'done':
      return <CircleCheck size={size} aria-hidden="true" className="shrink-0 text-success" />
    case 'cancelled':
      return (
        <CircleMinus size={size} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      )
    case 'waiting':
      return <Clock size={size} aria-hidden="true" className="shrink-0 text-muted-foreground" />
    case 'snoozed':
      return (
        <CalendarClock size={size} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      )
    case 'needs_you':
      return <AlertCircle size={size} aria-hidden="true" className="shrink-0 text-warning" />
    case 'in_progress':
      return spinInProgress ? (
        <ActivityStatusMark status="running" size={size <= 12 ? 12 : 13} className="shrink-0" />
      ) : (
        <CircleDot
          size={size}
          aria-hidden="true"
          className={cn('shrink-0', RUNNING_STATUS_COLOR_CLASS)}
        />
      )
    default:
      return (
        <CircleDashed size={size} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      )
  }
}

function statusPillToneClass(status: string | undefined): string {
  switch (status) {
    case 'done':
      return 'text-success'
    case 'needs_you':
      return 'text-warning'
    case 'in_progress':
      return RUNNING_STATUS_TEXT_CLASS
    default:
      return 'text-secondary-foreground'
  }
}

function DetailAttachmentChip({
  item,
  attachment,
  testIdPrefix = 'bot-home-item'
}: {
  item: BotHomeItem
  attachment: BotItemAttachmentView
  testIdPrefix?: string
}): React.JSX.Element {
  const localImagePath = attachment.kind === 'image' && attachment.path ? attachment.path : null
  const media = useMediaObjectUrlState(localImagePath)
  const remoteImageUrl =
    attachment.kind === 'image' &&
    attachment.url &&
    /^(?:https?:|data:|blob:)/i.test(attachment.url)
      ? attachment.url
      : null
  const imageSrc =
    localImagePath !== null ? (media.status === 'ready' ? media.url : null) : remoteImageUrl
  const [opener, setOpener] = useState<HTMLElement | null>(null)
  const [expanded, setExpanded] = useState(false)

  if (attachment.kind === 'link' && attachment.url) {
    const prBadge = parsePrBadgeLabel(attachment.url, attachment.label)
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noreferrer"
        data-testid={`${testIdPrefix}-link-${item.id}-${attachment.index}`}
        className={cn(LINK_CAPSULE_CLASS, FOCUS_RING_CLASS)}
      >
        {prBadge ? (
          <GitPullRequest size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        ) : (
          <Globe size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        )}
        <span className="truncate font-medium">{prBadge ?? attachment.label}</span>
      </a>
    )
  }

  if (attachment.kind === 'image') {
    return (
      <>
        <button
          type="button"
          data-testid={`${testIdPrefix}-attachment-${item.id}-${attachment.index}`}
          aria-label={`预览图片 ${attachment.label}`}
          onClick={(event) => {
            if (imageSrc) setOpener(event.currentTarget)
            else setExpanded((current) => !current)
          }}
          className={cn(LINK_CAPSULE_CLASS, 'p-1 pr-2', FOCUS_RING_CLASS)}
        >
          {imageSrc ? (
            <img
              src={imageSrc}
              alt={attachment.label}
              className="size-6 shrink-0 rounded-sm object-cover"
            />
          ) : (
            <span className="flex size-6 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
              <FileText size={12} aria-hidden="true" />
            </span>
          )}
          <span className="min-w-0 truncate">{attachment.label}</span>
        </button>
        {imageSrc ? (
          <ImageGalleryLightbox
            images={[{ src: imageSrc, alt: attachment.label, fileName: attachment.label }]}
            openIndex={opener ? 0 : null}
            opener={opener}
            onClose={() => setOpener(null)}
            onDownload={() => {
              const source = attachment.path
                ? ({ from: 'path', path: attachment.path } as const)
                : ({ from: 'url', url: attachment.url ?? imageSrc } as const)
              void downloadImage(source, attachment.label).catch(() => {
                toast.error('无法保存图片')
              })
            }}
          />
        ) : expanded ? (
          <p
            data-testid={`${testIdPrefix}-attachment-preview-${item.id}-${attachment.index}`}
            className="w-full break-all text-2xs text-muted-foreground"
          >
            {attachment.path ?? attachment.url ?? attachment.label}
          </p>
        ) : null}
      </>
    )
  }

  return (
    <button
      type="button"
      data-testid={`${testIdPrefix}-attachment-${item.id}-${attachment.index}`}
      aria-label={`预览附件 ${attachment.label}`}
      onClick={() => {
        const path = attachment.path ?? attachment.url
        if (!path) return
        setExpanded((current) => !current)
        if (!attachment.path) return
        void openFilePathFromTerminal(attachment.path, {
          cwd: item.worktreePath ?? undefined
        })
          .then((result) => {
            if (!result.ok) setExpanded(true)
          })
          .catch(() => setExpanded(true))
      }}
      className={cn(LINK_CAPSULE_CLASS, FOCUS_RING_CLASS)}
    >
      <FileText size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{attachment.label}</span>
      {expanded ? (
        <span
          className="block w-full truncate text-2xs text-muted-foreground"
          title={attachment.path ?? attachment.url ?? undefined}
        >
          {attachment.path ?? attachment.url ?? attachment.label}
        </span>
      ) : null}
    </button>
  )
}

function isLongComment(body: string): boolean {
  if (body.length > LONG_COMMENT_CHAR_THRESHOLD) return true
  const lines = body.split('\n')
  return lines.length > LONG_COMMENT_LINE_THRESHOLD
}

function CommentCard({
  item,
  event,
  botNames
}: {
  item: BotHomeItem
  event: BotHomeEvent
  botNames: BotNameLookup
}): React.JSX.Element {
  const bots = useBotWorkspaceStore((state) => state.bots)
  const author = useMemo(
    () => resolveEventAuthor(event, botNames, item.botSlug),
    [event, botNames, item.botSlug]
  )
  const authorBot = useMemo(
    () => (author.botSlug ? bots.find((entry) => entry.slug === author.botSlug) : undefined),
    [bots, author.botSlug]
  )
  const stamp = useMemo(() => formatItemDateTime(event.createdAt), [event.createdAt])
  const renderedHtml = useMemo(
    () => renderChatMarkdown(resolveBotMentions(event.body, botNames)),
    [event.body, botNames]
  )
  const collapsible = useMemo(() => isLongComment(event.body), [event.body])
  const [expanded, setExpanded] = useState(false)
  const { attachments, externalLinks } = useMemo(
    () => parseBotItemAttachments(undefined, event.attachments),
    [event.attachments]
  )

  return (
    <article
      data-testid={`bot-home-item-event-${item.id}-${event.id}`}
      data-kind={event.kind}
      data-author={event.authorKind}
      className="flex flex-col overflow-hidden rounded-lg border-[0.5px] border-border bg-card shadow-control"
    >
      <header className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
        {author.isOwner ? (
          <span
            aria-hidden="true"
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground/[0.08] text-foreground"
          >
            <User size={12} />
          </span>
        ) : (
          <BotAvatar
            avatar={authorBot?.avatar}
            seed={author.botSlug ?? item.botSlug ?? 'bot'}
            size="sm"
          />
        )}
        <span className="min-w-0 truncate text-xs font-medium text-foreground">{author.name}</span>
        {stamp.label ? (
          <time
            dateTime={stamp.iso || undefined}
            title={stamp.full || undefined}
            className="ml-auto shrink-0 text-2xs tabular-nums text-muted-foreground"
          >
            {stamp.label}
          </time>
        ) : null}
      </header>

      <div className="relative px-3 pb-2.5">
        <div
          data-testid={`bot-home-item-event-body-${item.id}-${event.id}`}
          data-collapsed={collapsible && !expanded ? 'true' : undefined}
          className={cn('relative', collapsible && !expanded && 'max-h-[168px] overflow-hidden')}
        >
          {/* biome-ignore lint/a11y/noStaticElementInteractions: link clicks are delegated from DOMPurify-sanitized HTML */}
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation fires native click on focused anchor */}
          <div
            className="chat-prose text-xs leading-relaxed text-foreground/95 [overflow-wrap:anywhere] [&_p:first-child]:mt-0 [&_p:last-child]:mb-0"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is sanitized by DOMPurify in renderChatMarkdown
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
            data-external-link-scope=""
            onClick={handleExternalLinkClick}
            onAuxClick={handleExternalLinkClick}
          />
          {collapsible && !expanded ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-card via-card/85 to-transparent"
            />
          ) : null}
        </div>

        {collapsible ? (
          <button
            type="button"
            data-testid={`bot-home-comment-toggle-${event.id}`}
            onClick={() => setExpanded((current) => !current)}
            className={cn(
              'mt-1.5 inline-flex items-center rounded-sm text-xs font-medium text-foreground transition-colors duration-150 ease-out hover:text-primary',
              FOCUS_RING_CLASS
            )}
          >
            {expanded ? '收起' : '展开'}
          </button>
        ) : null}

        {attachments.length > 0 || externalLinks.length > 0 ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t-[0.5px] border-border/60 pt-2">
            {attachments.map((attachment) => (
              <DetailAttachmentChip
                key={attachment.key}
                item={item}
                attachment={attachment}
                testIdPrefix={`bot-home-event-${event.id}`}
              />
            ))}
            {externalLinks.map((link) => (
              <a
                key={`event-link-${link.index}`}
                href={link.url}
                target="_blank"
                rel="noreferrer"
                className={cn(LINK_CAPSULE_CLASS, FOCUS_RING_CLASS)}
              >
                <ExternalLink
                  size={11}
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground"
                />
                <span className="truncate">{link.label}</span>
              </a>
            ))}
          </div>
        ) : null}
      </div>
    </article>
  )
}

function SystemEventGlyph({ event }: { event: BotHomeEvent }): React.JSX.Element {
  if (event.kind === 'created') {
    return <Plus size={12} aria-hidden="true" className="text-muted-foreground" />
  }
  if (event.kind === 'linked') {
    return <Link2 size={12} aria-hidden="true" className="text-muted-foreground" />
  }
  if (event.kind === 'status') {
    const target = statusEventTarget(event.body)
    return <StatusGlyph status={target ?? undefined} size={12} spinInProgress={false} />
  }
  if (event.kind === 'ask') {
    return <HelpCircle size={12} aria-hidden="true" className="text-warning" />
  }
  if (event.kind === 'answer') {
    return <CircleCheck size={12} aria-hidden="true" className="text-success" />
  }
  return <CircleDot size={12} aria-hidden="true" className="text-muted-foreground" />
}

function SystemEventRow({
  item,
  event,
  botNames,
  showConnector
}: {
  item: BotHomeItem
  event: BotHomeEvent
  botNames: BotNameLookup
  showConnector: boolean
}): React.JSX.Element {
  const author = useMemo(
    () => resolveEventAuthor(event, botNames, item.botSlug),
    [event, botNames, item.botSlug]
  )
  const stamp = useMemo(() => formatItemDateTime(event.createdAt), [event.createdAt])
  const sentence = useMemo(
    () => resolveBotMentions(formatSystemEventSentence(event), botNames),
    [event, botNames]
  )

  return (
    <li
      data-testid={`bot-home-item-event-${item.id}-${event.id}`}
      data-kind={event.kind}
      data-author={event.authorKind}
      className="relative flex items-start gap-2.5 py-1"
    >
      <div className="relative flex w-4 shrink-0 flex-col items-center pt-0.5">
        <span className="relative z-10 inline-flex size-4 items-center justify-center rounded-full bg-background">
          <SystemEventGlyph event={event} />
        </span>
        {showConnector ? (
          <span aria-hidden="true" className="absolute top-4 -bottom-3 w-px bg-border/80" />
        ) : null}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p
          data-testid={`bot-home-item-event-body-${item.id}-${event.id}`}
          className="text-xs leading-relaxed text-secondary-foreground break-words"
        >
          <span className="font-medium text-foreground">{author.name}</span> <span>{sentence}</span>
        </p>
        {stamp.label ? (
          <time
            dateTime={stamp.iso || undefined}
            title={stamp.full || undefined}
            className="text-2xs tabular-nums text-muted-foreground"
          >
            {stamp.label}
          </time>
        ) : null}
      </div>
    </li>
  )
}

export function HomeItemDetailView({
  item,
  botNames,
  busy = false,
  readOnly = false,
  readOnlyReason,
  onBack,
  onAnswer,
  onComment,
  onDone,
  onSnooze,
  onCancel,
  onSetStatus,
  onOpenTaskSession
}: HomeItemDetailViewProps): React.JSX.Element {
  const storeBots = useBotWorkspaceStore((state) => state.bots)
  const resolvedBotNames = useMemo(
    () => mergeBotNameLookups(botNames, buildBotNameLookup(storeBots)),
    [storeBots, botNames]
  )
  const [commentDraft, setCommentDraft] = useState('')
  const [askDraft, setAskDraft] = useState('')
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const [reasonPrompt, setReasonPrompt] = useState<{
    status: 'waiting' | 'cancelled'
    value: string
  } | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const reasonInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    void item.id
    setReasonPrompt(null)
    setAskDraft('')
  }, [item.id])

  const reasonPromptStatus = reasonPrompt?.status
  useEffect(() => {
    if (reasonPromptStatus) {
      reasonInputRef.current?.focus()
    }
  }, [reasonPromptStatus])

  const statusMeta = itemStatusMeta(item.status)
  const handoffLabel = handoffToBotLabel(resolvedBotNames, item.handoffToBotSlug)
  const createdStamp = useMemo(() => formatItemDateTime(item.createdAt), [item.createdAt])
  const snoozedDue = useMemo(
    () => (item.status === 'snoozed' ? formatSnoozedUntil(item.snoozedUntil) : ''),
    [item.status, item.snoozedUntil]
  )
  const snoozePresets = useMemo(() => (statusMenuOpen ? getSnoozePresets() : []), [statusMenuOpen])

  const linkedSessions = useMemo<readonly BotHomeItemTaskSession[]>(() => {
    const out: BotHomeItemTaskSession[] = []
    const seen = new Set<string>()
    if (item.sessionId?.trim()) {
      const id = item.sessionId.trim()
      seen.add(id)
      const matchingTask = (item.taskSessions ?? []).find((entry) => entry.id === id)
      out.push({
        id,
        title: item.sessionTitle?.trim() || matchingTask?.title?.trim() || null,
        status: matchingTask?.status ?? null,
        lastActivityAt: matchingTask?.lastActivityAt ?? null
      })
    }
    for (const session of item.taskSessions ?? []) {
      if (!session.id || seen.has(session.id)) continue
      seen.add(session.id)
      out.push(session)
    }
    if (item.taskSessionId?.trim() && !seen.has(item.taskSessionId.trim())) {
      out.push({
        id: item.taskSessionId.trim(),
        title: item.sessionTitle?.trim() || null,
        status: null,
        lastActivityAt: null
      })
    }
    return out
  }, [item.sessionId, item.sessionTitle, item.taskSessions, item.taskSessionId])

  const sortedEvents = useMemo(
    () =>
      [...(item.events ?? [])].sort(
        (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)
      ),
    [item.events]
  )
  const hasExplicitCreated = sortedEvents.some((event) => event.kind === 'created')
  const ownerBotName = useMemo(
    () => resolveBotName(resolvedBotNames, item.botSlug) || 'Bot',
    [resolvedBotNames, item.botSlug]
  )

  const hasMetaBlock =
    linkedSessions.length > 0 ||
    Boolean(snoozedDue) ||
    Boolean(item.doneMeans?.trim()) ||
    Boolean(item.description?.trim()) ||
    Boolean(item.waitingNote?.trim()) ||
    Boolean(item.cancelReason?.trim())

  const applyStatusChoice = useCallback(
    (nextStatus: BotItemStatus) => {
      if (busy || nextStatus === item.status) return
      if (nextStatus === 'waiting') {
        setReasonPrompt({ status: 'waiting', value: item.waitingNote ?? '' })
        return
      }
      if (nextStatus === 'cancelled') {
        setReasonPrompt({ status: 'cancelled', value: item.cancelReason ?? '' })
        return
      }
      setReasonPrompt(null)
      if (nextStatus === 'done' && !onSetStatus && onDone) {
        onDone(item)
        return
      }
      onSetStatus?.(item, nextStatus)
    },
    [busy, item, onDone, onSetStatus]
  )

  const confirmReasonStatus = useCallback(() => {
    if (!reasonPrompt || busy) return
    const trimmed = reasonPrompt.value.trim()
    const targetStatus = reasonPrompt.status
    setReasonPrompt(null)
    if (targetStatus === 'cancelled') {
      if (onSetStatus) {
        onSetStatus(item, 'cancelled', trimmed || undefined)
      } else {
        onCancel?.(item, trimmed || undefined)
      }
      return
    }
    onSetStatus?.(item, 'waiting', trimmed || undefined)
  }, [busy, item, onCancel, onSetStatus, reasonPrompt])

  const submitComment = useCallback(() => {
    const trimmed = commentDraft.trim()
    if (!trimmed || busy || !onComment) return
    onComment(item, trimmed)
    setCommentDraft('')
    if (composerRef.current) {
      composerRef.current.style.height = 'auto'
    }
  }, [busy, commentDraft, item, onComment])

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    submitComment()
  }

  const ask = item.status === 'needs_you' ? (item.pendingAsk ?? null) : null
  const writeDisabled = Boolean(busy || readOnly)
  const canChangeStatus = Boolean(onSetStatus || onDone || onCancel || onSnooze)

  return (
    <div
      data-testid="bot-home-item-detail"
      data-item-id={item.id}
      className="flex h-full min-h-0 flex-col bg-background animate-panel-forward motion-reduce:animate-none"
    >
      {/* Top breadcrumb */}
      <div className="flex h-9 shrink-0 items-center border-b-[0.5px] border-border px-2.5">
        <button
          type="button"
          data-testid="bot-home-detail-back"
          onClick={onBack}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04] hover:text-foreground',
            FOCUS_RING_CLASS
          )}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          <span>事项</span>
        </button>
      </div>

      {/* Scrollable detail body */}
      <div
        className={cn(
          SIDEBAR_SCROLL_CLASS,
          'flex min-h-0 flex-1 flex-col divide-y-[0.5px] divide-border overflow-y-auto overflow-x-hidden'
        )}
      >
        {/* 1. Minimal Header section */}
        <section className="flex flex-col gap-2.5 px-3.5 pt-3.5 pb-3">
          <h3 className="text-sm font-semibold leading-snug tracking-[-0.01em] text-foreground break-words">
            {item.number != null ? (
              <span
                data-testid="bot-home-detail-number"
                className="mr-1.5 font-mono font-medium tabular-nums text-muted-foreground"
              >
                #{item.number}
              </span>
            ) : null}
            <span>{item.title}</span>
          </h3>

          {/* Status pill dropdown + creation timestamp */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            {canChangeStatus ? (
              <DropdownMenu open={statusMenuOpen} onOpenChange={setStatusMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={writeDisabled}
                    title={readOnlyReason}
                    data-testid="bot-home-detail-status-trigger"
                    aria-label={`当前状态：${statusMeta.label}，点击切换`}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs font-medium transition-colors duration-150 ease-out hover:bg-foreground/[0.05] disabled:opacity-60',
                      statusPillToneClass(item.status),
                      FOCUS_RING_CLASS
                    )}
                  >
                    <StatusGlyph status={item.status} size={13} />
                    <span>{statusMeta.label}</span>
                    <ChevronDown size={12} aria-hidden="true" className="text-muted-foreground" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  data-testid={`bot-home-item-status-switch-${item.id}`}
                  className="min-w-40"
                >
                  {OPEN_STATUS_CHOICES.map((choice) => {
                    const active = item.status === choice.status
                    return (
                      <DropdownMenuItem
                        key={choice.status}
                        disabled={busy || active}
                        data-testid={`bot-home-item-status-${item.id}-${choice.status}`}
                        data-status={choice.status}
                        onSelect={() => applyStatusChoice(choice.status)}
                        className="flex items-center gap-2 text-xs"
                      >
                        <StatusGlyph status={choice.status} size={13} />
                        <span className="flex-1">{choice.label}</span>
                        {active ? (
                          <Check size={12} aria-hidden="true" className="text-muted-foreground" />
                        ) : null}
                      </DropdownMenuItem>
                    )
                  })}
                  {onSnooze ? (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger
                        disabled={busy}
                        data-testid={`bot-home-item-status-${item.id}-snoozed`}
                        className="flex items-center gap-2 text-xs"
                      >
                        <StatusGlyph status="snoozed" size={13} />
                        <span className="flex-1">暂缓</span>
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent
                        data-testid={`bot-home-item-detail-snooze-menu-${item.id}`}
                        className="w-48"
                      >
                        {snoozePresets.map((preset) => (
                          <DropdownMenuItem
                            key={preset.id}
                            disabled={busy}
                            data-testid={`bot-home-item-detail-snooze-${item.id}-${preset.id}`}
                            onSelect={() => {
                              setReasonPrompt(null)
                              onSnooze(item, preset.until)
                            }}
                            className="flex items-center justify-between text-xs"
                          >
                            <span>{preset.label}</span>
                            <span className="ml-3 text-2xs tabular-nums text-muted-foreground">
                              {preset.hint}
                            </span>
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : null}
                  <DropdownMenuSeparator />
                  {CLOSED_STATUS_CHOICES.map((choice) => {
                    const active = item.status === choice.status
                    return (
                      <DropdownMenuItem
                        key={choice.status}
                        disabled={busy || active}
                        data-testid={`bot-home-item-status-${item.id}-${choice.status}`}
                        data-status={choice.status}
                        onSelect={() => applyStatusChoice(choice.status)}
                        className="flex items-center gap-2 text-xs"
                      >
                        <StatusGlyph status={choice.status} size={13} />
                        <span className="flex-1">{choice.label}</span>
                        {active ? (
                          <Check size={12} aria-hidden="true" className="text-muted-foreground" />
                        ) : null}
                      </DropdownMenuItem>
                    )
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 text-xs font-medium',
                  statusPillToneClass(item.status)
                )}
              >
                <StatusGlyph status={item.status} size={13} />
                <span>{statusMeta.label}</span>
              </span>
            )}

            {handoffLabel ? (
              <span
                data-testid={`bot-home-item-handoff-${item.id}`}
                className="text-xs font-medium text-primary"
              >
                {handoffLabel}
              </span>
            ) : null}

            {createdStamp.label ? (
              <time
                dateTime={createdStamp.iso || undefined}
                title={createdStamp.full || undefined}
                className="text-xs tabular-nums text-muted-foreground"
              >
                {createdStamp.label}
              </time>
            ) : null}
          </div>

          {/* Inline reason prompt when switching to waiting / cancelled */}
          {reasonPrompt ? (
            <form
              data-testid="bot-home-status-reason-form"
              className="flex flex-col gap-2 rounded-lg border-[0.5px] border-border bg-card p-2.5"
              onSubmit={(event) => {
                event.preventDefault()
                confirmReasonStatus()
              }}
            >
              <label
                htmlFor={`status-reason-${item.id}`}
                className="text-2xs font-medium text-muted-foreground"
              >
                {reasonPrompt.status === 'waiting'
                  ? '填写等待原因（可选）'
                  : '填写取消原因（可选）'}
              </label>
              <input
                ref={reasonInputRef}
                id={`status-reason-${item.id}`}
                value={reasonPrompt.value}
                onChange={(event) =>
                  setReasonPrompt((current) =>
                    current ? { ...current, value: event.target.value } : null
                  )
                }
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setReasonPrompt(null)
                  }
                }}
                placeholder={
                  reasonPrompt.status === 'waiting'
                    ? '例如：等待 CI 或协作者回复…'
                    : '例如：需求变更，不再需要…'
                }
                className={cn(PANEL_FIELD_CLASS, 'h-7 w-full px-2.5')}
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setReasonPrompt(null)}
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  size="xs"
                  variant={reasonPrompt.status === 'cancelled' ? 'destructive' : 'default'}
                  disabled={busy}
                >
                  {reasonPrompt.status === 'waiting' ? '设为等待中' : '确认取消'}
                </Button>
              </div>
            </form>
          ) : null}
        </section>

        {/* 2. Metadata section */}
        {hasMetaBlock ? (
          <section
            data-testid="bot-home-detail-meta"
            className="grid grid-cols-[56px_minmax(0,1fr)] items-start gap-x-2.5 gap-y-2.5 px-3.5 py-3 text-xs"
          >
            {linkedSessions.length > 0 ? (
              <>
                <span className="pt-0.5 text-muted-foreground">聊天</span>
                <div className="flex min-w-0 flex-col gap-1">
                  {linkedSessions.map((session, index) => (
                    <button
                      key={session.id}
                      type="button"
                      data-testid={
                        index === 0
                          ? `bot-home-task-session-${item.id}`
                          : `bot-home-task-session-${item.id}-${session.id}`
                      }
                      data-session-id={session.id}
                      title={session.title ?? session.id}
                      onClick={() => onOpenTaskSession?.(session.id)}
                      className={cn(
                        'group flex w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.05]',
                        FOCUS_RING_CLASS
                      )}
                    >
                      <MessageSquare
                        size={12}
                        aria-hidden="true"
                        className="shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {session.title?.trim() || (index === 0 ? '关联会话' : `会话 ${index + 1}`)}
                      </span>
                      <ExternalLink
                        size={11}
                        aria-hidden="true"
                        className="shrink-0 text-muted-foreground opacity-70 transition-opacity group-hover:opacity-100"
                      />
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            {snoozedDue ? (
              <>
                <span className="text-muted-foreground">暂缓至</span>
                <p
                  data-testid="bot-home-detail-snoozed-until"
                  className="min-w-0 tabular-nums leading-relaxed text-secondary-foreground"
                >
                  {snoozedDue}
                </p>
              </>
            ) : null}

            {item.doneMeans?.trim() ? (
              <>
                <span className="text-muted-foreground">完成标准</span>
                <p className="min-w-0 whitespace-pre-wrap break-words leading-relaxed text-foreground/95">
                  {item.doneMeans}
                </p>
              </>
            ) : null}

            {item.description?.trim() ? (
              <>
                <span className="text-muted-foreground">描述</span>
                <p className="min-w-0 whitespace-pre-wrap break-words leading-relaxed text-secondary-foreground">
                  {item.description}
                </p>
              </>
            ) : null}

            {item.waitingNote?.trim() ? (
              <>
                <span className="text-muted-foreground">等待说明</span>
                <p className="min-w-0 whitespace-pre-wrap break-words leading-relaxed text-secondary-foreground">
                  {item.waitingNote}
                </p>
              </>
            ) : null}

            {item.cancelReason?.trim() ? (
              <>
                <span className="text-muted-foreground">取消原因</span>
                <p className="min-w-0 whitespace-pre-wrap break-words leading-relaxed text-secondary-foreground">
                  {item.cancelReason}
                </p>
              </>
            ) : null}
          </section>
        ) : null}

        {/* 3. Activity timeline */}
        <section aria-label="活动" className="flex flex-col gap-2.5 px-3.5 py-3">
          <h4 className="text-xs font-medium text-muted-foreground">活动</h4>

          <ol
            data-testid={`bot-home-item-timeline-${item.id}`}
            aria-label="活动时间线"
            className="flex flex-col gap-2.5"
          >
            {/* Fallback created light row when backend did not emit an explicit created event */}
            {!hasExplicitCreated && createdStamp.label ? (
              <li className="relative flex items-start gap-2.5 py-1">
                <div className="relative flex w-4 shrink-0 flex-col items-center pt-0.5">
                  <span className="relative z-10 inline-flex size-4 items-center justify-center rounded-full bg-background">
                    <Plus size={12} aria-hidden="true" className="text-muted-foreground" />
                  </span>
                  {sortedEvents.length > 0 ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-4 -bottom-3 w-px bg-border/80"
                    />
                  ) : null}
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <p className="text-xs leading-relaxed text-secondary-foreground">
                    <span className="font-medium text-foreground">{ownerBotName}</span>{' '}
                    <span>添加了此事项</span>
                  </p>
                  <time
                    dateTime={createdStamp.iso || undefined}
                    title={createdStamp.full || undefined}
                    className="text-2xs tabular-nums text-muted-foreground"
                  >
                    {createdStamp.label}
                  </time>
                </div>
              </li>
            ) : null}

            {sortedEvents.map((event, index) => {
              const nextEvent = sortedEvents[index + 1]
              const showConnector = Boolean(nextEvent && nextEvent.kind !== 'comment')
              if (event.kind === 'comment') {
                return (
                  <li key={event.id}>
                    <CommentCard item={item} event={event} botNames={resolvedBotNames} />
                  </li>
                )
              }
              return (
                <SystemEventRow
                  key={event.id}
                  item={item}
                  event={event}
                  botNames={resolvedBotNames}
                  showConnector={showConnector}
                />
              )
            })}
          </ol>

          {/* Embedded needs_you structured ask card */}
          {ask ? (
            <div
              data-testid={`bot-home-detail-ask-${item.id}`}
              className="relative mt-1 flex flex-col gap-2.5 overflow-hidden rounded-lg border-[0.5px] border-warning/30 bg-warning/[0.05] p-3 before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-warning"
            >
              <div className="flex items-center gap-1.5 text-2xs font-medium text-warning">
                <ActivityStatusMark status="needs_attention" size={8} />
                <span>需要你介入</span>
              </div>
              <p className="text-xs font-medium leading-relaxed text-foreground">{ask.question}</p>

              {ask.options?.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {ask.options.map((option, index) => (
                    <Button
                      key={`${item.id}-detail-option-${index}`}
                      size="xs"
                      variant={index === ask.recommended ? 'default' : 'secondary'}
                      disabled={writeDisabled}
                      title={readOnlyReason}
                      onClick={() => onAnswer?.(item, { optionIndex: index })}
                    >
                      {option}
                    </Button>
                  ))}
                </div>
              ) : null}

              {onAnswer ? (
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault()
                    if (writeDisabled) return
                    const answer = askDraft.trim()
                    if (!answer) return
                    onAnswer(item, { answer })
                    setAskDraft('')
                  }}
                >
                  <input
                    aria-label={`回复 ${item.title}`}
                    placeholder={readOnly && readOnlyReason ? readOnlyReason : '输入自定义回复…'}
                    title={readOnlyReason}
                    disabled={writeDisabled}
                    value={askDraft}
                    onChange={(event) => setAskDraft(event.target.value)}
                    className={cn(
                      PANEL_FIELD_CLASS,
                      'h-7 min-w-0 flex-1 px-2.5 disabled:opacity-60'
                    )}
                  />
                  <Button
                    size="xs"
                    variant="secondary"
                    type="submit"
                    disabled={writeDisabled || !askDraft.trim()}
                    title={readOnlyReason}
                  >
                    回复
                  </Button>
                </form>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>

      {/* 4. Pinned bottom comment bar */}
      {onComment ? (
        <div
          data-testid="bot-home-detail-composer"
          className="shrink-0 border-t-[0.5px] border-border bg-background px-3 py-2.5"
        >
          <div
            className={cn(
              'flex items-end gap-2 rounded-xl border border-field-border bg-card px-3 py-2 transition-colors duration-150',
              BAND_FOCUS_CLASS
            )}
          >
            <textarea
              ref={composerRef}
              rows={1}
              aria-label="添加评论"
              placeholder={readOnly && readOnlyReason ? readOnlyReason : '添加评论…'}
              title={readOnlyReason}
              value={commentDraft}
              disabled={writeDisabled}
              onChange={(event) => {
                setCommentDraft(event.target.value)
                const el = event.currentTarget
                el.style.height = 'auto'
                el.style.height = `${Math.min(el.scrollHeight, 112)}px`
              }}
              onKeyDown={handleComposerKeyDown}
              className={cn(
                'max-h-28 min-h-[20px] min-w-0 flex-1 resize-none bg-transparent text-xs leading-5 text-foreground placeholder:text-muted-foreground pointer-coarse:text-base disabled:opacity-60',
                INNER_FIELD_FOCUS_CLASS
              )}
            />
            <button
              type="button"
              aria-label="发送评论"
              data-testid="bot-home-detail-send-comment"
              disabled={writeDisabled || !commentDraft.trim()}
              title={readOnlyReason}
              onClick={submitComment}
              className={cn(
                'inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ease-out disabled:cursor-not-allowed',
                FOCUS_RING_CLASS,
                commentDraft.trim() && !writeDisabled
                  ? 'bg-foreground text-background hover:opacity-90'
                  : 'bg-muted text-muted-foreground opacity-60'
              )}
            >
              {busy ? <Spinner size={12} decorative /> : <ArrowUp size={13} aria-hidden="true" />}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
