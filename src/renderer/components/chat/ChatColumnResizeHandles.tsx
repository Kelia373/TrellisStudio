import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { chatColumnWidthFromDrag, stepChatColumnWidth } from '@/lib/chat-column'
import { cn } from '@/lib/utils'
import {
  SHELL_LAYOUT_BOUNDS,
  useChatColumnWidth,
  useShellLayoutStore
} from '@/stores/shell-layout-store'

/** Hit width of one edge handle (the visible line is 1px). */
const HANDLE_W = 12
/**
 * Gap between the handle's inner edge and the reading column's text edge.
 * The handle lives entirely in the outer gutter so selecting the first
 * character of a line never lands on the resize hot zone.
 */
export const CHAT_HANDLE_OUTER_GAP = 8
/** Keyboard step for the width preference. */
const STEP = 16

type Side = 'left' | 'right'
type Edges = { left: number; right: number; top: number; height: number }

/**
 * The two drag handles on the chat reading column. Both edges change the same
 * centred width (left out / right out widen by the same amount), so the column
 * stays centred and the reading measure is one number. The rendered width is
 * `min(preference, pane)`, so a split pane or a narrower window compresses the
 * column without rewriting the preference; the handles measure the column as
 * drawn, so they follow that clamp.
 *
 * Keyboard: Left/Right ±16px, Home/End bounds, Enter resets. Double-click also
 * resets. Desktop pointers only; the phone column is always full width.
 *
 * The strips are invisible on purpose: no line appears on hover, only the
 * column-resize cursor. Keyboard focus still shows the focus ring.
 */
export function ChatColumnResizeHandles({
  rootRef
}: {
  rootRef: React.RefObject<HTMLElement | null>
}): React.JSX.Element | null {
  const width = useChatColumnWidth()
  const setChatColumnWidth = useShellLayoutStore((s) => s.setChatColumnWidth)
  const [edges, setEdges] = useState<Edges | null>(null)
  const dragRef = useRef<{ side: Side; startX: number; startWidth: number } | null>(null)
  const frameRef = useRef(0)

  const measure = useCallback((): void => {
    const root = rootRef.current
    const column = root?.querySelector<HTMLElement>('[data-chat-column]')
    const scroll = root?.querySelector<HTMLElement>('[data-chat-scroll]')
    if (!root || !column || !scroll) {
      setEdges(null)
      return
    }
    const rootRect = root.getBoundingClientRect()
    const columnRect = column.getBoundingClientRect()
    const scrollRect = scroll.getBoundingClientRect()
    if (rootRect.width <= 0 || columnRect.width <= 0 || scrollRect.height <= 0) {
      setEdges(null)
      return
    }
    const left = columnRect.left - rootRect.left
    const right = columnRect.right - rootRect.left
    const top = scrollRect.top - rootRect.top
    const height = scrollRect.height
    setEdges((prev) =>
      prev &&
      prev.left === left &&
      prev.right === right &&
      prev.top === top &&
      prev.height === height
        ? prev
        : { left, right, top, height }
    )
  }, [rootRef])

  const schedule = useCallback((): void => {
    cancelAnimationFrame(frameRef.current)
    frameRef.current = requestAnimationFrame(measure)
  }, [measure])

  useLayoutEffect(() => {
    schedule()
    const root = rootRef.current
    if (!root) return
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => schedule())
    observer?.observe(root)
    const column = root.querySelector<HTMLElement>('[data-chat-column]')
    if (column) observer?.observe(column)
    // The transcript column mounts after the empty state / first paint.
    const mutation =
      typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => schedule())
    mutation?.observe(root, { childList: true, subtree: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(frameRef.current)
      observer?.disconnect()
      mutation?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [rootRef, schedule])

  const begin =
    (side: Side) =>
    (event: React.PointerEvent<HTMLButtonElement>): void => {
      if (event.button !== 0) return
      event.preventDefault()
      const handle = event.currentTarget
      if (typeof handle.setPointerCapture === 'function') {
        handle.setPointerCapture(event.pointerId)
      }
      const column = rootRef.current?.querySelector<HTMLElement>('[data-chat-column]')
      const startWidth = column?.getBoundingClientRect().width ?? width
      dragRef.current = { side, startX: event.clientX, startWidth }
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    }

  const move = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const next = chatColumnWidthFromDrag(drag.side, drag.startWidth, event.clientX - drag.startX)
    rootRef.current?.style.setProperty('--chat-column', `${next}px`)
  }

  const end = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    dragRef.current = null
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    // Use the release position: a fast drag can release without a move event.
    setChatColumnWidth(
      chatColumnWidthFromDrag(drag.side, drag.startWidth, event.clientX - drag.startX)
    )
    schedule()
  }

  const cancel = (): void => {
    if (!dragRef.current) return
    dragRef.current = null
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    rootRef.current?.style.setProperty('--chat-column', `${width}px`)
    schedule()
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    const bounds = SHELL_LAYOUT_BOUNDS.chatColumnWidth
    let next: number | null = null
    if (event.key === 'ArrowLeft') next = stepChatColumnWidth(width, -STEP)
    else if (event.key === 'ArrowRight') next = stepChatColumnWidth(width, STEP)
    else if (event.key === 'Home') next = bounds.min
    else if (event.key === 'End') next = bounds.max
    else if (event.key === 'Enter') next = bounds.default
    if (next === null) return
    event.preventDefault()
    setChatColumnWidth(next)
  }

  if (!edges) return null

  const bounds = SHELL_LAYOUT_BOUNDS.chatColumnWidth

  return (
    <div className="pointer-events-none absolute inset-0 z-20">
      {(['left', 'right'] as const).map((side) => (
        // biome-ignore lint/a11y/useSemanticElements: a drag handle is an interactive separator, not a thematic break
        <button
          key={side}
          type="button"
          role="separator"
          aria-orientation="vertical"
          aria-label={side === 'left' ? 'Resize chat column (left)' : 'Resize chat column (right)'}
          aria-valuenow={Math.round(width)}
          aria-valuemin={bounds.min}
          aria-valuemax={bounds.max}
          title="Drag to resize chat"
          className={cn(
            'pointer-coarse:hidden absolute -translate-x-1/2 cursor-col-resize',
            'pointer-events-auto bg-transparent',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-0'
          )}
          data-resize-edge={side}
          style={{
            // The button is centred on `left` via -translate-x-1/2. Offset
            // its centre outward by half its width plus the safe gutter so
            // the entire hit strip stays outside the content column.
            left:
              side === 'left'
                ? edges.left - CHAT_HANDLE_OUTER_GAP - HANDLE_W / 2
                : edges.right + CHAT_HANDLE_OUTER_GAP + HANDLE_W / 2,
            top: edges.top,
            height: edges.height,
            width: HANDLE_W
          }}
          onPointerDown={begin(side)}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={cancel}
          onKeyDown={onKeyDown}
          onDoubleClick={() => setChatColumnWidth(bounds.default)}
        />
      ))}
    </div>
  )
}
