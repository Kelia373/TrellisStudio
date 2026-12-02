import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { useCallback, useEffect, useRef, useState } from 'react'
import { BlockQuote, Note } from '@/components/icons'
import { Kbd } from '@/components/ui/kbd'
import { FOCUS_RING_OVERLAY_CLASS } from '@/components/ui/panel-styles'
import { createSelectionContext, type SelectionContext } from '@/lib/composer/selection-context'
import { logFrontendError } from '@/lib/log-api'
import { isMac } from '@/lib/platform'
import {
  type ExcerptPayload,
  excerptSourceOf,
  startExcerptDrag
} from '@/lib/thread-notes/excerpt-dom'
import { cn } from '@/lib/utils'
import { matchesShortcut, useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { iconPop } from './chat-motion'

/** Marks an element whose text can become a selection context (user and agent bubbles). */
const SOURCE_SELECTOR = '[data-selection-context-source]'
const CODE_BODY_SELECTOR = '[data-streamdown="code-block-body"]'
const SHORTCUT_LABEL = isMac ? '⌘L' : 'Ctrl+L'
const SAVE_SHORTCUT_LABEL = isMac ? '⌘⇧L' : 'Ctrl+Shift+L'
const BUTTON_HEIGHT = 32
const BUTTON_GAP = 6
/** About half the bar width plus a margin: keeps the centred bar inside the list. */
const EDGE_INSET = 90
const BAR_EDGE_INSET = 170

interface MessageSelection {
  context: SelectionContext
  /** The same selection as a note excerpt, with the message it came from. */
  excerpt: ExcerptPayload
  /** Button anchor, relative to the layer: the horizontal centre and the top of the selection. */
  x: number
  top: number
  bottom: number
}

function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

/**
 * The current document selection when both of its ends are inside chat
 * messages of `root`, else null. A selection inside one code block keeps the
 * block's language.
 */
function readMessageSelection(root: HTMLElement, edgeInset = EDGE_INSET): MessageSelection | null {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  const start = elementOf(range.startContainer)
  const end = elementOf(range.endContainer)
  if (!start || !end || !root.contains(start) || !root.contains(end)) return null
  const startSource = start.closest(SOURCE_SELECTOR)
  const endSource = end.closest(SOURCE_SELECTOR)
  if (!startSource || !endSource || !root.contains(startSource) || !root.contains(endSource)) {
    return null
  }
  if (start.closest('[contenteditable="true"]') || end.closest('[contenteditable="true"]')) {
    return null
  }
  const codeBody = start.closest(CODE_BODY_SELECTOR)
  const language =
    codeBody && codeBody === end.closest(CODE_BODY_SELECTOR)
      ? (codeBody.getAttribute('data-language') ?? '')
      : undefined
  const context = createSelectionContext(selection.toString(), language)
  if (!context) return null
  // jsdom has no Range#getBoundingClientRect; the start element is a fine fallback.
  const rect =
    typeof range.getBoundingClientRect === 'function'
      ? range.getBoundingClientRect()
      : start.getBoundingClientRect()
  const layer = root.getBoundingClientRect()
  const centre = rect.left + rect.width / 2 - layer.left
  return {
    context,
    excerpt: {
      text: context.text,
      isCode: context.language !== undefined,
      source: excerptSourceOf(range)
    },
    x:
      layer.width > edgeInset * 2
        ? Math.min(Math.max(centre, edgeInset), layer.width - edgeInset)
        : centre,
    top: rect.top - layer.top,
    bottom: rect.bottom - layer.top
  }
}

/** Cmd+L / Ctrl+L adds to context; with Shift it saves to Notes. */
function selectionShortcut(event: KeyboardEvent): 'add' | 'save' | null {
  if (event.key.toLowerCase() !== 'l' || event.altKey) return null
  const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (!mod) return null
  return event.shiftKey ? 'save' : 'add'
}

function isBoundAppShortcut(event: KeyboardEvent): boolean {
  const { shortcuts } = useKeyboardShortcutsStore.getState()
  return Object.values(shortcuts).some((s) => matchesShortcut(event, s.customKey ?? s.defaultKey))
}

interface SelectionContextLayerProps {
  /** Adds the selection to the composer. Without it the layer is a plain container. */
  onAdd?: (context: SelectionContext) => void
  /** Saves the selection as a note on this chat; also lets it be dragged into the Notes panel. */
  onSaveNote?: (excerpt: ExcerptPayload) => void
  /** Who a dragged excerpt is attributed to, and which chat it belongs to. */
  noteDrag?: { chatId: string; authorOf: (role: 'user' | 'agent') => string }
  className?: string
  children: React.ReactNode
}

/**
 * Container for the message list that turns selected message text into a
 * selection context or a note. With a pointer selection it floats an
 * "Add to context | Save to Notes" bar near the selection; Cmd+L / Ctrl+L
 * adds the selection from the keyboard and Cmd+Shift+L / Ctrl+Shift+L saves
 * it. Touch selections get no floating bar (the OS selection menu owns that
 * space), but the shortcuts still work. A selection can also be dragged out
 * onto the Notes panel.
 */
export function SelectionContextLayer({
  onAdd,
  onSaveNote,
  noteDrag,
  className,
  children
}: SelectionContextLayerProps): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const reduced = useReducedMotion() ?? false
  const [current, setCurrent] = useState<MessageSelection | null>(null)
  const pointerRef = useRef<{ down: boolean; type: string }>({ down: false, type: 'mouse' })
  const enabled = onAdd !== undefined || onSaveNote !== undefined
  const both = onAdd !== undefined && onSaveNote !== undefined
  const edgeInset = both ? BAR_EDGE_INSET : EDGE_INSET

  const refresh = useCallback(() => {
    const root = rootRef.current
    const pointer = pointerRef.current
    if (!root || pointer.down || pointer.type === 'touch') {
      setCurrent(null)
      return
    }
    setCurrent(readMessageSelection(root, edgeInset))
  }, [edgeInset])

  const add = useCallback(
    (selection: MessageSelection | null, via: 'button' | 'shortcut'): boolean => {
      if (!selection || !onAdd) return false
      onAdd(selection.context)
      document.getSelection()?.removeAllRanges()
      setCurrent(null)
      void logFrontendError({
        level: 'info',
        source: 'SelectionContextLayer',
        message: `Selection context requested via ${via}`
      })
      return true
    },
    [onAdd]
  )

  const save = useCallback(
    (selection: MessageSelection | null, via: 'button' | 'shortcut'): boolean => {
      if (!selection || !onSaveNote) return false
      onSaveNote(selection.excerpt)
      document.getSelection()?.removeAllRanges()
      setCurrent(null)
      void logFrontendError({
        level: 'info',
        source: 'SelectionContextLayer',
        message: `Save to Notes requested via ${via}`
      })
      return true
    },
    [onSaveNote]
  )

  useEffect(() => {
    if (!enabled) return
    const root = rootRef.current
    if (!root) return
    let frame = 0
    const schedule = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(refresh)
    }
    const onPointerDown = (event: PointerEvent): void => {
      // A press on the button itself must not hide it before its click lands.
      if ((event.target as Element | null)?.closest?.('[data-selection-context-add]')) return
      pointerRef.current = { down: true, type: event.pointerType || 'mouse' }
      setCurrent(null)
    }
    const onPointerUp = (event: PointerEvent): void => {
      if (!pointerRef.current.down) return
      pointerRef.current = { down: false, type: event.pointerType || pointerRef.current.type }
      schedule()
    }
    const onSelectionChange = (): void => {
      if (pointerRef.current.down) return
      refresh()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const action = selectionShortcut(event)
      if (!action || isBoundAppShortcut(event)) return
      const rootNow = rootRef.current
      if (!rootNow) return
      const selection = readMessageSelection(rootNow)
      const done = action === 'add' ? add(selection, 'shortcut') : save(selection, 'shortcut')
      if (!done) return
      event.preventDefault()
      event.stopPropagation()
    }
    const onDragStart = (event: DragEvent): void => {
      if (!onSaveNote || !noteDrag || !event.dataTransfer) return
      const selection = readMessageSelection(root)
      if (!selection) return
      const { excerpt } = selection
      startExcerptDrag(event.dataTransfer, {
        ...excerpt,
        chatId: noteDrag.chatId,
        author: excerpt.source ? noteDrag.authorOf(excerpt.source.role) : undefined
      })
      setCurrent(null)
    }
    root.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('pointerup', onPointerUp)
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown)
    root.addEventListener('dragstart', onDragStart)
    root.addEventListener('scroll', schedule, true)
    return () => {
      root.removeEventListener('dragstart', onDragStart)
      cancelAnimationFrame(frame)
      root.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('pointerup', onPointerUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown)
      root.removeEventListener('scroll', schedule, true)
    }
  }, [enabled, refresh, add, save, onSaveNote, noteDrag])

  const pop = iconPop(reduced)
  const placeBelow = current !== null && current.top < BUTTON_HEIGHT + BUTTON_GAP
  return (
    <div ref={rootRef} className={className}>
      {children}
      <AnimatePresence>
        {enabled && current && (
          <motion.div
            key="add-to-context"
            className="pointer-events-none absolute z-30"
            style={{
              left: current.x,
              x: '-50%',
              top: placeBelow
                ? current.bottom + BUTTON_GAP
                : current.top - BUTTON_HEIGHT - BUTTON_GAP
            }}
            initial={pop.initial}
            animate={pop.animate}
            exit={pop.exit}
            transition={pop.transition}
          >
            <div
              data-selection-context-add=""
              className={cn(
                'pointer-events-auto inline-flex h-8 items-stretch overflow-hidden rounded-lg border border-border',
                'bg-popover text-xs font-medium text-popover-foreground shadow-md'
              )}
            >
              {onAdd && (
                <SelectionAction
                  label="Add to context"
                  shortcut={SHORTCUT_LABEL}
                  icon={
                    <BlockQuote
                      size={14}
                      className="shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  }
                  onClick={() => add(current, 'button')}
                />
              )}
              {both && <span aria-hidden="true" className="my-1.5 w-[0.5px] shrink-0 bg-border" />}
              {onSaveNote && (
                <SelectionAction
                  label="Save to Notes"
                  shortcut={SAVE_SHORTCUT_LABEL}
                  icon={
                    <Note size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                  }
                  onClick={() => save(current, 'button')}
                />
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function SelectionAction({
  label,
  shortcut,
  icon,
  onClick
}: {
  label: string
  shortcut: string
  icon: React.ReactNode
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={`${label} (${shortcut})`}
      // Keep the selection: a mousedown on the button would collapse it.
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        'relative inline-flex items-center gap-1.5 whitespace-nowrap px-2.5',
        // The 6% foreground hover wash, flattened over the popover: a bare
        // `bg-foreground/[0.06]` replaces the solid fill and lets the
        // selected text show through the floating bar.
        'transition-colors hover:bg-[color-mix(in_oklab,oklch(var(--popover)),oklch(var(--foreground))_6%)]',
        // The bar clips its children, so the ring is drawn inset.
        FOCUS_RING_OVERLAY_CLASS
      )}
    >
      {icon}
      <span>{label}</span>
      <Kbd className="px-1 py-px">{shortcut}</Kbd>
    </button>
  )
}
