/**
 * The chat side of thread notes, used by the message list: saving a
 * selection, tinting saved excerpts in their bubbles, and scrolling to (and
 * pulsing) an excerpt when the Notes panel or the rail asks.
 */
import type { Virtualizer } from '@tanstack/react-virtual'
import { useReducedMotion } from 'framer-motion'
import { useCallback, useEffect, useId, useRef } from 'react'
import { toast } from 'sonner'
import { NOTE_HUE } from '@/components/chat/NoteChip'
import { openNotesTab } from '@/components/shell/column-tab-focus'
import { useAgentDisplayName } from '@/hooks/use-agent-display-name'
import { logFrontendError } from '@/lib/log-api'
import { type ExcerptPayload, findExcerptRange } from '@/lib/thread-notes/excerpt-dom'
import type { NoteColor, NoteSourceState, ThreadNote } from '@/lib/thread-notes/note-model'
import { useAcpStore } from '@/stores/acp-store'
import { findThreadNote, useThreadNotesStore } from '@/stores/thread-notes-store'
import type { TimelineItem, TurnTimelineItem } from '../chat-timeline'

/** Index of the timeline row that holds `messageId` (directly or inside a turn's activity), or -1. */
export function timelineIndexOfMessage(
  items: readonly TurnTimelineItem[],
  messageId: string
): number {
  const holds = (item: TimelineItem | TurnTimelineItem): boolean =>
    item.kind === 'activity'
      ? item.items.some(holds)
      : item.kind === 'message' && item.message.id === messageId
  return items.findIndex(holds)
}

