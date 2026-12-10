import { clampToBounds, SHELL_LAYOUT_BOUNDS } from '@/lib/shell-layout-record'

export type ChatColumnSide = 'left' | 'right'

/**
 * The width after dragging one edge by `dx` pixels. The column is centred, so
 * a width change moves each edge by half of it; doubling the delta keeps the
 * dragged edge under the pointer. Clamped to the stored bounds.
 */
export function chatColumnWidthFromDrag(
  side: ChatColumnSide,
  startWidth: number,
  dx: number
): number {
  return clampToBounds(
    startWidth + (side === 'left' ? -dx * 2 : dx * 2),
    SHELL_LAYOUT_BOUNDS.chatColumnWidth
  )
}

/** One keyboard step on a handle. */
export function stepChatColumnWidth(width: number, delta: number): number {
  return clampToBounds(width + delta, SHELL_LAYOUT_BOUNDS.chatColumnWidth)
}
