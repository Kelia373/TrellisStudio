/**
 * The figcraft editor iframe for one mount. Owns the bridge for that mount:
 * the bridge starts listening first, then `src` is set programmatically so
 * the URL (it carries the `ct` token) never appears in the DOM attributes or
 * in a log. Remounting (a new `mountSeq`) is a new component instance.
 *
 * Rendered by `CanvasMountLayer`, never inside a tab: the iframe stays put in
 * the DOM and is laid over its panel's slot while the tab shows, or kept as
 * an offscreen 1×1 visible frame while it does not (AD-19). `display:none`
 * would stall the editor's message handling (figcraft SPIKE.md), so the
 * hidden state only moves and shrinks it.
 *
 * No `sandbox`: the editor needs its own origin's storage and the parent
 * `postMessage` channel, both of which a sandbox would cut.
 */

import { type CSSProperties, useEffect, useRef, useState } from 'react'
import {
  getWindowLifecycleSnapshot,
  subscribeWindowLifecycle,
  useWindowLifecycleState
} from '@/hooks/use-visibility-state'
import { buildCanvasEmbedUrl, canvasOriginOf, createCanvasBridge } from '@/lib/canvas-bridge'
import { type CanvasMount, useCanvasStore } from '@/stores/canvas-store'

interface CanvasShellProps {
  projectId: string
  mount: CanvasMount
  title: string
  /** The visible panel area to cover; `null` keeps the frame offscreen. */
  slot: HTMLElement | null
}

/** Off the viewport but still a laid-out, visible 1×1 frame. */
export const OFFSCREEN_FRAME_STYLE: CSSProperties = {
  position: 'fixed',
  left: '-10000px',
  top: '0px',
  width: '1px',
  height: '1px'
}

interface SlotRect {
  left: number
  top: number
  width: number
  height: number
}

function sameRect(a: SlotRect | null, b: SlotRect): boolean {
  return (
    a !== null &&
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height
  )
}

/**
 * The slot's viewport rectangle, measured only when layout can have moved it
 * instead of polling every display frame forever. ResizeObserver catches pane
 * and sidebar resizes; window resize/scroll, visual-viewport changes and
 * returning from a hidden/minimized window cover the rest. Measurements are
 * coalesced into one requestAnimationFrame per burst and never scheduled while
 * the shared window lifecycle is hidden or minimized, so an inactive window
 * schedules no frames. The iframe itself is never unmounted or display:none'd
 * (AD-19): pausing only stops host measurement work, the editor stays alive.
 */
function useSlotRect(slot: HTMLElement | null): SlotRect | null {
  const [rect, setRect] = useState<SlotRect | null>(null)
  useEffect(() => {
    if (!slot) {
      setRect(null)
      return
    }
    let last: SlotRect | null = null
    let pendingFrame: number | null = null
    let cancelled = false

    const isWindowPaused = (): boolean => {
      if (
        typeof document !== 'undefined' &&
        (document.hidden || document.visibilityState === 'hidden')
      ) {
        return true
      }
      const state = getWindowLifecycleSnapshot().state
      return state === 'hidden' || state === 'minimized'
    }

    const measure = (): void => {
      pendingFrame = null
      if (cancelled) return
      const box = slot.getBoundingClientRect()
      const next = { left: box.left, top: box.top, width: box.width, height: box.height }
      if (!sameRect(last, next)) {
        last = next
        setRect(next)
      }
    }

    const cancelPendingMeasure = (): void => {
      if (pendingFrame !== null) {
        cancelAnimationFrame(pendingFrame)
        pendingFrame = null
      }
    }

    const scheduleMeasure = (): void => {
      if (cancelled || pendingFrame !== null) return
      if (isWindowPaused()) return
      if (typeof requestAnimationFrame !== 'function') {
        measure()
        return
      }
      pendingFrame = requestAnimationFrame(measure)
    }

    let lastWindowState = getWindowLifecycleSnapshot().state
    const onWindowLifecycleChange = (): void => {
      const nextState = getWindowLifecycleSnapshot().state
      const previousState = lastWindowState
      lastWindowState = nextState
      if (nextState === 'hidden' || nextState === 'minimized') {
        cancelPendingMeasure()
        return
      }
      const returnedFromPaused = previousState === 'hidden' || previousState === 'minimized'
      const regainedFocus = nextState === 'focused' && previousState !== 'focused'
      if (returnedFromPaused || regainedFocus) scheduleMeasure()
    }

    scheduleMeasure()
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleMeasure)
    observer?.observe(slot)
    window.addEventListener('resize', scheduleMeasure)
    window.addEventListener('scroll', scheduleMeasure, true)
    const unsubscribeWindowLifecycle = subscribeWindowLifecycle(onWindowLifecycleChange)
    const viewport = window.visualViewport
    viewport?.addEventListener('resize', scheduleMeasure)
    viewport?.addEventListener('scroll', scheduleMeasure)

    return () => {
      cancelled = true
      cancelPendingMeasure()
      observer?.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
      window.removeEventListener('scroll', scheduleMeasure, true)
      unsubscribeWindowLifecycle()
      viewport?.removeEventListener('resize', scheduleMeasure)
      viewport?.removeEventListener('scroll', scheduleMeasure)
    }
  }, [slot])
  return slot ? rect : null
}

export function CanvasShell({
  projectId,
  mount,
  title,
  slot
}: CanvasShellProps): React.JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const rect = useSlotRect(slot)
  const windowState = useWindowLifecycleState()

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    const { mountSeq, info } = mount
    const store = useCanvasStore.getState()
    const bridge = createCanvasBridge({
      iframe,
      canvasOrigin: canvasOriginOf(info.baseUrl),
      mountSeq,
      onEvent: (event) => {
        useCanvasStore.getState().handleBridgeEvent(projectId, mountSeq, event)
      }
    })
    store.attachBridge(projectId, mountSeq, bridge)
    iframe.src = buildCanvasEmbedUrl(info, window.location.origin, mountSeq)
    return () => {
      useCanvasStore.getState().detachBridge(projectId, bridge)
    }
  }, [projectId, mount])

  const shown = rect !== null
  const style: CSSProperties = shown
    ? {
        position: 'fixed',
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`
      }
    : OFFSCREEN_FRAME_STYLE

  return (
    <iframe
      ref={iframeRef}
      title={title}
      allow="clipboard-read; clipboard-write"
      className="z-10 block border-0"
      style={style}
      tabIndex={shown ? undefined : -1}
      aria-hidden={shown ? undefined : true}
      data-canvas-project={projectId}
      data-canvas-mount-seq={mount.mountSeq}
      data-canvas-frame-state={shown ? 'visible' : 'hidden'}
      data-canvas-window-state={windowState}
    />
  )
}
