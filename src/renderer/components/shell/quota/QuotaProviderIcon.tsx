import { useMemo } from 'react'
import { useAgentIconCatalog } from '@/lib/agents/agent-icon-catalog'
import { sanitizeInlineAgentSvg } from '@/lib/agents/sanitize-agent-icon'
import { cn } from '@/lib/utils'

/**
 * 20px provider brand mark tile matching `ProviderGroupHeader` so the quota
 * popover and Settings → Accounts read as one family.
 */
export function QuotaProviderIcon({
  iconKey,
  name,
  className
}: {
  iconKey: string
  name: string
  className?: string
}): React.JSX.Element {
  const catalog = useAgentIconCatalog()
  const svg = useMemo(() => {
    const entry = catalog.byKey(iconKey)
    return entry ? sanitizeInlineAgentSvg(entry.svg) : null
  }, [catalog, iconKey])

  if (svg) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground/[0.06] text-foreground/85 [&_svg]:size-3.5',
          className
        )}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: bundled icon SVG sanitized via sanitizeInlineAgentSvg (DOMPurify)
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    )
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground/[0.06] text-2xs font-semibold uppercase text-secondary-foreground',
        className
      )}
    >
      {name.charAt(0)}
    </span>
  )
}