/** `[data-chat-message-id="…"]` for one message, escaped. */
function bubbleSelector(messageId: string): string {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(messageId)
      : messageId.replace(/["\\]/g, '\\$&')
  return `[data-chat-message-id="${escaped}"]`
}

/**
 * In-chat note highlights. Each mounted chat list registers the ranges of the
 * excerpts it shows; the union per hue is published to the CSS Custom
 * Highlight API (`::highlight(troupe-note-<hue>)` in index.css), so the
 * rendered message DOM is never touched. Where the API is missing the tint is
 * skipped; the rail and the jump pulse still work.
 */

type HighlightColor = Exclude<NoteColor, 'neutral'>
const COLORS: readonly HighlightColor[] = ['amber', 'violet', 'blue', 'emerald']

const owners = new Map<string, Map<HighlightColor, Range[]>>()

interface HighlightRegistryLike {
  set: (name: string, value: unknown) => void
  delete: (name: string) => void
}

function registry(): HighlightRegistryLike | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS
  const Ctor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
  return css?.highlights && Ctor ? css.highlights : null
}

function highlightsSupported(): boolean {
  return registry() !== null
}

function publish(): void {
  const reg = registry()
  if (!reg) return
  const Ctor = (globalThis as unknown as { Highlight: new (...ranges: Range[]) => unknown })
    .Highlight
  for (const color of COLORS) {
    const ranges: Range[] = []
    for (const byColor of owners.values()) ranges.push(...(byColor.get(color) ?? []))
    const name = `troupe-note-${color}`
    if (ranges.length === 0) reg.delete(name)
    else reg.set(name, new Ctor(...ranges))
  }
}

/** Replace one chat list's highlight ranges. */
function setNoteHighlights(owner: string, ranges: Map<NoteColor, Range[]>): void {
  const next = new Map<HighlightColor, Range[]>()
  for (const [color, list] of ranges) {
    if (color !== 'neutral' && list.length > 0) next.set(color, list)
  }
  if (next.size === 0 && !owners.has(owner)) return
  if (next.size === 0) owners.delete(owner)
  else owners.set(owner, next)
  publish()
}

function clearNoteHighlights(owner: string): void {
  if (owners.delete(owner)) publish()
}

const PULSE_MS = 600
/** Reduced motion: a static ring held long enough to be found. */
const STATIC_PULSE_MS = 1200

/**
 * Pulse an excerpt: line-box rects over `range` inside the message's
 * positioned row, else a ring round `bubble`. Removes itself.
 */
function pulseExcerpt(
  bubble: HTMLElement,
  range: Range | null,
  hueVar: string,
  reduced: boolean
): void {
  const duration = reduced ? STATIC_PULSE_MS : PULSE_MS
  const row = bubble.closest('[data-message-id]') as HTMLElement | null
  const rects =
    range && typeof range.getClientRects === 'function' ? [...range.getClientRects()] : []
  if (row && rects.length > 0 && getComputedStyle(row).position !== 'static') {
    const base = row.getBoundingClientRect()
    const layer = document.createElement('div')
    layer.setAttribute('aria-hidden', 'true')
    layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:1'
    layer.style.setProperty('--note-hue', hueVar)
    for (const rect of rects) {
      if (rect.width === 0 || rect.height === 0) continue
      const box = document.createElement('div')
      box.className = 'note-pulse-rect'
      box.style.left = `${rect.left - base.left - 1}px`
      box.style.top = `${rect.top - base.top}px`
      box.style.width = `${rect.width + 2}px`
      box.style.height = `${rect.height}px`
      layer.appendChild(box)
    }
    row.appendChild(layer)
    window.setTimeout(() => layer.remove(), duration)
    return
  }
  bubble.style.setProperty('--note-hue', hueVar)
  bubble.removeAttribute('data-note-pulse')
  // Restart the animation when the same bubble is pulsed twice in a row.
  void bubble.offsetWidth
  bubble.setAttribute('data-note-pulse', '')
  window.setTimeout(() => bubble.removeAttribute('data-note-pulse'), duration)
}

/**
 * Tint each live excerpt inside its mounted source bubble. Rows mount and
 * unmount as the virtualized list scrolls and agent text streams in, so the
 * ranges are rebuilt (once per frame at most) whenever the list's DOM changes.
 */
export function useThreadNoteHighlights(
  root: HTMLElement | null,
  notes: readonly ThreadNote[],
  sources: ReadonlyMap<string, NoteSourceState>
): void {
  const owner = useId()
  useEffect(() => {
    const live = notes.filter(
      (n) => n.kind === 'excerpt' && n.excerpt && sources.get(n.id)?.status === 'live'
    )
    if (!root || live.length === 0 || !highlightsSupported()) {
      clearNoteHighlights(owner)
      return
    }
    const apply = (): void => {
      const byColor = new Map<NoteColor, Range[]>()
      for (const note of live) {
        const source = sources.get(note.id)
        if (source?.status !== 'live' || !note.excerpt) continue
        for (const bubble of root.querySelectorAll<HTMLElement>(bubbleSelector(source.messageId))) {
          const range = findExcerptRange(bubble, note.excerpt, note.sourceOffset)
          if (!range) continue
          const list = byColor.get(note.color) ?? []
          list.push(range)
          byColor.set(note.color, list)
        }
      }
      setNoteHighlights(owner, byColor)
    }
    let frame = 0
    const schedule = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(apply)
    }
    apply()
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      clearNoteHighlights(owner)
    }
  }, [root, notes, sources, owner])
}

/** Frames to wait for the target row to mount after the virtualizer scrolls. */
const MOUNT_FRAMES = 60
/** Time a smooth scroll gets before the pulse plays where the excerpt landed. */
const SMOOTH_SETTLE_MS = 320

/**
 * Answer the Notes panel's jump requests for this chat: bring the source
 * message into view (through the virtualizer when its row is not mounted),
 * centre it, and pulse the excerpt. Reduced motion scrolls at once and holds a
 * static ring.
 */
