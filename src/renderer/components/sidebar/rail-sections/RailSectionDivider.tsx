import { useCallback, useEffect, useRef } from 'react'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'
import type { RailSectionId } from './rail-sections-state'

const KEYBOARD_STEP = 16

export interface RailSectionDividerProps {
  upperId: RailSectionId
  lowerId: RailSectionId
  upperLabel: string
  lowerLabel: string
  value?: number
  disabled?: boolean
  onResize: (delta: number) => void
}

/**
 * Draggable horizontal hairline between two Rail sections. Dragging down
 * gives the upper section more height and the lower one less; ArrowDown and
 * ArrowUp do the same in 16px steps. The adjacent sections keep their
 * combined height and never shrink below the header-plus-one-row minimum.
 */
export function RailSectionDivider({
  upperId,
  lowerId,
  upperLabel,
  lowerLabel,
  value,
  disabled = false,
  onResize
}: RailSectionDividerProps): React.JSX.Element {
  const draggingRef = useRef(false)
  const lastYRef = useRef(0)
  const cleanupRef = useRef<(() => void) | null>(null)
  const onResizeRef = useRef(onResize)
  onResizeRef.current = onResize

  const teardown = useCallback(() => {
    cleanupRef.current?.()
    cleanupRef.current = null
    draggingRef.current = false
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }, [])

  useEffect(() => teardown, [teardown])

  const handleMouseDown = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (disabled) return
    event.preventDefault()
    teardown()
    draggingRef.current = true
    lastYRef.current = event.clientY
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
    const handleMouseMove = (moveEvent: MouseEvent): void => {
      if (!draggingRef.current) return
      const delta = moveEvent.clientY - lastYRef.current
      lastYRef.current = moveEvent.clientY
      if (delta !== 0) onResizeRef.current(delta)
    }
    const handleMouseUp = (): void => teardown()
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    cleanupRef.current = () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      onResize(KEYBOARD_STEP)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      onResize(-KEYBOARD_STEP)
    }
  }

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={`Resize ${upperLabel} and ${lowerLabel} sections`}
      aria-valuenow={value}
      aria-disabled={disabled || undefined}
      tabIndex={disabled ? undefined : 0}
      data-testid={`rail-section-divider-${upperId}-${lowerId}`}
      data-disabled={disabled ? 'true' : undefined}
      title="Drag to resize sections"
      onMouseDown={handleMouseDown}
      onKeyDown={handleKeyDown}
      className={cn(
        'group/rail-divider relative flex h-2 shrink-0 touch-none items-center justify-center',
        disabled ? 'pointer-events-none opacity-40' : 'cursor-row-resize',
        FOCUS_RING_CLASS
      )}
    >
      <div className="mx-2 h-px w-full bg-border transition-colors duration-150 ease-out group-hover/rail-divider:bg-foreground/25 group-focus-visible/rail-divider:bg-foreground/25" />
    </div>
  )
}
