import { useId, useMemo } from 'react'
import { useAgentIconCatalog } from '@/lib/agents/agent-icon-catalog'
import { sanitizeInlineAgentSvg } from '@/lib/agents/sanitize-agent-icon'
import { cn } from '@/lib/utils'
import { SETTINGS_SPLIT_GROUP_CLASS } from '../SettingsGroup'

/** How an account group connects: official browser sign-in, or an API key. */
export type ProviderGroupAccess = 'oauth' | 'api'

export interface ProviderGroupHeaderProps {
  /** Bundled agent icon key, e.g. `acp:claude-acp`. */
  iconKey: string
  name: string
  /** Quiet text on the identity row, e.g. "2 accounts". */
  count?: string
  /** The access method the accounts use. Defaults to `oauth`. */
  access?: ProviderGroupAccess
  /** Deprecated: kept optional for callers; redundant same-name badges are omitted. */
  agentName?: string | null
  /** Deprecated: refresh moved into `ProviderAccountsCard` footer. */
  lastChecked?: number | null
  /** Deprecated: refresh moved into `ProviderAccountsCard` footer. */
  refreshing?: boolean
  /** Deprecated: refresh moved into `ProviderAccountsCard` footer. */
  onRefresh?: () => void
  /** Primary action in the left column (e.g. "Add account"). */
  action?: React.ReactNode
}

export interface ProviderGroupProps extends ProviderGroupHeaderProps {
  /** Optional concise helper copy shown under the provider heading. */
  description?: React.ReactNode
  children: React.ReactNode
  className?: string
  'data-testid'?: string
}

function useSanitizedAgentIcon(iconKey: string): string | null {
  const catalog = useAgentIconCatalog()
  return useMemo(() => {
    const entry = catalog.byKey(iconKey)
    return entry ? sanitizeInlineAgentSvg(entry.svg) : null
  }, [catalog, iconKey])
}

/**
 * Decluttered left column for every account group:
 * 1) identity icon, name & quiet count,
 * 2) primary action ("+ Add account").
 * Usage refresh & timestamps live inside the right-hand `ProviderAccountsCard`.
 */
function ProviderGroupHeaderLayout({
  titleId,
  iconKey,
  name,
  count,
  action,
  description
}: ProviderGroupHeaderProps & {
  titleId?: string
  description?: React.ReactNode
}): React.JSX.Element {
  const svg = useSanitizedAgentIcon(iconKey)

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <div data-slot="provider-group-row-1" className="flex min-w-0 flex-nowrap items-center gap-2">
        {svg && (
          <span
            aria-hidden="true"
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-foreground/[0.04] text-foreground/90 ring-1 ring-inset ring-foreground/[0.08] [&_svg]:size-3.5"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: bundled icon SVG sanitized via sanitizeInlineAgentSvg (DOMPurify)
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        )}
        <h3
          id={titleId}
          title={name}
          className="min-w-0 truncate whitespace-nowrap text-sm font-medium leading-5 tracking-[-0.01em] text-foreground"
        >
          {name}
        </h3>
        {count && (
          <span className="ml-auto shrink-0 whitespace-nowrap text-xs tabular-nums leading-4 text-muted-foreground">
            {count}
          </span>
        )}
      </div>

      {action && (
        <div
          data-slot="provider-group-row-action"
          className="flex min-w-0 flex-nowrap items-center gap-2 pt-0.5"
        >
          {action}
        </div>
      )}

      {description && (
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      )}
    </div>
  )
}

/** The heading of one provider's account group. */
export function ProviderGroupHeader(props: ProviderGroupHeaderProps): React.JSX.Element {
  return <ProviderGroupHeaderLayout {...props} />
}

/**
 * Split-section wrapper for one provider's account group. Below `52rem`
 * (or outside `@container/settings`), renders a horizontal header above the
 * account list; at `52rem`, stacks the left provider column beside the account cards.
 */
export function ProviderGroup({
  iconKey,
  name,
  count,
  access,
  agentName,
  description,
  lastChecked,
  refreshing,
  onRefresh,
  action,
  children,
  className,
  'data-testid': testId
}: ProviderGroupProps): React.JSX.Element {
  const titleId = useId()

  return (
    <section
      aria-labelledby={titleId}
      data-testid={testId}
      className={cn(SETTINGS_SPLIT_GROUP_CLASS, className)}
    >
      <div className="@[52rem]/settings:pt-0.5">
        <ProviderGroupHeaderLayout
          titleId={titleId}
          iconKey={iconKey}
          name={name}
          count={count}
          access={access}
          agentName={agentName}
          description={description}
          lastChecked={lastChecked}
          refreshing={refreshing}
          onRefresh={onRefresh}
          action={action}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">{children}</div>
    </section>
  )
}

/** Oldest usage read, so "Updated …" never claims fresher data than it shows. */
export function oldestCheck(
  usage: Record<string, { checkedAt: number } | undefined>
): number | null {
  const times = Object.values(usage)
    .map((read) => read?.checkedAt ?? 0)
    .filter((time) => time > 0)
  return times.length > 0 ? Math.min(...times) : null
}
