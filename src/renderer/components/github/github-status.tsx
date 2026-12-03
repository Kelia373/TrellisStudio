import type {
  GithubCheckRollup,
  GithubCheckStatus,
  GithubItemKind,
  GithubItemState,
  GithubLabel
} from '@shared/types/github.types'
import { useState } from 'react'
import { ConfirmedExternalLink } from '@/components/external-link/ExternalLinkConfirm'
import {
  CheckCircle2,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleMinus,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  type TermulIcon,
  X,
  XCircle
} from '@/components/icons'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { formatRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import { labelColors, useSurfaceHex } from './label-color'

interface StatusLook {
  label: string
  Icon: TermulIcon
  /** Glyph ink. */
  text: string
  /** Solid state pill, as github.com paints it (fill + ink). */
  pill: string
}

/**
 * github.com's state colours (Primer `open` / `closed` / `done` / `neutral`):
 * open is green, a PR closed unmerged is red, merged work and an issue closed
 * as completed are purple, drafts and "not planned" are grey. Every look pairs
 * the colour with its icon and word.
 */
const OPEN_LOOK = { text: 'text-success', pill: 'bg-success-fill text-success-foreground' }
const DONE_LOOK = { text: 'text-done', pill: 'bg-done-fill text-done-foreground' }
const GREY_LOOK = { text: 'text-muted-foreground', pill: 'bg-muted-foreground text-background' }

const ITEM_STATE_LOOK: Record<GithubItemKind, Record<GithubItemState, StatusLook>> = {
  issue: {
    open: { label: 'Open', Icon: CircleDot, ...OPEN_LOOK },
    closed: { label: 'Closed', Icon: CircleCheck, ...DONE_LOOK },
    // Issues are never merged or drafts; kept total so a host change cannot crash the row.
    merged: { label: 'Closed', Icon: CircleCheck, ...DONE_LOOK },
    draft: { label: 'Open', Icon: CircleDot, ...OPEN_LOOK }
  },
  pr: {
    open: { label: 'Open', Icon: GitPullRequest, ...OPEN_LOOK },
    draft: { label: 'Draft', Icon: GitPullRequestDraft, ...GREY_LOOK },
    merged: { label: 'Merged', Icon: GitMerge, ...DONE_LOOK },
    closed: {
      label: 'Closed',
      Icon: GitPullRequestClosed,
      text: 'text-destructive',
      pill: 'bg-destructive-fill text-destructive-foreground'
    }
  }
}

/** An issue closed as not planned: grey with a slashed circle, like github.com. */
const NOT_PLANNED_LOOK: StatusLook = {
  label: 'Closed as not planned',
  Icon: CircleMinus,
  ...GREY_LOOK
}

export function itemStateLook(
  kind: GithubItemKind,
  state: GithubItemState,
  stateReason?: string | null
): StatusLook {
  if (kind === 'issue' && state === 'closed' && stateReason === 'not_planned') {
    return NOT_PLANNED_LOOK
  }
  return ITEM_STATE_LOOK[kind][state]
}

const KIND_NOUN: Record<GithubItemKind, string> = { issue: 'Issue', pr: 'Pull request' }

/** The item's state glyph; its accessible name says kind and state ("Open pull request"). */
export function ItemStateIcon({
  kind,
  state,
  stateReason,
  size = 14,
  className
}: {
  kind: GithubItemKind
  state: GithubItemState
  stateReason?: string | null
  size?: number
  className?: string
}): React.JSX.Element {
  const look = itemStateLook(kind, state, stateReason)
  return (
    <look.Icon
      size={size}
      role="img"
      aria-label={`${look.label} ${KIND_NOUN[kind].toLowerCase()}`}
      className={cn('shrink-0', look.text, className)}
    />
  )
}

export function ItemStatePill({
  kind,
  state,
  stateReason
}: {
  kind: GithubItemKind
  state: GithubItemState
  /** `not_planned` turns a closed issue grey ("Closed as not planned"). */
  stateReason?: string | null
}): React.JSX.Element {
  const look = itemStateLook(kind, state, stateReason)
  return (
    <span
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-xs font-medium',
        look.pill
      )}
    >
      <look.Icon size={14} aria-hidden="true" />
      {look.label}
    </span>
  )
}

