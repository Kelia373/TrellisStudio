/**
 * CanvasShell measures its host slot only when layout may have changed
 * (event-driven coalesced frame), never as an infinite per-frame RAF loop.
 * Hidden documents schedule no measurement frame.
 */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createCanvasBridge } = vi.hoisted(() => ({
  createCanvasBridge: vi.fn(() => ({ dispose: vi.fn() }))
}))
vi.mock('@/lib/canvas-bridge', () => ({
  buildCanvasEmbedUrl: () => 'http://127.0.0.1:5199/canvas/test',
  canvasOriginOf: () => 'http://127.0.0.1:5199',
  createCanvasBridge
}))

import type { CanvasOpenInfo } from '@shared/types/canvas.types'
import type { CanvasMount } from '@/stores/canvas-store'
import { CanvasShell, OFFSCREEN_FRAME_STYLE } from './CanvasShell'

const info: CanvasOpenInfo = {
  canvasId: 'cv0123456789abcdef',
  baseUrl: 'http://127.0.0.1:5199',
  canvasToken: 'cafe',
  pinTag: 'termul-v1',
  docKey: 'C:/proj/design.figcraft',
  mountSeq: 1,
  evicted: [],
  fallbackFonts: []
}
const mount: CanvasMount = { mountSeq: 1, info }

describe('CanvasShell slot tracking', () => {
  let hidden = false

  beforeEach(() => {
    hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('measures on mount and layout events without an infinite RAF loop, and stays idle while hidden', async () => {
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    let left = 10
    const rectSpy = vi.spyOn(slot, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          left,
          top: 20,
          width: 400,
          height: 300,
          right: left + 400,
          bottom: 320,
          x: left,
          y: 20,
          toJSON: () => ({})
        }) as DOMRect
    )
    const rafCalls: FrameRequestCallback[] = []
    const originalRaf = window.requestAnimationFrame
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        rafCalls.push(callback)
        return rafCalls.length
      })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    const view = render(<CanvasShell projectId="p1" mount={mount} title="Canvas" slot={slot} />)
    try {
      expect(rectSpy).not.toHaveBeenCalled()
      expect(rafSpy).toHaveBeenCalledTimes(1)
      act(() => {
        rafCalls.shift()?.(performance.now())
      })
      expect(rectSpy).toHaveBeenCalledTimes(1)
      const iframe = view.container.querySelector('iframe')
      expect(iframe?.dataset.canvasFrameState).toBe('visible')
      expect(iframe?.style.left).toBe('10px')

      // No polling: time passing schedules no further frames or measurements.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
      })
      expect(rectSpy).toHaveBeenCalledTimes(1)
      expect(rafSpy).toHaveBeenCalledTimes(1)

      left = 24
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(rafSpy).toHaveBeenCalledTimes(2)
      act(() => {
        rafCalls.shift()?.(performance.now())
      })
      expect(rectSpy).toHaveBeenCalledTimes(2)
      expect(iframe?.style.left).toBe('24px')

      hidden = true
      act(() => {
        window.dispatchEvent(new Event('resize'))
      })
      expect(rafSpy).toHaveBeenCalledTimes(2)
      expect(rectSpy).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      rectSpy.mockRestore()
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
      window.requestAnimationFrame = originalRaf
      slot.remove()
    }
  })

  it('keeps a hidden mount offscreen', () => {
    const view = render(<CanvasShell projectId="p1" mount={mount} title="Canvas" slot={null} />)
    const iframe = view.container.querySelector('iframe') as HTMLIFrameElement
    expect(iframe.style.left).toBe(OFFSCREEN_FRAME_STYLE.left)
    expect(iframe.dataset.canvasFrameState).toBe('hidden')
    view.unmount()
  })
})
