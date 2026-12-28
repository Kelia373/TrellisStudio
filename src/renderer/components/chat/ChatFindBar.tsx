/**
 * Edge / Orca-style floating "Find in chat" bar (`Ctrl+F` / `⌘F`).
 *
 * - Floats cleanly at the top-right of the chat canvas (zero layout shift).
 * - Uses the CSS Custom Highlight API (`CSS.highlights`) when available so
 *   matching never mutates React's virtualized DOM tree; falls back cleanly to
 *   reversible `<mark data-chat-find-mark>` wrappers in environments without
 *   `CSS.highlights` (e.g. jsdom unit tests).
 * - Supports live match counting (`current/total`, `0/0`), `Enter` /
 *   `Shift+Enter` and `∧` / `∨` wrap-around navigation with smooth scroll, and
 *   `Esc` / `×` dismissal with immediate highlight cleanup.
 */

import { type KeyboardEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, X } from '@/components/icons'
import {
  BAND_FOCUS_CLASS,
  FOCUS_RING_CLASS,
  INNER_FIELD_FOCUS_CLASS
} from '@/components/ui/panel-styles'
import type { SessionId } from '@/lib/acp-api'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'

const HIGHLIGHT_NAME = 'trellis-chat-find'
const ACTIVE_HIGHLIGHT_NAME = 'trellis-chat-find-active'
const STYLE_ELEMENT_ATTR = 'data-trellis-chat-find-style'

const SKIP_ANCESTOR_SELECTOR =
  'script, style, noscript, svg, button, input, textarea, [hidden], [aria-hidden="true"], [data-state="closed"], [data-chat-find-bar], [data-chat-canvas-menu]'

interface FindMatchLocation {
  node: Text
  start: number
  end: number
}

interface HighlightRegistryLike {
  set: (name: string, highlight: unknown) => void
  delete: (name: string) => void
}

type HighlightCtor = new (...ranges: Range[]) => unknown

function getCssHighlightRuntime(): {
  registry: HighlightRegistryLike
  HighlightClass: HighlightCtor
} | null {
  if (typeof globalThis === 'undefined') return null
  const cssObj = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS
  const HighlightClass = (globalThis as { Highlight?: HighlightCtor }).Highlight
  if (!cssObj?.highlights || typeof HighlightClass !== 'function') return null
  return { registry: cssObj.highlights, HighlightClass }
}

function ensureCssHighlightStyle(): void {
  if (typeof document === 'undefined') return
  if (document.head.querySelector(`style[${STYLE_ELEMENT_ATTR}]`)) return
  const style = document.createElement('style')
  style.setAttribute(STYLE_ELEMENT_ATTR, '')
  style.textContent = [
    `::highlight(${HIGHLIGHT_NAME}) { background-color: oklch(0.78 0.14 85 / 0.30); color: inherit; }`,
    `::highlight(${ACTIVE_HIGHLIGHT_NAME}) { background-color: oklch(0.76 0.16 75 / 0.68); color: oklch(0.16 0.02 85); }`
  ].join('\n')
  document.head.appendChild(style)
}

function collectTextMatches(scope: HTMLElement, query: string): FindMatchLocation[] {
  const needle = query.toLowerCase()
  if (!needle) return []
  const matches: FindMatchLocation[] = []
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue?.trim()) return NodeFilter.FILTER_REJECT
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      if (parent.closest(SKIP_ANCESTOR_SELECTOR)) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    }
  })

  let current = walker.nextNode()
  while (current) {
    const textNode = current as Text
    const haystack = textNode.nodeValue?.toLowerCase() ?? ''
    let from = 0
    while (from <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, from)
      if (idx === -1) break
      matches.push({ node: textNode, start: idx, end: idx + needle.length })
      from = idx + needle.length
    }
    current = walker.nextNode()
  }
  return matches
}

function scrollRangeIntoView(range: Range, scroller: HTMLElement | null): void {
  const rect =
    typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null
  if (scroller && rect && rect.height > 0) {
    const scrollerRect = scroller.getBoundingClientRect()
    const targetTop =
      scroller.scrollTop + (rect.top - scrollerRect.top) - scrollerRect.height / 2 + rect.height / 2
    if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
      return
    }
    scroller.scrollTop = Math.max(0, targetTop)
    return
  }
  const el =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement
  if (el && typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }
}

function unwrapDomMarks(marks: HTMLElement[]): void {
  const touchedParents = new Set<Node>()
  for (const mark of marks) {
    const parent = mark.parentNode
    if (!parent) continue
    const text = document.createTextNode(mark.textContent ?? '')
    parent.replaceChild(text, mark)
    touchedParents.add(parent)
  }
  for (const parent of touchedParents) {
    if (typeof parent.normalize === 'function') parent.normalize()
  }
}

