import type React from 'react'
import { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ExternalLink, Globe } from '@/components/icons'
import { openerApi } from '@/lib/api'
import { openUrlInTroupeBrowser } from '@/lib/browser/open-in-troupe-browser'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { cn } from '@/lib/utils'
import { type ChatLinkActionItem, ChatLinkActionPopover } from './ChatLinkActionPopover'

const HTTP_URL_RE = /^https?:\/\//i

/**
 * Scroll to the element a `#fragment` link points at, looked up inside the
 * link's `[data-external-link-scope]` (its message or thought), so ids repeated
 * across messages stay local.
 */
function scrollToFragment(link: HTMLElement, href: string): void {
  let id = href.slice(1)
  try {
    id = decodeURIComponent(id)
  } catch {
    // Keep the raw fragment.
  }
  if (!id) return
  const root = link.closest('[data-external-link-scope]') ?? document
  const target = Array.from(root.querySelectorAll('[id]')).find((element) => element.id === id)
  target?.scrollIntoView({ block: 'start' })
}

type AnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement>

/**
 * Chat HTTP(S) / external-scheme link. Clicking never navigates or opens by
 * itself: it opens the compact anchored action popover offering the system
 * browser (and, for http(s), the Trellis browser) plus a copy button. `#`
 * fragment links keep scrolling within their message scope without a popover.
 */
export function ChatExternalLink({
  href,
  className,
  children,
  target: _target,
  rel: _rel,
  onClick: _onClick,
  onAuxClick: _onAuxClick,
  ...props
}: AnchorProps): React.JSX.Element {
  const t = useT()
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLAnchorElement>(null)
  const url = href ?? ''
  const isFragment = url.startsWith('#')
  const http = HTTP_URL_RE.test(url)

  const actions = useMemo<ChatLinkActionItem[]>(() => {
    if (isFragment || !url) return []
    const items: ChatLinkActionItem[] = [
      {
        id: 'open-system-browser',
        label: t('Open in system browser'),
        icon: <ExternalLink aria-hidden="true" />,
        onSelect: () => {
          setOpen(false)
          const openSystem = openerApi.openUrlWithSystemBrowser
          if (typeof openSystem !== 'function') {
            toast.error(t('Failed to open URL in system browser'))
            return
          }
          void Promise.resolve(openSystem(url))
            .then((result) => {
              if (!result.success) {
                toast.error(result.error || t('Failed to open URL in system browser'))
                void logFrontendError({
                  level: 'warn',
                  source: 'ChatExternalLink',
                  message: `Could not open a URL in the system browser: ${result.code}`
                })
              }
            })
            .catch((error: unknown) => {
              toast.error(t('Failed to open URL in system browser'))
              void logFrontendError({
                level: 'warn',
                source: 'ChatExternalLink',
                message: `Could not open a URL in the system browser: ${String(error)}`
              })
            })
        }
      }
    ]
    if (http) {
      items.push({
        id: 'open-trellis-browser',
        label: t('Open in Trellis browser'),
        icon: <Globe aria-hidden="true" />,
        onSelect: () => {
          setOpen(false)
          if (!openUrlInTroupeBrowser(url)) {
            toast.error(t('Could not open the link in the Trellis browser'), {
              description: t('Open a project pane first, then try again.')
            })
          }
        }
      })
    }
    return items
  }, [isFragment, url, http, t])

  return (
    <>
      <a
        {...props}
        ref={anchorRef}
        href={href}
        rel="noreferrer"
        className={cn(className)}
        aria-haspopup={isFragment ? undefined : 'dialog'}
        aria-expanded={isFragment ? undefined : open}
        onClick={(event) => {
          event.preventDefault()
          if (isFragment) {
            scrollToFragment(event.currentTarget, url)
            return
          }
          if (event.button !== 0 || event.shiftKey) return
          const selection = window.getSelection()
          if (selection && !selection.isCollapsed) return
          setOpen((previous) => !previous)
        }}
        onAuxClick={(event) => {
          event.preventDefault()
        }}
      >
        {children}
      </a>
      {!isFragment ? (
        <ChatLinkActionPopover
          open={open}
          onOpenChange={setOpen}
          anchorRef={anchorRef}
          target={url}
          copyLabel={t('Copy URL')}
          actions={actions}
          testId="chat-link-popover"
        />
      ) : null}
    </>
  )
}