const CHECK_LOOK: Record<GithubCheckStatus, { label: string; Icon: TermulIcon; text: string }> = {
  success: { label: 'Passed', Icon: CheckCircle2, text: 'text-success' },
  failure: { label: 'Failed', Icon: XCircle, text: 'text-destructive' },
  pending: { label: 'Pending', Icon: CircleDashed, text: 'text-warning' },
  skipped: { label: 'Skipped', Icon: CircleMinus, text: 'text-muted-foreground' },
  neutral: { label: 'Neutral', Icon: CircleMinus, text: 'text-muted-foreground' },
  cancelled: { label: 'Cancelled', Icon: CircleMinus, text: 'text-muted-foreground' }
}

export function checkLook(status: GithubCheckStatus) {
  return CHECK_LOOK[status]
}

export const ROLLUP_LABEL: Record<GithubCheckRollup, string> = {
  success: 'Checks passed',
  failure: 'Checks failed',
  pending: 'Checks running'
}

/** Check glyph with its status as the accessible name (and tooltip). */
export function CheckStatusIcon({
  status,
  label,
  size = 14
}: {
  status: GithubCheckStatus
  /** Overrides the status word, e.g. the rollup's "Checks failed". */
  label?: string
  size?: number
}): React.JSX.Element {
  const look = CHECK_LOOK[status]
  const name = label ?? look.label
  return (
    <span title={name} className="inline-flex shrink-0">
      <look.Icon size={size} role="img" aria-label={name} className={look.text} />
    </span>
  )
}

export function CheckRollupIcon({ rollup }: { rollup: GithubCheckRollup }): React.JSX.Element {
  return <CheckStatusIcon status={rollup} label={ROLLUP_LABEL[rollup]} />
}

/**
 * A label chip tinted with its GitHub colour through {@link labelColors}: the
 * ink is contrast-checked against the washed chip on `surface`, so a dark
 * label on a dark theme stays readable. A colour that is not six hex digits
 * (or a theme not applied yet) leaves the chip neutral.
 */
export function LabelChip({
  label,
  size = 'sm',
  surface = '--background',
  onRemove,
  removeDisabled
}: {
  label: GithubLabel
  /** `sm` in list rows, `md` on the item page and in pickers. */
  size?: 'sm' | 'md'
  surface?: '--background' | '--popover'
  /** Adds an x that calls this (active filter chips, picker selections). */
  onRemove?: () => void
  removeDisabled?: boolean
}): React.JSX.Element {
  const colors = labelColors(label.color, useSurfaceHex(surface))
  return (
    <span
      className={cn(
        'inline-flex min-w-0 max-w-full shrink-0 items-center gap-1 rounded-full border',
        size === 'sm' ? 'h-5 px-1.5 text-3xs' : 'h-6 px-2 text-xs',
        colors ? null : 'border-border text-muted-foreground',
        onRemove && 'pr-0.5'
      )}
      style={
        colors
          ? { color: colors.ink, backgroundColor: colors.wash, borderColor: colors.edge }
          : undefined
      }
    >
      <span
        aria-hidden="true"
        className={cn('size-2 shrink-0 rounded-full', colors ? null : 'bg-muted-foreground')}
        style={colors ? { backgroundColor: colors.ink } : undefined}
      />
      <span className="truncate">{label.name}</span>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          disabled={removeDisabled}
          aria-label={`Remove ${label.name}`}
          className={cn(
            'relative inline-flex size-4 shrink-0 items-center justify-center rounded-full opacity-80 hover:opacity-100 disabled:opacity-40',
            "after:absolute after:-inset-2 after:content-['']",
            FOCUS_RING_CLASS
          )}
        >
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </span>
  )
}

/** A label's colour as a dot (picker rows), contrast-checked like {@link LabelChip}. */
export function LabelDot({
  color,
  surface = '--popover'
}: {
  color: string
  surface?: '--background' | '--popover'
}): React.JSX.Element {
  const colors = labelColors(color, useSurfaceHex(surface))
  return (
    <span
      aria-hidden="true"
      className={cn('size-2.5 shrink-0 rounded-full', colors ? null : 'bg-muted-foreground')}
      style={colors ? { backgroundColor: colors.ink } : undefined}
    />
  )
}

