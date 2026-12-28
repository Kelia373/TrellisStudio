/**
 * Attachments, external links, task session links, peer mail links and origin
 * backlinks rendered inside an expanded Bot Home item.
 */

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { BotItemSourceLinks } from '@/components/bots/BotItemSourceLinks'
import { ExternalLink, FileText, Link2, MessageSquare } from '@/components/icons'
import { ImageGalleryLightbox } from '@/components/ui/image-gallery-lightbox'
import { useMediaObjectUrlState } from '@/hooks/use-media-object-url'
import type { BotHomeItemTaskSession } from '@/lib/bot-home-threads'
import { type BotItemAttachmentView, parseBotItemAttachments } from '@/lib/bot-item-attachments'
import {
  type BotApprovalOriginLink,
  type BotGroupOriginLink,
  type BotMailThreadOriginLink,
  parseBotItemOriginLinks
} from '@/lib/bot-item-origin-links'
import type { BotMail } from '@/lib/bot-mail-api'
import { openFilePathFromTerminal } from '@/lib/file-path-links'
import { downloadImage } from '@/lib/image-download'
import { cn } from '@/lib/utils'
import {
  type BotHomeItem,
  type BotNameLookup,
  mailTypeClass,
  mailTypeLabel,
  resolveBotName
} from './bot-home-types'

export function MailTypeBadge({ type }: { type: string }): React.JSX.Element {
  return (
    <span
      data-testid={`bot-home-mail-type-${type}`}
      data-msg-type={type}
      className={cn(
        'inline-flex shrink-0 items-center rounded-sm px-1.5 py-0.5 text-[10px] font-medium leading-none',
        mailTypeClass(type)
      )}
    >
      {mailTypeLabel(type)}
    </span>
  )
}

