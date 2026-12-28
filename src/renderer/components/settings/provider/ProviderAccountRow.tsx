import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { type AccountTone, StatusDot } from './account-status'

/** Initial-letter avatar shared by every provider account row (OAuth and API). */
export function AccountAvatar({
  name,
  emphasized = false
}: {
  name: string
  emphasized?: boolean
}): React.JSX.Element {
  const initial = name.trim().charAt(0) || '?'
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-medium uppercase ring-1 ring-inset',
        emphasized
          ? 'bg-foreground/[0.07] text-foreground ring-foreground/[0.14]'
          : 'bg-muted/90 text-secondary-foreground ring-foreground/[0.08]'
      )}
    >
      {initial}
    </span>
  )
}

/**
 * "Default" beside the default account's name. Not drawn when the name
 * already says it (the built-in "Default" account), so it never reads
 * "Default Default".
 */
export function DefaultPill({ accountName }: { accountName: string }): React.JSX.Element | null {
  if (accountName.trim().toLowerCase() === 'default') return null
  return (
    <span className="shrink-0 whitespace-nowrap rounded-md bg-foreground/[0.06] px-1.5 py-0.5 text-xs font-medium leading-4 text-secondary-foreground ring-1 ring-inset ring-foreground/[0.08]">
      Default
    </span>
  )
}

export interface ProviderAccountRowProps {
  /** Stable test id for the row wrapper. */
  testId: string
  accountName: string
  isDefault: boolean
  tone: AccountTone
  /** Optional inline badges rendered right beside the account name. */
  badges?: ReactNode
  /** Plan, state, protocol or project summary under the account name. */
  meta: ReactNode
  /** Tooltip for truncated meta strings. */
  metaTitle?: string
  /** Status copy, usage meters, or API endpoint & models in the middle column. */
  body?: ReactNode
  /** Primary row action (Sign in, Cancel, Test, in-place agent picker, or secondary meters). */
  side?: ReactNode
  /** The ⋯ menu button. */
  menu?: ReactNode
  /** Extra content shown below the row when expanded (e.g. Claude's full limits). */
  detail?: ReactNode
  className?: string
}

/**
 * Settings → Accounts row shared by every OAuth provider and API account.
 * Keeps avatar, name, Default pill, status dot, grid columns, hover tint and
 * action slots aligned across the entire page so no provider drifts apart.
 */
export function ProviderAccountRow({
  testId,
  accountName,
  isDefault,
  tone,
  badges,
  meta,
  metaTitle,
  body,
  side,
  menu,
  detail,
  className
}: ProviderAccountRowProps): React.JSX.Element {
  const hasBody = body !== null && body !== undefined && body !== false
  const resolvedMetaTitle = metaTitle ?? (typeof meta === 'string' ? meta : undefined)

  return (
    <div
      className={cn(
        '@container transition-colors duration-150 ease-out hover:bg-foreground/[0.025]',
        className
      )}
      data-testid={testId}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto_1.75rem] items-center gap-x-3 gap-y-2.5 px-4 py-3.5 @[42rem]:grid-cols-[14rem_minmax(0,1fr)_auto_1.75rem] @[42rem]:gap-x-4">
        <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2.5">
          <AccountAvatar name={accountName} emphasized={isDefault} />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                title={accountName}
                className="min-w-0 truncate text-xs font-medium leading-4 text-foreground"
              >
                {accountName}
              </span>
              {isDefault && <DefaultPill accountName={accountName} />}
              {badges}
            </div>
            <div className="flex min-w-0 items-center gap-1.5">
              <StatusDot tone={tone} />
              <span
                title={resolvedMetaTitle}
                className="min-w-0 truncate text-xs leading-4 text-muted-foreground"
              >
                {meta}
              </span>
            </div>
          </div>
        </div>

        <div
          className={cn(
            'col-span-3 row-start-2 min-w-0 @[42rem]:col-span-1 @[42rem]:col-start-2 @[42rem]:row-start-1',
            !hasBody && 'hidden @[42rem]:block'
          )}
        >
          {body}
        </div>

        <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-1.5 @[42rem]:col-start-3">
          {side}
        </div>

        <div className="col-start-3 row-start-1 flex shrink-0 items-center justify-center @[42rem]:col-start-4">
          {menu}
        </div>
      </div>
      {detail}
    </div>
  )
}
