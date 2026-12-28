import type { ReactNode } from 'react'
import { KeyRound, Monitor, RefreshCw, RotateCcw, WifiOff } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { formatUsageChecked } from '@/lib/claude-usage-format'
import { getColorClasses } from '@/lib/colors'
import { cn } from '@/lib/utils'
import type { ProjectColor } from '@/types/project'
import { SETTINGS_CARD_CLASS } from '../SettingsGroup'

export interface ProviderAccountsCardProps {
  children: ReactNode
  className?: string
  /** Oldest usage read in this card, epoch ms. */
  lastChecked?: number | null
  refreshing?: boolean
  /** Omit to hide the card-level usage refresh bar. */
  onRefresh?: () => void
  /** Accessible label for the refresh trigger, e.g. `Refresh Claude Code usage`. */
  refreshLabel?: string
}

/**
 * Raised card container shared by every account group (OAuth and API).
 * Uses hairline 0.5px dividers between rows, and hosts the quiet usage
 * timestamp + refresh action inside the card footer rather than cluttering
 * the left provider column.
 */
export function ProviderAccountsCard({
  children,
  className,
  lastChecked,
  refreshing = false,
  onRefresh,
  refreshLabel
}: ProviderAccountsCardProps): React.JSX.Element {
  const showFooter = Boolean(onRefresh || refreshing || lastChecked)

  return (
    <div
      className={cn(
        SETTINGS_CARD_CLASS,
        'overflow-hidden divide-y-[0.5px] divide-border',
        className
      )}
    >
      {children}
      {showFooter && (
        <div
          data-slot="provider-card-footer"
          className="flex min-h-8 items-center justify-between gap-2 bg-foreground/[0.015] px-4 py-1.5"
        >
          <span
            className="flex min-w-0 items-center gap-1.5 truncate text-xs leading-4 text-muted-foreground"
            aria-live="polite"
          >
            {refreshing ? (
              <>
                <Spinner size={12} decorative />
                <span>Updating…</span>
              </>
            ) : lastChecked ? (
              formatUsageChecked(lastChecked)
            ) : null}
          </span>
          {onRefresh && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onRefresh}
              disabled={refreshing}
              aria-label={refreshLabel ?? 'Refresh usage'}
              title={refreshLabel ?? 'Refresh usage'}
              className="ml-auto h-6 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <RefreshCw
                size={12}
                className={cn(refreshing && 'animate-spin motion-reduce:animate-none')}
              />
              <span>Refresh</span>
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Loading skeleton matching the height and column rhythm of a populated
 * ProviderAccountsCard, preventing layout shift while host snapshots load.
 */
export function ProviderCardSkeleton({
  rows = 2,
  label
}: {
  rows?: number
  label: string
}): React.JSX.Element {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden divide-y-[0.5px] divide-border')}
    >
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={`skeleton-${index}`}
          aria-hidden="true"
          className="flex items-center gap-3.5 px-4 py-3.5"
        >
          <span className="size-7 shrink-0 animate-pulse rounded-full bg-muted motion-reduce:animate-none" />
          <span className="flex w-36 shrink-0 flex-col gap-1.5">
            <span className="h-3 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <span className="h-2.5 w-32 animate-pulse rounded bg-muted/75 motion-reduce:animate-none" />
          </span>
          <span className="hidden flex-1 flex-col gap-2 sm:flex">
            <span className="h-2.5 w-2/5 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <span className="h-1.5 w-full animate-pulse rounded-full bg-muted/75 motion-reduce:animate-none" />
          </span>
        </div>
      ))}
    </div>
  )
}

/**
 * Unavailable-state card shared by every account group when the host cannot
 * return accounts right now. Matches the card shell and provides one retry.
 */
export function ProviderErrorCard({
  title,
  description,
  onRetry
}: {
  title: string
  description: string
  onRetry: () => void
}): React.JSX.Element {
  return (
    <div className={cn(SETTINGS_CARD_CLASS, 'flex items-center gap-3.5 px-4 py-3.5')}>
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground ring-1 ring-inset ring-foreground/[0.06]"
      >
        <WifiOff size={15} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-xs font-medium leading-4 text-foreground">{title}</span>
        <span className="text-xs leading-4 text-muted-foreground">{description}</span>
      </div>
      <Button type="button" size="xs" variant="outline" onClick={onRetry} className="shrink-0">
        <RotateCcw />
        Try again
      </Button>
    </div>
  )
}

/** Quiet single-account guidance (kept exported for legacy imports; omitted from default page chrome). */
export function SecondAccountHint({ testId }: { testId: string }): React.JSX.Element {
  return (
    <p
      data-testid={testId}
      className="flex items-center gap-2 px-1 pt-0.5 text-xs leading-relaxed text-muted-foreground"
    >
      <KeyRound size={12} aria-hidden="true" className="shrink-0 text-muted-foreground/80" />
      <span>Add a second account to keep work and personal apart.</span>
    </p>
  )
}

/** Quiet banner shown on read-only remote connections. */
export function ProviderReadOnlyHint({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <p className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/45 px-3 py-2 text-xs leading-relaxed text-muted-foreground ring-1 ring-inset ring-border/70">
      <Monitor size={12} aria-hidden="true" className="shrink-0 text-muted-foreground/80" />
      {children}
    </p>
  )
}

/** Inline monospace CLI command chip inside read-only notices. */
export function ProviderHostCommand({ children }: { children: string }): React.JSX.Element {
  return (
    <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-xs text-secondary-foreground ring-1 ring-inset ring-border/70">
      {children}
    </code>
  )
}

/** List of projects that will follow the default account after removing one. */
export function MovedProjectsList({
  projects,
  defaultAccountName
}: {
  projects: readonly { id: string; name: string; color: ProjectColor }[]
  defaultAccountName?: string | null
}): React.JSX.Element | null {
  if (projects.length === 0) return null
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3">
      <span className="text-xs font-medium leading-4 text-secondary-foreground">
        {projects.length === 1 ? '1 project moves' : `${projects.length} projects move`} to the
        default account
        {defaultAccountName ? ` (${defaultAccountName})` : ''}
      </span>
      <div className="flex flex-col gap-1.5">
        {projects.map((project) => (
          <span
            key={project.id}
            className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground"
          >
            <span
              aria-hidden="true"
              className={cn('size-2 shrink-0 rounded-sm', getColorClasses(project.color).bg)}
            />
            <span className="truncate">{project.name}</span>
          </span>
        ))}
      </div>
    </div>
  )
}
