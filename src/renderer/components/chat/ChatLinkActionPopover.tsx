import type { ReactNode, RefObject } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertCircle, Check, Copy, LoaderCircle } from '@/components/icons'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { copyText } from '@/lib/copy-text'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/** One actionable row inside the chat link action popover. */
export interface ChatLinkActionItem {
  id: string
  label: string
  icon: ReactNode
  onSelect: () => void
  /** Optional test id for the row (defaults to `chat-link-action-${id}`). */
  testId?: string
}

export type ChatLinkPopoverStatus = 'loading' | 'error' | null

export interface ChatLinkActionPopoverProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The clicked link element; the popover anchors to its on-screen rect. */
  anchorRef: RefObject<HTMLElement | null>
  /** Full path or URL shown at the top (wraps, never truncated). */
  target: string
  /** Text copied by the header button (defaults to `target`). */
  copyValue?: string
  /** Accessible label before copy, e.g. `Copy path` / `Copy URL`. */
  copyLabel: string
  actions: readonly ChatLinkActionItem[]
  status?: ChatLinkPopoverStatus
  /** Message shown while `status` is `error`. */
  errorLabel?: string
  testId?: string
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
}

/**
 * Compact anchored action popover shared by chat local-file/directory links
 * and external HTTP(S) links. Radix Popover handles placement, collision and
 * Escape/outside-click dismissal; this component only owns the compact
 * header (full target + copy) and the action rows.
 */
export function ChatLinkActionPopover({
  open,
  onOpenChange,
  anchorRef,
  target,
  copyValue,
  copyLabel,
  actions,
  status = null,
  errorLabel,
  testId = 'chat-link-popover',
  side = 'bottom',
  align = 'start'
}: ChatLinkActionPopoverProps): React.JSX.Element {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // A virtual measurable that always reads the anchor's live rect. The object
  // identity is stable so Popper's anchor effect runs once and re-reads on
  // every open/scroll/resize update.
  const virtualRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () =>
          anchorRef.current?.getBoundingClientRect() ?? new DOMRect(0, 0, 0, 0),
        get contextElement(): Element | undefined {
          return anchorRef.current ?? undefined
        }
      }
    }),
    [anchorRef]
  )
  const valueToCopy = copyValue ?? target

  useEffect(() => {
    if (!open) setCopied(false)
  }, [open])
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    },
    []
  )

  const copy = (): void => {
    if (!valueToCopy) return
    void copyText(valueToCopy).then((ok) => {
      if (!ok) {
        toast.error(t('Failed to copy'))
        return
      }
      setCopied(true)
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1500)
    })
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={virtualRef as never} />
      <PopoverContent
        data-testid={testId}
        side={side}
        align={align}
        sideOffset={6}
        className="w-80 max-w-[calc(100vw-1rem)] rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-md outline-none"
        onInteractOutside={(event) => {
          const clickTarget = event.target as Node | null
          if (clickTarget && anchorRef.current?.contains(clickTarget)) event.preventDefault()
        }}
        onCloseAutoFocus={(event) => {
          // Return focus to the clicked link rather than letting Radix move it
          // to <body> (we anchor with PopoverAnchor, not PopoverTrigger).
          event.preventDefault()
          anchorRef.current?.focus({ preventScroll: true })
        }}
      >
        <div className="flex items-start gap-1.5 px-2 pb-1.5 pt-1">
          <div
            data-testid="chat-link-popover-target"
            title={target}
            className="scroller-thin max-h-28 min-w-0 flex-1 overflow-y-auto break-all font-mono text-xs leading-relaxed text-foreground"
          >
            {target}
          </div>
          <button
            type="button"
            data-testid="chat-link-popover-copy"
            aria-label={copied ? t('Copied') : t(copyLabel)}
            title={copied ? t('Copied') : t(copyLabel)}
            onClick={copy}
            disabled={!valueToCopy}
            className="relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.06] hover:text-foreground focus-visible:bg-foreground/[0.06] focus-visible:text-foreground focus-visible:outline-none disabled:cursor-not-allowed disabled:text-disabled-foreground active:bg-foreground/10 pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"
          >
            {copied ? (
              <Check className="text-success" aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
          </button>
        </div>
        {status === null && actions.length > 0 ? (
          <div className="my-1 border-t-[0.5px] border-border" />
        ) : null}
        {status === 'loading' ? (
          <div
            role="status"
            className="flex min-h-8 items-center gap-2 rounded-lg px-2 py-1 text-xs text-muted-foreground"
          >
            <LoaderCircle className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
            <span>{t('Checking path…')}</span>
          </div>
        ) : null}
        {status === 'error' ? (
          <div
            role="status"
            className="flex min-h-8 items-start gap-2 rounded-lg px-2 py-1 text-xs text-destructive"
          >
            <AlertCircle className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{errorLabel ?? t('Path not found')}</span>
          </div>
        ) : null}
        {status === null && actions.length > 0 ? (
          <div className="flex flex-col">
            {actions.map((action) => (
              <button
                key={action.id}
                type="button"
                data-testid={action.testId ?? `chat-link-action-${action.id}`}
                onClick={action.onSelect}
                className={cn(
                  'flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left text-xs font-medium text-foreground transition-colors duration-150',
                  'hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06] focus-visible:outline-none',
                  'pointer-coarse:min-h-11'
                )}
              >
                <span className="shrink-0 text-muted-foreground [&_svg]:block [&_svg]:size-3.5">
                  {action.icon}
                </span>
                <span className="min-w-0 flex-1 break-words">{action.label}</span>
              </button>
            ))}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