function applyDomMarks(matches: FindMatchLocation[], activeIndex: number): HTMLElement[] {
  const byNode = new Map<Text, Array<{ start: number; end: number; matchIndex: number }>>()
  matches.forEach((m, matchIndex) => {
    const bucket = byNode.get(m.node) ?? []
    bucket.push({ start: m.start, end: m.end, matchIndex })
    byNode.set(m.node, bucket)
  })

  const created = new Array<HTMLElement>(matches.length)
  for (const [textNode, nodeMatches] of byNode) {
    const parent = textNode.parentNode
    if (!parent) continue
    const value = textNode.nodeValue ?? ''
    const fragment = document.createDocumentFragment()
    let cursor = 0
    for (const item of nodeMatches) {
      if (item.start > cursor) {
        fragment.appendChild(document.createTextNode(value.slice(cursor, item.start)))
      }
      const mark = document.createElement('mark')
      mark.setAttribute('data-chat-find-mark', 'true')
      const isActive = item.matchIndex === activeIndex
      mark.setAttribute('data-chat-find-active', isActive ? 'true' : 'false')
      mark.className = isActive
        ? 'rounded-[2px] bg-warning/70 text-foreground ring-1 ring-warning'
        : 'rounded-[2px] bg-warning/30 text-inherit'
      mark.textContent = value.slice(item.start, item.end)
      fragment.appendChild(mark)
      created[item.matchIndex] = mark
      cursor = item.end
    }
    if (cursor < value.length) {
      fragment.appendChild(document.createTextNode(value.slice(cursor)))
    }
    parent.replaceChild(fragment, textNode)
  }
  return created.filter(Boolean)
}

export interface ChatFindBarProps {
  open: boolean
  /** Incrementing nonce re-focuses and selects the search input when already open (e.g. `Ctrl+F`). */
  focusNonce?: number
  containerRef: RefObject<HTMLElement | null>
  sessionId: SessionId
  onClose: () => void
}

