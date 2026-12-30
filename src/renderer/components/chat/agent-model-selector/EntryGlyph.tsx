import { memo, useId, useMemo } from 'react'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import {
  agentBrandProps,
  brandGradientId,
  useAgentIconCatalog,
  withBrandGradient
} from '@/lib/agents/agent-icon-catalog'
import { sanitizeInlineAgentSvg } from '@/lib/agents/sanitize-agent-icon'
import { cn } from '@/lib/utils'

/**
 * Rounded 16px agent glyph for selector rows and tabs. Prefers a persisted
 * custom icon (bundled or uploaded) over the agent icon catalog.
 */
export const EntryGlyph = memo(function EntryGlyph({
  config,
  templateId,
  name,
  colorClassName = 'text-foreground/80'
}: {
  config: StoredAgentConfig | null
  templateId?: string
  name?: string
  /** Colour of a glyph with no brand colour (a brand colour always wins). */
  colorClassName?: string
}): React.JSX.Element {
  const catalog = useAgentIconCatalog()
  const normalized = useMemo(() => {
    // Prefer a persisted custom icon (bundled or uploaded) over the catalog.
    if (config?.icon) {
      const sanitized = sanitizeInlineAgentSvg(config.icon)
      if (sanitized) return sanitized
    }
    const key = config?.templateId ?? templateId
    if (!key) return null
    const icon = catalog.byKey(`acp:${key}`)?.svg
    return icon ? sanitizeInlineAgentSvg(icon) : null
  }, [catalog, config?.icon, config?.templateId, templateId])
  const className = 'h-4 w-4 rounded-sm text-4xs'
  const gradientId = brandGradientId(useId())
  const brand = normalized
    ? catalog.brandColor(config?.icon, config?.templateId ?? templateId)
    : null
  const brandProps = brand ? agentBrandProps(brand, gradientId) : null

  if (normalized) {
    return (
      <span
        aria-hidden="true"
        data-agent-brand={brand ? '' : undefined}
        style={brandProps?.style}
        className={cn(
          'inline-flex shrink-0 [&_svg]:h-full [&_svg]:w-full',
          colorClassName,
          className,
          brandProps?.className
        )}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: icon SVG is sanitized via sanitizeInlineAgentSvg (DOMPurify)
        dangerouslySetInnerHTML={{ __html: withBrandGradient(normalized, brand, gradientId) }}
      />
    )
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center bg-foreground/10 font-semibold uppercase',
        colorClassName,
        className
      )}
    >
      {(config?.name ?? name)?.charAt(0) ?? 'A'}
    </span>
  )
})
