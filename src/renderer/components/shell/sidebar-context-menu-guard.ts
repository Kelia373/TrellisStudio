/**
 * Shared bubble-phase `onContextMenu` guard for left & right sidebar surfaces.
 *
 * - Editable inputs (`<input>`, `<textarea>`, `[contenteditable="true"]`): let
 *   the event propagate untouched so Copy/Cut/Paste/Select All works normally.
 * - Inner custom context menus (e.g. Radix `<ContextMenuTrigger>` on project
 *   rows, bot rows, open items, chats, explorer files): already call
 *   `preventDefault()` before bubbling here, so leave them alone.
 * - Everything else (blank areas, headers, closed items, plain rows): call
 *   `preventDefault()` and `stopPropagation()` to suppress both the native
 *   WebView2 menu and the app-root `<GlobalContextMenu>`.
 */

import type { MouseEvent } from 'react'

export function isEditableContextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'))
}

export function suppressSidebarContextMenu(event: MouseEvent): void {
  if (isEditableContextTarget(event.target)) return
  if (event.defaultPrevented) return
  event.preventDefault()
  event.stopPropagation()
}