export function ChatFindBar({
  open,
  focusNonce = 0,
  containerRef,
  sessionId,
  onClose
}: ChatFindBarProps): React.JSX.Element | null {
  const [query, setQuery] = useState('')
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const rangesRef = useRef<Range[]>([])
  const marksRef = useRef<HTMLElement[]>([])
  const messageCount = useAcpStore((s) => s.messages[sessionId]?.length ?? 0)

  const clearHighlights = useCallback(() => {
    const runtime = getCssHighlightRuntime()
    if (runtime) {
      runtime.registry.delete(HIGHLIGHT_NAME)
      runtime.registry.delete(ACTIVE_HIGHLIGHT_NAME)
    }
    if (marksRef.current.length > 0) {
      unwrapDomMarks(marksRef.current)
      marksRef.current = []
    }
    rangesRef.current = []
  }, [])

  const applyActiveHighlight = useCallback(
    (index: number, shouldScroll: boolean) => {
      const runtime = getCssHighlightRuntime()
      const scroller =
        containerRef.current?.querySelector<HTMLElement>('[data-chat-scroll]') ?? null
      if (runtime) {
        const activeRange = rangesRef.current[index]
        if (activeRange) {
          runtime.registry.set(ACTIVE_HIGHLIGHT_NAME, new runtime.HighlightClass(activeRange))
          if (shouldScroll) scrollRangeIntoView(activeRange, scroller)
        } else {
          runtime.registry.delete(ACTIVE_HIGHLIGHT_NAME)
        }
        return
      }
      marksRef.current.forEach((mark, idx) => {
        const isActive = idx === index
        mark.setAttribute('data-chat-find-active', isActive ? 'true' : 'false')
        mark.className = isActive
          ? 'rounded-[2px] bg-warning/70 text-foreground ring-1 ring-warning'
          : 'rounded-[2px] bg-warning/30 text-inherit'
      })
      const activeMark = marksRef.current[index]
      if (shouldScroll && activeMark && typeof activeMark.scrollIntoView === 'function') {
        activeMark.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    },
    [containerRef]
  )

  // Focus & select whenever opened or re-triggered via Ctrl+F.
  useEffect(() => {
    if (!open) return
    void focusNonce
    const input = inputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [open, focusNonce])

  // Clear highlights & query when closed or switching sessions.
  useEffect(() => {
    void sessionId
    if (!open) {
      clearHighlights()
      setMatchCount(0)
      setActiveIndex(0)
      return
    }
    return () => {
      clearHighlights()
    }
  }, [open, sessionId, clearHighlights])

  // Re-run search whenever query, visibility, session, or message list changes.
  useEffect(() => {
    void sessionId
    void messageCount
    clearHighlights()
    if (!open) return
    const trimmed = query.trim()
    if (!trimmed) {
      setMatchCount(0)
      setActiveIndex(0)
      return
    }
    const root = containerRef.current
    if (!root) return
    const scope = root.querySelector<HTMLElement>('[data-chat-scroll]') ?? root
    const matches = collectTextMatches(scope, trimmed)
    setMatchCount(matches.length)
    if (matches.length === 0) {
      setActiveIndex(0)
      return
    }

    const nextIndex = 0
    setActiveIndex(nextIndex)

    const runtime = getCssHighlightRuntime()
    if (runtime) {
      ensureCssHighlightStyle()
      const ranges = matches.map((match) => {
        const range = document.createRange()
        range.setStart(match.node, match.start)
        range.setEnd(match.node, match.end)
        return range
      })
      rangesRef.current = ranges
      runtime.registry.set(HIGHLIGHT_NAME, new runtime.HighlightClass(...ranges))
      runtime.registry.set(ACTIVE_HIGHLIGHT_NAME, new runtime.HighlightClass(ranges[nextIndex]))
      scrollRangeIntoView(ranges[nextIndex], scope)
    } else {
      const marks = applyDomMarks(matches, nextIndex)
      marksRef.current = marks
      const first = marks[nextIndex]
      if (first && typeof first.scrollIntoView === 'function') {
        first.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    }

    return () => {
      clearHighlights()
    }
  }, [open, query, sessionId, messageCount, containerRef, clearHighlights])

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matchCount <= 0) return
      setActiveIndex((current) => {
        const next = (current + delta + matchCount) % matchCount
        applyActiveHighlight(next, true)
        return next
      })
    },
    [matchCount, applyActiveHighlight]
  )

  const handleClose = useCallback(() => {
    clearHighlights()
    setQuery('')
    setMatchCount(0)
    setActiveIndex(0)
    onClose()
  }, [clearHighlights, onClose])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      handleClose()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      stepMatch(event.shiftKey ? -1 : 1)
    }
  }

  if (!open) return null

  const hasQuery = query.trim().length > 0
  const counterLabel = matchCount > 0 ? `${activeIndex + 1}/${matchCount}` : '0/0'

  return (
    <section
      aria-label="在聊天中查找"
      data-chat-find-bar=""
      data-testid="chat-find-bar"
      className={cn(
        BAND_FOCUS_CLASS,
        'absolute top-2.5 right-4 z-30 flex h-9 items-center gap-1 rounded-xl border border-border bg-popover/95 pr-1.5 pl-3 shadow-lg backdrop-blur-md',
        'animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none'
      )}
    >
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="在聊天中查找"
        aria-label="在聊天中查找"
        data-testid="chat-find-input"
        className={cn(
          'w-44 bg-transparent text-xs leading-4 text-foreground placeholder:text-muted-foreground pointer-coarse:text-base',
          INNER_FIELD_FOCUS_CLASS
        )}
      />
      <span
        data-testid="chat-find-count"
        aria-live="polite"
        className={cn(
          'min-w-8 select-none text-right text-xs tabular-nums',
          hasQuery && matchCount === 0 ? 'text-destructive/80' : 'text-muted-foreground'
        )}
      >
        {counterLabel}
      </span>
      <span aria-hidden="true" className="mx-1 h-4 w-[0.5px] bg-border" />
      <button
        type="button"
        aria-label="上一个匹配"
        title="上一个匹配 (Shift+Enter)"
        data-testid="chat-find-prev"
        disabled={matchCount === 0}
        onClick={() => stepMatch(-1)}
        className={cn(
          'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground disabled:pointer-events-none disabled:opacity-40',
          FOCUS_RING_CLASS
        )}
      >
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label="下一个匹配"
        title="下一个匹配 (Enter)"
        data-testid="chat-find-next"
        disabled={matchCount === 0}
        onClick={() => stepMatch(1)}
        className={cn(
          'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground disabled:pointer-events-none disabled:opacity-40',
          FOCUS_RING_CLASS
        )}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <span aria-hidden="true" className="mx-1 h-4 w-[0.5px] bg-border" />
      <button
        type="button"
        aria-label="关闭查找"
        title="关闭 (Esc)"
        data-testid="chat-find-close"
        onClick={handleClose}
        className={cn(
          'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
          FOCUS_RING_CLASS
        )}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </section>
  )
}