export function useNoteJump(
  sessionId: string,
  items: readonly TurnTimelineItem[],
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  viewportEl: HTMLElement | null
): void {
  const reduced = useReducedMotion() ?? false
  const request = useThreadNotesStore((s) =>
    s.jumpRequest?.chatId === sessionId ? s.jumpRequest : null
  )
  const itemsRef = useRef(items)
  itemsRef.current = items
  // Settling the request re-renders with no request; the scheduled frame and
  // pulse must outlive that, so they live in refs cleared only on unmount.
  const frameRef = useRef(0)
  const timerRef = useRef(0)
  useEffect(
    () => () => {
      cancelAnimationFrame(frameRef.current)
      window.clearTimeout(timerRef.current)
    },
    []
  )

  useEffect(() => {
    if (!request || !viewportEl) return
    const note = findThreadNote(request.noteId)
    const messageId = note?.sourceMessageId
    if (!note || !messageId) return
    useThreadNotesStore.getState().settleRequest('jump', request.nonce)
    cancelAnimationFrame(frameRef.current)
    window.clearTimeout(timerRef.current)
    let frames = 0
    const behavior: ScrollBehavior = reduced ? 'auto' : 'smooth'
    const land = (bubble: HTMLElement): void => {
      const range = note.excerpt ? findExcerptRange(bubble, note.excerpt, note.sourceOffset) : null
      const target = range?.startContainer.parentElement ?? bubble
      target.scrollIntoView({ block: 'center', behavior })
      timerRef.current = window.setTimeout(
        () => pulseExcerpt(bubble, range, NOTE_HUE[note.color].hueVar, reduced),
        reduced ? 0 : SMOOTH_SETTLE_MS
      )
    }
    const find = (): HTMLElement | null => viewportEl.querySelector(bubbleSelector(messageId))
    const mounted = find()
    if (mounted) {
      land(mounted)
    } else {
      const index = timelineIndexOfMessage(itemsRef.current, messageId)
      if (index < 0) {
        void logFrontendError({
          level: 'info',
          source: 'threadNotes',
          message: 'Note jump: the source message is not in the loaded timeline'
        })
        return
      }
      virtualizer.scrollToIndex(index, { align: 'center' })
      const wait = (): void => {
        const bubble = find()
        if (bubble) land(bubble)
        else if (++frames < MOUNT_FRAMES) frameRef.current = requestAnimationFrame(wait)
      }
      frameRef.current = requestAnimationFrame(wait)
    }
  }, [request, viewportEl, virtualizer, reduced])
}

/**
 * Save a chat selection as an excerpt note on this chat and show the Notes
 * panel (keeping focus where it is). Returns the handler, or undefined while
 * the chat has no project (a quick chat has no right panel).
 */
export function useSaveExcerptNote(
  chatId: string
): ((payload: ExcerptPayload, index?: number) => void) | undefined {
  const projectId = useAcpStore((s) => s.sessions[chatId]?.projectId)
  const authorOf = useExcerptAuthor(chatId)
  const save = useCallback(
    (payload: ExcerptPayload, index?: number) => {
      const { source } = payload
      const note = useThreadNotesStore.getState().addExcerptNote(
        {
          chatId,
          excerpt: payload.text,
          isCode: payload.isCode,
          sourceMessageId: source?.messageId,
          sourceRole: source?.role,
          sourceAuthor: source ? authorOf(source.role) : undefined,
          sourceOffset: source?.offset
        },
        index
      )
      if (!note) {
        toast.error('Could not save that selection to Notes.')
        return
      }
      if (projectId) openNotesTab(projectId, { focus: false })
    },
    [chatId, projectId, authorOf]
  )
  return projectId ? save : undefined
}

/** The author shown on a note saved from `role`'s message in this chat. */
export function useExcerptAuthor(chatId: string): (role: 'user' | 'agent') => string {
  const agentId = useAcpStore((s) => s.sessions[chatId]?.agentId)
  const agentName = useAgentDisplayName(agentId) ?? 'Agent'
  return useCallback((role) => (role === 'user' ? 'You' : agentName), [agentName])
}
