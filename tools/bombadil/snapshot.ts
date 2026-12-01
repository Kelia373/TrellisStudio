/**
 * Single boundary parser turning either the React DOM or the Rune accessibility
 * mirror (`[data-rune-a11y]`) into a normalized `UiState`.
 *
 * All DOM/mirror parsing and accessible-name normalization live here and
 * nowhere else. Keep this module browser-safe (no Node/Bun-only imports).
 */

import {
  compareControls,
  type UiClient,
  type UiControl,
  type UiControlState,
  type UiState
} from './ui-state.ts'

export const RUNE_MIRROR_SELECTOR = '[data-rune-a11y]'
export const RUNE_MENU_SELECTOR = '[data-rune-menu]'

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'checkbox',
  'switch',
  'radio',
  'combobox',
  'textbox',
  'searchbox',
  'slider',
  'spinbutton',
  'treeitem'
])

export const PRESSABLE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'checkbox',
  'switch',
  'radio',
  'treeitem'
])

const CONTROL_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="treeitem"]'
].join(', ')

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]'

const BIDI_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const ACTIVE_SUFFIX = /\s*\(active\)\s*$/i

function cleanText(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.replace(BIDI_MARKS, '').replace(/\s+/g, ' ').trim()
}

/** Normalize a hash route by replacing dynamic entity ids with stable placeholders. */
export function normalizeRoute(hash: string): string {
  const withoutHash = hash.startsWith('#') ? hash.slice(1) : hash
  const pathPart = withoutHash.split('?')[0] ?? ''
  if (!pathPart || pathPart === '/' || pathPart.startsWith('token=')) {
    return '#/'
  }
  const rooted = pathPart.startsWith('/') ? pathPart : `/${pathPart}`
  const normalized = rooted
    .replace(/^\/c\/[^/]+/, '/c/:chat')
    .replace(/^\/p\/[^/]+/, '/p/:project')
    .replace(/^\/automations\/[^/]+/, '/automations/:automation')
    .replace(/\/+$/, '')
  return `#${normalized || '/'}`
}

/** Normalize an accessible name and extract any embedded state markers (such as React's `(active)`). */
export function normalizeControlName(raw: string): { name: string; activeFromName: boolean } {
  const cleaned = cleanText(raw)
  if (!cleaned) return { name: '', activeFromName: false }
  if (ACTIVE_SUFFIX.test(cleaned)) {
    return {
      name: cleaned.replace(ACTIVE_SUFFIX, '').trim(),
      activeFromName: true
    }
  }
  return { name: cleaned, activeFromName: false }
}

export function resolveRole(el: Element): string | null {
  const explicit = el.getAttribute('role')?.trim().toLowerCase()
  if (explicit) return explicit
  const tag = el.tagName.toLowerCase()
  if (tag === 'button') return 'button'
  if (tag === 'a' && el.hasAttribute('href')) return 'link'
  if (tag === 'textarea') return 'textbox'
  if (tag === 'select') return 'combobox'
  if (tag === 'input') {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase()
    if (type === 'hidden') return null
    if (type === 'checkbox') return 'checkbox'
    if (type === 'radio') return 'radio'
    if (type === 'search') return 'searchbox'
    if (type === 'range') return 'slider'
    if (type === 'number') return 'spinbutton'
    if (type === 'button' || type === 'submit' || type === 'reset') return 'button'
    return 'textbox'
  }
  return null
}

function resolveLabelledBy(document: Document, el: Element): string {
  const ids = el.getAttribute('aria-labelledby')?.trim()
  if (!ids) return ''
  const parts: string[] = []
  for (const id of ids.split(/\s+/)) {
    const target = document.getElementById(id)
    const text = cleanText(target?.textContent)
    if (text) parts.push(text)
  }
  return parts.join(' ')
}

function rawAccessibleName(document: Document, el: Element): string {
  const ariaLabel = cleanText(el.getAttribute('aria-label'))
  if (ariaLabel) return ariaLabel
  const labelledBy = resolveLabelledBy(document, el)
  if (labelledBy) return labelledBy
  const text = cleanText(el.textContent)
  if (text) return text
  const placeholder = cleanText(el.getAttribute('placeholder'))
  if (placeholder) return placeholder
  const dataPlaceholder = cleanText(
    el.getAttribute('data-placeholder') ??
      el.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')
  )
  if (dataPlaceholder) return dataPlaceholder
  const title = cleanText(el.getAttribute('title'))
  if (title) return title
  return ''
}

function isHiddenByAttributes(el: Element): boolean {
  let cur: Element | null = el
  while (cur) {
    if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return true
    if (cur.getAttribute('aria-hidden') === 'true') return true
    cur = cur.parentElement
  }
  return false
}