const AVATAR_PX = { xs: 16, sm: 20, md: 32, lg: 40 } as const
type AvatarSize = keyof typeof AVATAR_PX

/** Logins whose avatar failed to load: they keep the initial, without a retry flash. */
const failedAvatars = new Set<string>()

/** An app account (`dependabot[bot]`): github.com shows its name without the suffix. */
export function isBotLogin(login: string): boolean {
  return /\[bot\]$/i.test(login)
}

/** The account's page on github.com (an app's page for a bot). */
export function githubProfileUrl(login: string): string {
  return isBotLogin(login)
    ? `https://github.com/apps/${encodeURIComponent(login.replace(/\[bot\]$/i, ''))}`
    : `https://github.com/${encodeURIComponent(login)}`
}

/**
 * The account's GitHub avatar, the same image github.com shows; the login's
 * initial while it loads or when it cannot (offline, a deleted account).
 * Users are round and apps rounded-square, as on github.com.
 */
export function GithubAvatar({
  login,
  size = 'md',
  className
}: {
  login: string
  size?: AvatarSize
  className?: string
}): React.JSX.Element {
  // Keyed by login, so a reused avatar retries for a new account.
  const [failedLogin, setFailedLogin] = useState<string | null>(null)
  const failed = !login || failedLogin === login || failedAvatars.has(login)
  const px = AVATAR_PX[size]
  const bot = isBotLogin(login)
  const initial =
    login
      .replace(/[^A-Za-z0-9]/g, '')
      .charAt(0)
      .toUpperCase() || '?'
  const name = login.replace(/\[bot\]$/i, '')
  return (
    <span
      aria-hidden="true"
      // The initial is CSS content: it stays out of the row's text (copy, test queries).
      data-initial={initial}
      style={{ width: px, height: px }}
      className={cn(
        'relative flex shrink-0 select-none items-center justify-center overflow-hidden bg-foreground/10 font-medium text-foreground before:content-[attr(data-initial)]',
        // A hairline keeps a dark avatar's edge on a dark page, as github.com does.
        'after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-foreground/10',
        bot ? (size === 'xs' || size === 'sm' ? 'rounded' : 'rounded-md') : 'rounded-full',
        size === 'xs' || size === 'sm' ? 'text-3xs' : 'text-xs',
        className
      )}
    >
      {!failed && (
        <img
          src={`https://avatars.githubusercontent.com/${encodeURIComponent(name)}?s=${px * 2}&v=4`}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => {
            failedAvatars.add(login)
            setFailedLogin(login)
          }}
          className="absolute inset-0 size-full object-cover"
        />
      )}
    </span>
  )
}

/**
 * A login as github.com prints it: bold ink that underlines and turns link
 * blue on hover, opening the profile (after the external-link confirm).
 */
export function GithubAuthorLink({
  login,
  className
}: {
  login: string
  className?: string
}): React.JSX.Element {
  if (!login) return <span className={cn('font-semibold text-foreground', className)}>Someone</span>
  return (
    <ConfirmedExternalLink
      href={githubProfileUrl(login)}
      title={`Open ${login} on GitHub`}
      className={cn(
        'min-w-0 truncate rounded-sm font-semibold text-foreground underline-offset-2 transition-colors duration-150 ease-out hover:text-primary hover:underline',
        FOCUS_RING_CLASS,
        className
      )}
    >
      {login}
    </ConfirmedExternalLink>
  )
}

/** A GitHub item tab's name: `#123 Title`, or `#123` before any title is known. */
export function githubItemTabLabel(number: number, title: string): string {
  return title ? `#${number} ${title}` : `#${number}`
}

/** "5m ago", "just now", or "on Mar 3, 2026" for older dates. */
export function relativeAgo(iso: string): string {
  const relative = formatRelativeTime(iso)
  if (!relative) return 'earlier'
  if (relative === 'now') return 'just now'
  return /^\d+[mhdw]$/.test(relative) ? `${relative} ago` : `on ${relative}`
}
