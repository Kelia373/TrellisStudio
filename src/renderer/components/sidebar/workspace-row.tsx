import type { KeyboardEvent, ReactNode } from 'react'
import { ChevronDown, ChevronRight } from '@/components/icons'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'

export interface WorkspaceRowToggle {
  expanded: boolean
  onToggle: () => void
  /** Accessible name, e.g. `Hide chats in Alpha`. */
  label: string
  controlsId?: string
  testId?: string
  className?: string
  disabled?: boolean
}

export interface WorkspaceRowProps {
  testId?: string
  /** Marks the row container as `[data-project-row]` (project sidebar contract). */
  dataProjectRow?: boolean
  active?: boolean
  className?: string
  iconClassName?: string
  /** Primary accessible name of the row (avatar/name restore action). */
  ariaLabel: string
  onActivate?: () => void
  onActivateKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void
  onContextMenu?: (event: React.MouseEvent) => void
  /** Icon or avatar; it must not swap into the collapse control. */
  icon: ReactNode
  /** Row text/content. Non-interactive so the primary row button receives clicks. */
  children?: ReactNode
  /** Trailing marks/actions rendered above the primary button. */
  trailing?: ReactNode
  /** Standalone collapse/expand control, separated from the row activation. */
  toggle?: WorkspaceRowToggle
}

/**
 * Shared workspace row primitive for project and Bot sidebars.
 *
 * Single responsibility split (Item #240):
 * - Clicking the avatar/icon/name activates the row (restores the workspace);
 * - Clicking the separate chevron only toggles the nested chat list.
 *
 * The primary button sits underneath the content (absolute inset) so sibling
 * controls (toggle, row actions, status marks) are never nested buttons.
 */
export function WorkspaceRow({
  testId,
  dataProjectRow = false,
  active = false,
  className,
  iconClassName,
  ariaLabel,
  onActivate,
  onActivateKeyDown,
  onContextMenu,
  icon,
  children,
  trailing,
  toggle
}: WorkspaceRowProps): React.JSX.Element {
  return (
    <div
      data-testid={testId}
      {...(dataProjectRow ? { 'data-project-row': '' } : {})}
      data-active={active || undefined}
      onContextMenu={onContextMenu}
      className={cn('group relative flex w-full items-center rounded-lg', className)}
    >
      {/* The row's own control fills it, under content that lets pointer events through. */}
      <button
        type="button"
        onClick={onActivate}
        onKeyDown={onActivateKeyDown}
        aria-current={active ? 'page' : undefined}
        aria-label={ariaLabel}
        className={cn(
          'absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-inset',
          FOCUS_RING_CLASS
        )}
      />
      <span
        data-rail-icon-column
        aria-hidden="true"
        className={cn('pointer-events-none relative shrink-0', iconClassName)}
      >
        {icon}
      </span>
      {children}
      {trailing}
      {toggle && !toggle.disabled ? (
        <button
          type="button"
          data-testid={toggle.testId}
          onClick={(event) => {
            event.stopPropagation()
            toggle.onToggle()
          }}
          aria-expanded={toggle.expanded}
          aria-controls={toggle.expanded ? toggle.controlsId : undefined}
          aria-label={toggle.label}
          className={cn(
            'relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground',
            'transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
            FOCUS_RING_CLASS,
            toggle.className
          )}
        >
          {toggle.expanded ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" />
          )}
        </button>
      ) : null}
    </div>
  )
}