function documentHasLayout(document: Document): boolean {
  const docEl = document.documentElement
  if (docEl && docEl.getBoundingClientRect().width > 0) return true
  const body = document.body
  if (body && body.getBoundingClientRect().width > 0) return true
  return false
}

function isElementVisible(
  el: Element,
  window: Window,
  hasLayout: boolean,
  isMirror: boolean
): boolean {
  if (isHiddenByAttributes(el)) return false
  if (!hasLayout) {
    const inlineStyle = (el as Partial<HTMLElement>).style
    if (inlineStyle?.display === 'none' || inlineStyle?.visibility === 'hidden') return false
    return true
  }
  const rect = el.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) return false
  if (window.innerWidth > 0 && window.innerHeight > 0) {
    if (
      rect.bottom <= 0 ||
      rect.right <= 0 ||
      rect.top >= window.innerHeight ||
      rect.left >= window.innerWidth
    ) {
      return false
    }
  }
  if (isMirror) return true
  try {
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  } catch {
    // Ignore environments without computed style support.
  }
  return true
}

function resolveDialogName(document: Document, dialog: Element): string {
  const ariaLabel = cleanText(dialog.getAttribute('aria-label'))
  if (ariaLabel) return ariaLabel
  const labelledBy = resolveLabelledBy(document, dialog)
  if (labelledBy) return labelledBy
  const heading = dialog.querySelector('h1, h2, h3, h4, [role="heading"]')
  const headingText = cleanText(heading?.textContent)
  if (headingText) return headingText
  return 'Dialog'
}

function collectRoots(document: Document, window: Window): { client: UiClient; roots: Element[] } {
  const mirror = document.querySelector(RUNE_MIRROR_SELECTOR)
  if (mirror) {
    const roots: Element[] = [mirror]
    for (const menu of document.querySelectorAll(RUNE_MENU_SELECTOR)) {
      roots.push(menu)
    }
    return { client: 'rune', roots }
  }
  if (window.location?.pathname?.startsWith('/rune')) {
    return { client: 'rune', roots: [] }
  }
  return { client: 'react', roots: document.body ? [document.body] : [] }
}

function findOpenDialogElement(
  roots: Element[],
  window: Window,
  hasLayout: boolean,
  isMirror: boolean
): Element | null {
  let openDialog: Element | null = null
  for (const root of roots) {
    for (const el of root.querySelectorAll(DIALOG_SELECTOR)) {
      if (isElementVisible(el, window, hasLayout, isMirror)) {
        openDialog = el
      }
    }
  }
  return openDialog
}

function resolveControlState(el: Element, activeFromName: boolean): UiControlState {
  const ariaSelected = el.getAttribute('aria-selected')
  const ariaCurrent = el.getAttribute('aria-current')
  const ariaPressed = el.getAttribute('aria-pressed')
  const selected =
    activeFromName ||
    ariaSelected === 'true' ||
    ariaCurrent === 'page' ||
    ariaCurrent === 'true' ||
    ariaPressed === 'true'

  const ariaExpanded = el.getAttribute('aria-expanded')
  const expanded = ariaExpanded === 'true' ? true : ariaExpanded === 'false' ? false : null

  const ariaChecked = el.getAttribute('aria-checked')
  let checked: boolean | null = null
  if (ariaChecked === 'true') {
    checked = true
  } else if (ariaChecked === 'false') {
    checked = false
  } else if (
    el.tagName.toLowerCase() === 'input' &&
    (el.getAttribute('type') === 'checkbox' || el.getAttribute('type') === 'radio')
  ) {
    checked = Boolean((el as HTMLInputElement).checked)
  }

  const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'

  return { selected, expanded, checked, disabled }
}

function collectControlEntries(
  document: Document,
  window: Window
): {
  client: UiClient
  dialog: string | null
  dialogEl: Element | null
  entries: Array<{ control: UiControl; element: Element }>
} {
  const { client, roots } = collectRoots(document, window)
  const isMirror = client === 'rune'
  const hasLayout = documentHasLayout(document)
  const dialogEl = findOpenDialogElement(roots, window, hasLayout, isMirror)
  const dialog = dialogEl ? resolveDialogName(document, dialogEl) : null

  const entries: Array<{ control: UiControl; element: Element }> = []
  const seenElements = new Set<Element>()

  for (const root of roots) {
    for (const el of root.querySelectorAll(CONTROL_SELECTOR)) {
      if (seenElements.has(el)) continue
      seenElements.add(el)
      if (!isElementVisible(el, window, hasLayout, isMirror)) continue

      const role = resolveRole(el)
      if (!role || !INTERACTIVE_ROLES.has(role)) continue

      const { name, activeFromName } = normalizeControlName(rawAccessibleName(document, el))
      if (!name) continue

      const state = resolveControlState(el, activeFromName)
      entries.push({
        control: { role, name, state },
        element: el
      })
    }
  }

  entries.sort((a, b) => compareControls(a.control, b.control))
  return { client, dialog, dialogEl, entries }
}

