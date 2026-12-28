import type { CSSProperties, ReactNode } from 'react'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import { SIDEBAR_SCROLL_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'
import { type RailSectionDragProps, RailSectionHeader } from '../rail-section-header'
import type { RailSectionId } from './rail-sections-state'

export interface RailSectionLayoutProps {
  collapsed: boolean
  onToggleCollapse: () => void
  drag?: RailSectionDragProps
  style?: CSSProperties
}

export interface RailSectionBlockProps {
  id: RailSectionId
  label: string
  collapsed: boolean
  onToggleCollapse: () => void
  /** Header controls (search, +, sort…). */
  actions?: ReactNode
  drag?: RailSectionDragProps
  style?: CSSProperties
  className?: string
  bodyClassName?: string
  testId?: string
  children: ReactNode
}

/**
 * One of the three shell Rail sections (Bots, Projects, Quick Chats). The
 * header carries the collapse arrow and title drag handle; the body is its
 * own vertical scroll region, so the sections never scroll each other or
 * push the fixed Rail footer.
 */
export function RailSectionBlock({
  id,
  label,
  collapsed,
  onToggleCollapse,
  actions,
  drag,
  style,
  className,
  bodyClassName,
  testId,
  children
}: RailSectionBlockProps): React.JSX.Element {
  const railCollapsed = useRailCollapsed()
  const bodyId = `rail-section-body-${id}`
  return (
    <section
      data-testid={testId ?? `rail-section-block-${id}`}
      data-rail-section-block={id}
      data-section-collapsed={collapsed ? 'true' : undefined}
      data-rail-collapsed={railCollapsed ? 'true' : undefined}
      style={style}
      className={cn(
        'flex min-h-0 flex-col px-2',
        !collapsed && !railCollapsed && 'min-h-[72px]',
        collapsed && 'shrink-0',
        className
      )}
    >
      <RailSectionHeader
        label={label}
        sectionId={id}
        collapsed={collapsed}
        onToggleCollapse={onToggleCollapse}
        controlsId={bodyId}
        drag={drag}
      >
        {actions}
      </RailSectionHeader>
      {!collapsed ? (
        <div
          id={bodyId}
          data-testid={`rail-section-scroll-${id}`}
          className={cn(
            'min-h-0 flex-1 overflow-y-auto overflow-x-hidden',
            railCollapsed ? 'scrollbar-hide' : cn(SIDEBAR_SCROLL_CLASS, '-mr-1'),
            bodyClassName
          )}
        >
          {children}
        </div>
      ) : null}
    </section>
  )
}
