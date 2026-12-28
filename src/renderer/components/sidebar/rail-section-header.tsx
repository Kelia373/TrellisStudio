import { ChevronDown, ChevronRight } from '@/components/icons'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import {
  RAIL_BLOCK_FADE_CLASS,
  RAIL_COLLAPSED_ROW_CLASS
} from '@/components/shell/rail/rail-motion'
import { FOCUS_RING_CLASS, QUIET_ICON_BUTTON_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'

/**
 * Look of a section header's trailing icon button: the 20px box and 12px
 * glyph of a row's own `+` and `…`, so a heading's button and the row
 * actions under it share one right edge (x = 228 on the expanded Rail).
 */
/** Rail section labels intentionally kept in English across all locales. */
const UNTRANSLATED_RAIL_SECTION_LABELS = new Set(['Bots', 'Projects'])

export const RAIL_SECTION_BUTTON_CLASS = cn(
  QUIET_ICON_BUTTON_CLASS,
  'size-5 cursor-pointer [&_svg]:size-3'
)

export interface RailSectionDragProps {
  dragging?: boolean
  dropTarget?: boolean
  onDragStart?: (event: React.DragEvent<HTMLElement>) => void
  onDragOver?: (event: React.DragEvent<HTMLElement>) => void
  onDragLeave?: (event: React.DragEvent<HTMLElement>) => void
  onDrop?: (event: React.DragEvent<HTMLElement>) => void
  onDragEnd?: (event: React.DragEvent<HTMLElement>) => void
}

interface RailSectionHeaderProps {
  /** Section name, e.g. `Groups`, `Projects` or `Quick Chats`. */
  label: string
  /** Trailing control, usually one {@link RAIL_SECTION_BUTTON_CLASS} icon button. */
  children?: React.ReactNode
  className?: string
  /** Top-level rail sections turn the heading into a collapse disclosure. */
  collapsed?: boolean
  onToggleCollapse?: () => void
  controlsId?: string
  sectionId?: string
  drag?: RailSectionDragProps
}

/**
 * Small muted section label of the shell Rail ("Bots", "Projects", "Quick
 * Chats"): 40px with 12px on top, the label 20px from the Rail edge, a
 * collapse arrow on top-level sections, and the trailing icon button(s) on
 * the row actions' right edge. The title is the drag handle when a section
 * is reorderable. On the collapsed Rail, the same 40px row holds a 20×1
 * border divider (see {@link RailSectionDivider}).
 */
export function RailSectionHeader({
  label,
  children,
  className,
  collapsed = false,
  onToggleCollapse,
  controlsId,
  sectionId,
  drag
}: RailSectionHeaderProps): React.JSX.Element {
  if (useRailCollapsed()) {
    return (
      <RailSectionDivider
        data-testid={`rail-section-${label.toLowerCase()}`}
        className={className}
      />
    )
  }
  const interactive = Boolean(onToggleCollapse)
  const ignoreI18n = UNTRANSLATED_RAIL_SECTION_LABELS.has(label) ? 'true' : undefined
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drop-target wrapper for section reordering; interactive drag handle is the button inside
    <div
      data-testid={`rail-section-${label.toLowerCase()}`}
      data-rail-section-header={sectionId}
      data-dragging={drag?.dragging ? 'true' : undefined}
      data-drop-target={drag?.dropTarget ? 'true' : undefined}
      onDragStart={drag?.onDragStart}
      onDragOver={drag?.onDragOver}
      onDragLeave={drag?.onDragLeave}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
      className={cn(
        // 12px end padding: the button ends where a row's actions and times
        // end (the row fill's 12px padding), right-aligned to that edge.
        // 12px start padding: the label starts on x 20, the left edge of the
        // 16px icons on the icon column (x = 28) in the rows under it.
        'flex h-10 w-full shrink-0 select-none items-center justify-between gap-2 pt-3 pr-3 pl-3 whitespace-nowrap',
        RAIL_BLOCK_FADE_CLASS,
        drag?.dropTarget && 'rounded-lg bg-primary/10',
        className
      )}
    >
      {interactive ? (
        <button
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          aria-controls={collapsed ? undefined : controlsId}
          data-rail-section-drag-handle={sectionId}
          draggable={Boolean(drag?.onDragStart)}
          className={cn(
            'flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded text-left whitespace-nowrap text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground',
            FOCUS_RING_CLASS,
            drag?.dragging && 'opacity-60'
          )}
        >
          {collapsed ? (
            <ChevronRight size={14} aria-hidden="true" />
          ) : (
            <ChevronDown size={14} aria-hidden="true" />
          )}
          <h3 data-i18n-ignore={ignoreI18n} className="label-panel min-w-0 truncate">
            {label}
          </h3>
        </button>
      ) : (
        <h3 data-i18n-ignore={ignoreI18n} className="label-panel min-w-0 truncate">
          {label}
        </h3>
      )}
      {children}
    </div>
  )
}

/**
 * A section header on the collapsed Rail: the 40px header row (12px on top)
 * with a 20×1 divider in `border`, centred on the icon column. It fades in
 * when the Rail settles collapsed; the header it replaces fades out first.
 */
export function RailSectionDivider({
  className,
  ...props
}: Omit<React.ComponentPropsWithoutRef<'div'>, 'children'>): React.JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'flex h-10 shrink-0 items-center pt-3',
        'justify-center',
        RAIL_COLLAPSED_ROW_CLASS,
        RAIL_BLOCK_FADE_CLASS,
        className
      )}
      {...props}
    >
      <div data-rail-section-divider className="h-px w-5 bg-border" />
    </div>
  )
}