function resolveFocusRole(document: Document): string | null {
  const active = document.activeElement
  if (!active || active === document.body || active === document.documentElement) return null
  return resolveRole(active)
}

/**
 * Snapshot the current page (React DOM or Rune `[data-rune-a11y]` mirror) into
 * the canonical normalized `UiState`.
 */
export function snapshotUi(document: Document, window: Window): UiState {
  const { client, dialog, entries } = collectControlEntries(document, window)
  const route = normalizeRoute(window.location?.hash ?? '')
  const focus = resolveFocusRole(document)
  return {
    client,
    route,
    dialog,
    controls: entries.map((entry) => entry.control),
    focus
  }
}

/** True when a control is the Report a bug dialog's Submit button (excluded from all exploration actions). */
export function isExcludedBugReportSubmit(name: string, dialog: string | null): boolean {
  const normalized = cleanText(name).toLowerCase()
  if (
    normalized === 'submit report' ||
    normalized === 'submitting…' ||
    normalized === 'submitting...'
  ) {
    return true
  }
  if (dialog && /report a bug/i.test(dialog) && /\bsubmit\b/i.test(normalized)) {
    return true
  }
  return false
}

/**
 * Find the visible DOM/mirror element matching a normalized `(role, name)` pair,
 * preferring elements inside the active dialog when one is open.
 */
export function findControlElement(
  document: Document,
  window: Window,
  role: string,
  name: string
): HTMLElement | null {
  const { dialog, dialogEl, entries } = collectControlEntries(document, window)
  if (isExcludedBugReportSubmit(name, dialog)) return null

  let fallback: HTMLElement | null = null
  for (const entry of entries) {
    if (entry.control.role !== role || entry.control.name !== name) continue
    if (entry.control.state.disabled) continue
    const el = entry.element
    if (el.tagName.toLowerCase() === 'a' && el.getAttribute('target') === '_blank') continue
    if (typeof (el as HTMLElement).click !== 'function') continue
    const htmlEl = el as HTMLElement
    if (dialogEl?.contains(htmlEl)) return htmlEl
    if (!fallback) fallback = htmlEl
  }
  return fallback
}

/**
 * Return `"role\0name"` keys for visible controls inside the currently open
 * dialog (or `null` when no dialog is open). Keeps modal exploration inside
 * the active dialog instead of clicking behind its backdrop.
 */
export function activeDialogControlKeys(document: Document, window: Window): string[] | null {
  const { client, roots } = collectRoots(document, window)
  if (roots.length === 0) return null
  const isMirror = client === 'rune'
  const hasLayout = documentHasLayout(document)
  const dialogEl = findOpenDialogElement(roots, window, hasLayout, isMirror)
  if (!dialogEl) return null
  const keys: string[] = []
  for (const el of dialogEl.querySelectorAll(CONTROL_SELECTOR)) {
    if (!isElementVisible(el, window, hasLayout, isMirror)) continue
    const role = resolveRole(el)
    if (!role || !INTERACTIVE_ROLES.has(role)) continue
    const { name, activeFromName } = normalizeControlName(rawAccessibleName(document, el))
    if (!name) continue
    const state = resolveControlState(el, activeFromName)
    if (state.disabled) continue
    keys.push(`${role}\u0000${name}`)
  }
  return keys
}

/** Bounding boxes of excluded Report a bug Submit controls, so coordinate clicks never hit them. */
export function excludedSubmitRects(
  document: Document,
  window: Window
): Array<{ left: number; top: number; right: number; bottom: number }> {
  const { client, roots } = collectRoots(document, window)
  if (roots.length === 0) return []
  const isMirror = client === 'rune'
  const hasLayout = documentHasLayout(document)
  const dialogEl = findOpenDialogElement(roots, window, hasLayout, isMirror)
  if (!dialogEl) return []
  const dialog = resolveDialogName(document, dialogEl)
  const rects: Array<{ left: number; top: number; right: number; bottom: number }> = []
  for (const el of dialogEl.querySelectorAll('button, [role="button"], input[type="submit"]')) {
    const { name } = normalizeControlName(rawAccessibleName(document, el))
    if (!isExcludedBugReportSubmit(name, dialog)) continue
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
    }
  }
  return rects
}