function ItemAttachmentTile({
  item,
  attachment
}: {
  item: BotHomeItem
  attachment: BotItemAttachmentView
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
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noreferrer"
        data-testid={`bot-home-item-link-${item.id}-${attachment.index}`}
        className="inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/[0.04] px-2 py-1 text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
      >
        <ExternalLink size={11} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        <span className="truncate">{attachment.label}</span>
      </a>
    )
  }

  if (attachment.kind === 'image') {
    return (
      <>
        <button
          type="button"
          data-testid={`bot-home-item-attachment-${item.id}-${attachment.index}`}
          aria-label={`预览图片 ${attachment.label}`}
          onClick={(event) => {
            if (imageSrc) setOpener(event.currentTarget)
            else setExpanded((current) => !current)
          }}
          className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-foreground/[0.04] p-1 pr-2 text-left text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
        >
          {imageSrc ? (
            <img
              src={imageSrc}
              alt={attachment.label}
              className="size-8 shrink-0 rounded-sm object-cover"
            />
          ) : (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground">
              <FileText size={13} aria-hidden="true" />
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
            data-testid={`bot-home-item-attachment-preview-${item.id}-${attachment.index}`}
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
      data-testid={`bot-home-item-attachment-${item.id}-${attachment.index}`}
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
      className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-foreground/[0.04] px-2 py-1 text-left text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
    >
      <FileText size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{attachment.label}</span>
      {expanded ? (
        <span
          className="block w-full truncate text-muted-foreground"
          title={attachment.path ?? attachment.url ?? undefined}
        >
          路径：{attachment.path ?? attachment.url ?? attachment.label}
        </span>
      ) : null}
    </button>
  )
}

export function HomeItemAttachments({ item }: { item: BotHomeItem }): React.JSX.Element | null {
  const { attachments, externalLinks } = useMemo(
    () => parseBotItemAttachments(item.links, item.attachments),
    [item.links, item.attachments]
  )
  if (attachments.length === 0 && externalLinks.length === 0) return null
  return (
    <div
      data-testid={`bot-home-item-attachments-${item.id}`}
      className="flex flex-col gap-1.5 border-t-[0.5px] border-border pt-2"
    >
      <span className="text-2xs font-medium text-muted-foreground">附件与链接</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {attachments.map((attachment) => (
          <ItemAttachmentTile key={attachment.key} item={item} attachment={attachment} />
        ))}
        {externalLinks.map((link) => (
          <a
            key={`external-${link.index}`}
            href={link.url}
            target="_blank"
            rel="noreferrer"
            data-testid={`bot-home-item-link-${item.id}-${link.index}`}
            className="inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/[0.04] px-2 py-1 text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
          >
            <ExternalLink size={11} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            <span className="truncate">{link.label}</span>
          </a>
        ))}
      </div>
    </div>
  )
}

export function HomeItemLinks({
  item,
  botNames,
  onOpenMailThread,
  onOpenTaskSession,
  onOpenGroupSource,
  onOpenMailSource,
  onOpenApprovalSource
}: {
  item: BotHomeItem
  botNames: BotNameLookup
  onOpenMailThread?: (mail: BotMail) => void
  onOpenTaskSession?: (sessionId: string) => void
  onOpenGroupSource?: (item: BotHomeItem, link: BotGroupOriginLink) => void
  onOpenMailSource?: (item: BotHomeItem, link: BotMailThreadOriginLink) => void
  onOpenApprovalSource?: (item: BotHomeItem, link: BotApprovalOriginLink) => void
}): React.JSX.Element | null {
  const mails = item.mails ?? []
  const sourceLinks = parseBotItemOriginLinks(item.links)
  const taskSessions: readonly BotHomeItemTaskSession[] =
    item.taskSessions && item.taskSessions.length > 0
      ? item.taskSessions
      : item.taskSessionId
        ? [{ id: item.taskSessionId, title: null, status: null, lastActivityAt: null }]
        : []
  if (mails.length === 0 && taskSessions.length === 0 && sourceLinks.length === 0) return null

  return (
    <div
      data-testid={`bot-home-item-collab-${item.id}`}
      className="flex flex-col gap-2 border-t-[0.5px] border-border pt-2"
    >
      {taskSessions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-2xs font-medium text-muted-foreground">关联会话</span>
          {taskSessions.map((session, index) => (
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
              className="inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/[0.04] px-2 py-0.5 text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <MessageSquare
                size={11}
                aria-hidden="true"
                className="shrink-0 text-muted-foreground"
              />
              <span className="truncate">
                {session.title?.trim() || (index === 0 ? '任务会话' : `会话 ${index + 1}`)}
              </span>
              {session.status && session.status !== 'closed' ? (
                <span className="shrink-0 text-muted-foreground">
                  {session.status === 'active'
                    ? '进行中'
                    : session.status === 'error'
                      ? '异常'
                      : session.status}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {mails.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-2xs font-medium text-muted-foreground">派发线程</span>
          {mails.map((mail) => (
            <button
              key={mail.id}
              type="button"
              data-testid={`bot-home-mail-capsule-${mail.id}`}
              data-thread-id={mail.threadId}
              data-msg-type={mail.msgType}
              onClick={() => onOpenMailThread?.(mail)}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-foreground/[0.04] px-2 py-0.5 text-left text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground"
            >
              <Link2 size={11} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span className="truncate">
                {resolveBotName(botNames, mail.fromBotSlug)} →{' '}
                {resolveBotName(botNames, mail.toBotSlug)}：{mail.subject}
              </span>
              <MailTypeBadge type={mail.msgType} />
            </button>
          ))}
        </div>
      ) : null}

      {sourceLinks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-2xs font-medium text-muted-foreground">来源</span>
          <BotItemSourceLinks
            item={item}
            links={sourceLinks}
            onOpenGroupSource={onOpenGroupSource}
            onOpenMailSource={onOpenMailSource}
            onOpenApprovalSource={onOpenApprovalSource}
          />
        </div>
      ) : null}
    </div>
  )
}
