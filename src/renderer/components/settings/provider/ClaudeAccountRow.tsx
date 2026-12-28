import type {
  ClaudeAccountUsage,
  ClaudeAccountView,
  ClaudeUsageWindow
} from '@shared/types/claude-accounts.types'
import { AlertCircle, ChevronDown } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Spinner } from '@/components/ui/spinner'
import {
  formatUsageChecked,
  formatUsageReset,
  usageTone,
  usageWindowLabel
} from '@/lib/claude-usage-format'
import { cn } from '@/lib/utils'
import { accountReadiness, accountStatus, PERCENT_TEXT, UsageBar } from './account-status'
import { ProviderAccountRow } from './ProviderAccountRow'

export { AccountAvatar, DefaultPill } from './ProviderAccountRow'

/** Whether a row should read as signed out (the CLI probe or the usage read). */
export function isAccountSignedOut(
  account: ClaudeAccountView,
  usage: ClaudeAccountUsage | undefined
): boolean {
  return accountReadiness(account, usage) === 'signed-out'
}

function windowValueText(window: ClaudeUsageWindow): string {
  const reset = formatUsageReset(window.resetsAt)
  return reset
    ? `${Math.round(window.percent)}% used, ${reset}`
    : `${Math.round(window.percent)}% used`
}

function MainMeter({
  window,
  expandable,
  expanded
}: {
  window: ClaudeUsageWindow
  expandable: boolean
  expanded: boolean
}): React.JSX.Element {
  const tone = usageTone(window.percent)
  const label = usageWindowLabel(window)
  const titleText = tone === 'critical' ? `${label} limit reached` : label
  const reset = formatUsageReset(window.resetsAt)
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-baseline gap-2 text-xs leading-4">
        <span
          title={titleText}
          className={cn(
            'min-w-0 truncate font-medium',
            tone === 'critical' ? 'text-destructive' : 'text-secondary-foreground'
          )}
        >
          {titleText}
        </span>
        <span className="ml-auto shrink-0 font-medium tabular-nums text-foreground">
          <span className={PERCENT_TEXT[tone]}>{Math.round(window.percent)}%</span>
        </span>
        {reset && <span className="shrink-0 whitespace-nowrap text-muted-foreground">{reset}</span>}
        {expandable && (
          <ChevronDown
            size={12}
            aria-hidden="true"
            className={cn(
              'shrink-0 self-center text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none',
              expanded && 'rotate-180'
            )}
          />
        )}
      </div>
      <UsageBar window={window} label={`${label} usage`} valueText={windowValueText(window)} />
    </div>
  )
}

function OtherWindows({ windows }: { windows: ClaudeUsageWindow[] }): React.JSX.Element {
  return (
    <div className="flex flex-col items-end gap-1 text-xs leading-4">
      {windows.map((window) => {
        const tone = usageTone(window.percent)
        return (
          <span
            key={`${window.kind}:${window.scope ?? ''}`}
            className="flex items-baseline gap-1.5 whitespace-nowrap"
          >
            <span className="text-muted-foreground">
              {window.kind === 'weekly_scoped' && window.scope
                ? window.scope
                : usageWindowLabel(window)}
            </span>
            <span
              className={cn(
                'font-medium tabular-nums',
                tone === 'normal' ? 'text-secondary-foreground' : PERCENT_TEXT[tone]
              )}
            >
              {Math.round(window.percent)}%
            </span>
          </span>
        )
      })}
    </div>
  )
}

function Detail({
  usage,
  projectNames
}: {
  usage: ClaudeAccountUsage
  projectNames: string[]
}): React.JSX.Element {
  return (
    <div className="mx-4 mb-3.5 flex flex-col gap-2.5 rounded-md bg-muted/40 px-3.5 py-3 ring-1 ring-inset ring-border/70 animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
      {usage.windows.map((window) => {
        const reset = formatUsageReset(window.resetsAt)
        const tone = usageTone(window.percent)
        return (
          <div
            key={`${window.kind}:${window.scope ?? ''}`}
            className="grid grid-cols-[minmax(0,1fr)_2.5rem] items-center gap-x-3 gap-y-1 text-xs leading-4 @[34rem]:grid-cols-[10rem_minmax(0,1fr)_2.5rem_8.5rem]"
          >
            <span className="col-span-2 truncate font-medium text-secondary-foreground @[34rem]:col-span-1">
              {window.kind === 'session' ? '5-hour session' : usageWindowLabel(window)}
            </span>
            <UsageBar
              window={window}
              label={`${usageWindowLabel(window)} usage`}
              valueText={windowValueText(window)}
            />
            <span className={cn('text-right font-medium tabular-nums', PERCENT_TEXT[tone])}>
              {Math.round(window.percent)}%
            </span>
            <span className="col-span-2 truncate text-muted-foreground @[34rem]:col-span-1 @[34rem]:text-right">
              {reset ?? 'not started'}
            </span>
          </div>
        )
      })}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t-[0.5px] border-border/70 pt-2 text-xs leading-4 text-muted-foreground">
        {projectNames.length > 0 && (
          <span className="min-w-0 truncate">Used by: {projectNames.join(', ')}</span>
        )}
        <span className="ml-auto shrink-0">{formatUsageChecked(usage.checkedAt)}</span>
      </div>
    </div>
  )
}

export interface ClaudeAccountRowProps {
  account: ClaudeAccountView
  usage: ClaudeAccountUsage | undefined
  isDefault: boolean
  /** Names of the Projects that chose this Account explicitly. */
  projectNames: string[]
  signingIn: boolean
  expanded: boolean
  canManage: boolean
  onToggle: () => void
  onSignIn: () => void
  onCancelSignIn: () => void
  onRetryUsage: () => void
  /** The ⋯ menu. */
  menu: React.ReactNode
}

/**
 * Settings → Accounts row for Claude Code: identity, the main meter (the most
 * used window, clickable to expand all limits), secondary windows, and the ⋯ menu.
 */
export function ClaudeAccountRow({
  account,
  usage,
  isDefault,
  projectNames,
  signingIn,
  expanded,
  canManage,
  onToggle,
  onSignIn,
  onCancelSignIn,
  onRetryUsage,
  menu
}: ClaudeAccountRowProps): React.JSX.Element {
  const status = accountStatus(account, usage, { signingIn, projectCount: projectNames.length })
  const others = status.primary
    ? (usage?.windows ?? []).filter((window) => window !== status.primary)
    : []
  const canExpand = usage?.status === 'ok' && usage.windows.length > 0 && !signingIn
  const signedOut = status.tone === 'signed-out'

  let body: React.ReactNode
  let side: React.ReactNode = null
  if (signingIn) {
    body = (
      <span className="flex items-center gap-2 text-xs leading-4 text-secondary-foreground">
        <Spinner size={13} decorative />
        <span className="min-w-0 truncate">
          Finish signing in to {account.name} in your browser…
        </span>
      </span>
    )
    side = canManage ? (
      <Button type="button" size="xs" variant="ghost" onClick={onCancelSignIn}>
        Cancel
      </Button>
    ) : null
  } else if (signedOut) {
    body = (
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs leading-4 text-secondary-foreground">
          Sign in to use this account and see its limits.
        </span>
        {projectNames.length > 0 && (
          <span className="text-xs leading-4 text-muted-foreground">
            Chats in projects that use {account.name} cannot start until then.
          </span>
        )}
      </span>
    )
    side = canManage ? (
      <Button type="button" size="xs" variant="outline" onClick={onSignIn}>
        Sign in
      </Button>
    ) : null
  } else if (!usage) {
    body = (
      <span className="flex flex-col gap-2" aria-hidden="true">
        <span className="h-2.5 w-2/3 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        <span className="h-1.5 w-full animate-pulse rounded-full bg-muted/75 motion-reduce:animate-none" />
      </span>
    )
  } else if (usage.status === 'error') {
    body = (
      <span className="flex flex-wrap items-center gap-1.5 text-xs leading-4 text-muted-foreground">
        <AlertCircle size={13} className="shrink-0 text-warning" />
        <span>Usage is not available right now.</span>
        <button
          type="button"
          onClick={onRetryUsage}
          className={`font-medium text-foreground underline-offset-2 hover:underline ${FOCUS_RING_CLASS}`}
        >
          Try again
        </button>
      </span>
    )
  } else if (usage.status === 'unavailable') {
    body = (
      <span className="text-xs leading-4 text-muted-foreground">
        This login has no plan limits to show.
      </span>
    )
  } else if (!status.primary) {
    body = <span className="text-xs leading-4 text-muted-foreground">No usage yet.</span>
  } else {
    const meter = <MainMeter window={status.primary} expandable={canExpand} expanded={expanded} />
    body = canExpand ? (
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={`${expanded ? 'Hide' : 'Show'} all limits for ${account.name}`}
        className={`-mx-2 -my-1.5 block w-[calc(100%+1rem)] rounded-md px-2 py-1.5 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.04] ${FOCUS_RING_CLASS}`}
      >
        {meter}
      </button>
    ) : (
      meter
    )
    side = others.length > 0 ? <OtherWindows windows={others} /> : null
  }

  return (
    <ProviderAccountRow
      testId={`claude-account-${account.id}`}
      accountName={account.name}
      isDefault={isDefault}
      tone={status.tone}
      meta={status.meta}
      body={body}
      side={side}
      menu={menu}
      detail={
        expanded && canExpand && usage ? <Detail usage={usage} projectNames={projectNames} /> : null
      }
    />
  )
}
