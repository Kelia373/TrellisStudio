/**
 * Item #266 multi-component integration:
 * real useVisibilityState + real CanvasShell + real createAsciiGlow over the
 * single window lifecycle source, while the only mocked seams are the external
 * IPC/WebGPU/bridge boundaries.
 */
import { act, render, waitFor } from '@testing-library/react'
import { useEffect, useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockSetVisibilityState,
  mockReportLifecycle,
  mockIsMinimized,
  mockIsTauri,
  mockFocusHandlers
} = vi.hoisted(() => ({
  mockSetVisibilityState: vi.fn(() => Promise.resolve({ success: true })),
  mockReportLifecycle: vi.fn(() => Promise.resolve({ success: true })),
  mockIsMinimized: vi.fn(async () => false),
  mockIsTauri: vi.fn(() => true),
  mockFocusHandlers: [] as Array<(event: { payload: boolean }) => void>
}))

vi.mock('@/lib/visibility-api', () => ({
  visibilityApi: { setVisibilityState: mockSetVisibilityState }
}))
vi.mock('@/lib/window-lifecycle-api', () => ({
  reportWindowLifecycleState: mockReportLifecycle
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: mockIsTauri,
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/tauri-window', () => ({
  getCurrentWindow: () => ({
    isMinimized: mockIsMinimized,
    onFocusChanged: (cb: (event: { payload: boolean }) => void) => {
      mockFocusHandlers.push(cb)
      return Promise.resolve(() => {})
    }
  })
}))
vi.mock('@/lib/canvas-bridge', () => ({
  buildCanvasEmbedUrl: () => 'http://127.0.0.1:5199/canvas/test',
  canvasOriginOf: () => 'http://127.0.0.1:5199',
  createCanvasBridge: vi.fn(() => ({ dispose: vi.fn() }))
}))

import type { CanvasOpenInfo } from '@shared/types/canvas.types'
import { CanvasShell } from '@/components/canvas/CanvasShell'
import { createAsciiGlow } from '@/components/chat/ascii-glow/create-ascii-glow'
import type { CanvasMount } from '@/stores/canvas-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useVisibilityState } from './use-visibility-state'

const mountInfo: CanvasOpenInfo = {
  canvasId: 'cv0123456789abcdef',
  baseUrl: 'http://127.0.0.1:5199',
  canvasToken: 'cafe',
  pinTag: 'termul-v1',
  docKey: 'C:/proj/design.figcraft',
  mountSeq: 1,
  evicted: [],
  fallbackFonts: []
}
const canvasMount: CanvasMount = { mountSeq: 1, info: mountInfo }

function installWebGpuStubs() {
  const submit = vi.fn()
  const deviceDestroy = vi.fn()
  const context = {
    configure: vi.fn(),
    unconfigure: vi.fn(),
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) }))
  }
  const device = {
    limits: { maxTextureDimension2D: 8192 },
    queue: { writeTexture: vi.fn(), writeBuffer: vi.fn(), submit },
    createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
    createTexture: vi.fn((descriptor: { size: number[] }) => ({
      width: descriptor.size[0],
      height: descriptor.size[1],
      createView: vi.fn(() => ({})),
      destroy: vi.fn()
    })),
    createShaderModule: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw: vi.fn(),
        end: vi.fn()
      })),
      finish: vi.fn(() => ({}))
    })),
    createRenderPipelineAsync: vi.fn(async () => ({ getBindGroupLayout: () => ({}) })),
    createBindGroup: vi.fn(() => ({})),
    createSampler: vi.fn(() => ({})),
    addEventListener: vi.fn(),
    lost: new Promise(() => {}),
    destroy: deviceDestroy
  }
  const gpu = {
    requestAdapter: vi.fn(async () => ({ requestDevice: vi.fn(async () => device) })),
    getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm')
  }
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: gpu })
  vi.stubGlobal('GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2 })
  vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    type: string
  ) {
    if (type === 'webgpu') return context
    return {
      fillStyle: '',
      textAlign: '',
      textBaseline: '',
      font: '',
      fillRect: vi.fn(),
      fillText: vi.fn(),
      getImageData: (_x: number, _y: number, width = 1, height = 1) => ({
        data: new Uint8ClampedArray(Math.max(4, width * height * 4)).fill(180)
      })
    }
  } as never)
  class ResizeObserverStub {
    observe = vi.fn()
    disconnect = vi.fn()
  }
  class IntersectionObserverStub {
    observe = vi.fn()
    disconnect = vi.fn()
    constructor(private readonly callback: (entries: unknown[]) => void) {}
    emit(isIntersecting: boolean) {
      this.callback([{ isIntersecting }])
    }
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('IntersectionObserver', IntersectionObserverStub)
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  } as unknown as MediaQueryList)
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 320
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 180
  })
  return { submit, deviceDestroy }
}

function GlowCanvas({ onReady }: { onReady: (destroy: () => void) => void }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const controller = new AbortController()
    let destroy: (() => void) | null = null
    void createAsciiGlow(canvas, {
      opacity: 0.07,
      signal: controller.signal,
      onError: vi.fn()
    }).then((handle) => {
      if (controller.signal.aborted) handle.destroy()
      else {
        destroy = () => handle.destroy()
        onReady(destroy)
      }
    })
    return () => {
      controller.abort()
      destroy?.()
    }
  }, [onReady])
  return <canvas ref={ref} />
}

function WindowDriver(): React.JSX.Element {
  useVisibilityState()
  return <div data-testid="driver" />
}

describe('window lifecycle multi-component integration', () => {
  let docHidden = false
  let gpu: ReturnType<typeof installWebGpuStubs>
  let setAppHiddenSpy: ReturnType<typeof vi.spyOn>
  let rafCalls: FrameRequestCallback[]
  let destroyGlow: () => void
  let rafSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    mockFocusHandlers.length = 0
    mockIsTauri.mockReturnValue(true)
    mockIsMinimized.mockResolvedValue(false)
    docHidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => docHidden })
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (docHidden ? 'hidden' : 'visible')
    })
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    gpu = installWebGpuStubs()
    setAppHiddenSpy = vi.spyOn(useTerminalStore.getState(), 'setAppHidden')
    rafCalls = []
    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCalls.push(cb)
      return rafCalls.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    destroyGlow = () => {}
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function renderAll() {
    const slot = document.createElement('div')
    document.body.appendChild(slot)
    const rect = {
      left: 10,
      top: 20,
      width: 400,
      height: 300,
      right: 410,
      bottom: 320,
      x: 10,
      y: 20,
      toJSON: () => ({})
    }
    vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(rect as DOMRect)
    const onReady = (destroy: () => void) => {
      destroyGlow = destroy
    }
    const view = render(
      <>
        <WindowDriver />
        <GlowCanvas onReady={onReady} />
        <CanvasShell projectId="p1" mount={canvasMount} title="Canvas" slot={slot} />
      </>
    )
    return { view, slot }
  }

  it('pauses/resumes CSS, Glow and Canvas across focused/blurred/minimized/hidden', async () => {
    const { view, slot } = renderAll()
    try {
      await waitFor(() => {
        expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused')
        expect(mockSetVisibilityState).toHaveBeenLastCalledWith(true)
      })
      await waitFor(() => expect(gpu.submit.mock.calls.length).toBeGreaterThan(0))
      await waitFor(() => expect(rafSpy).toHaveBeenCalled())
      const iframe = view.container.querySelector('iframe') as HTMLIFrameElement
      expect(iframe.dataset.canvasWindowState).toBe('focused')
      expect(document.documentElement.dataset.windowState).toBe('focused')
      expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)
      // flush the pending canvas measure frame
      act(() => {
        rafCalls.shift()?.(performance.now())
      })

      // --- blurred: visible window loses focus, CSS + Glow pause, terminals stay visible
      act(() => {
        window.dispatchEvent(new Event('blur'))
      })
      await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('blurred'))
      expect(document.documentElement.dataset.windowState).toBe('blurred')
      expect(document.documentElement.dataset.appInactive).toBe('true')
      expect(iframe.dataset.canvasWindowState).toBe('blurred')
      expect(mockSetVisibilityState).not.toHaveBeenCalledWith(false)
      const submitsWhileBlurred = gpu.submit.mock.calls.length
      await new Promise((resolve) => setTimeout(resolve, 90))
      expect(gpu.submit.mock.calls.length).toBe(submitsWhileBlurred)

      // --- focused again: Glow resumes
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused'))
      expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)
      await waitFor(() => expect(gpu.submit.mock.calls.length).toBeGreaterThan(submitsWhileBlurred))

      // --- hidden: CSS + Glow + Canvas pause, host contracts broadcast false
      docHidden = true
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('hidden'))
      expect(mockSetVisibilityState).toHaveBeenLastCalledWith(false)
      expect(setAppHiddenSpy).toHaveBeenCalledWith(true)
      expect(document.documentElement.dataset.windowState).toBe('hidden')
      expect(document.documentElement.dataset.appInactive).toBe('true')
      expect(iframe.dataset.canvasWindowState).toBe('hidden')
      const submitsWhileHidden = gpu.submit.mock.calls.length
      const rafWhileHidden = rafSpy.mock.calls.length
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
        await new Promise((resolve) => setTimeout(resolve, 90))
      })
      expect(gpu.submit.mock.calls.length).toBe(submitsWhileHidden)
      expect(rafSpy.mock.calls.length).toBe(rafWhileHidden)
      expect(document.documentElement.dataset.windowState).toBe('hidden')

      // --- minimized (real Tauri isMinimized=true): same pauses, contract already false
      mockIsMinimized.mockResolvedValue(true)
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('minimized'))
      expect(document.documentElement.dataset.windowState).toBe('minimized')
      expect(iframe.dataset.canvasWindowState).toBe('minimized')
      expect(setAppHiddenSpy).toHaveBeenLastCalledWith(true)
      const broadcastsWhileMinimized = mockSetVisibilityState.mock.calls.filter(
        (call) => call[0] === false
      ).length
      expect(broadcastsWhileMinimized).toBe(1)
      const submitsWhileMinimized = gpu.submit.mock.calls.length
      await new Promise((resolve) => setTimeout(resolve, 90))
      expect(gpu.submit.mock.calls.length).toBe(submitsWhileMinimized)

      // --- restored visible: immediate contracts true, CSS active, Canvas re-measures, Glow resumes
      mockIsMinimized.mockResolvedValue(false)
      docHidden = false
      const rafBeforeRestore = rafSpy.mock.calls.length
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused'))
      expect(mockSetVisibilityState).toHaveBeenLastCalledWith(true)
      expect(setAppHiddenSpy).toHaveBeenLastCalledWith(false)
      expect(document.documentElement.dataset.windowState).toBe('focused')
      expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)
      expect(iframe.dataset.canvasWindowState).toBe('focused')
      await waitFor(() => expect(rafSpy.mock.calls.length).toBeGreaterThan(rafBeforeRestore))
      await waitFor(() =>
        expect(gpu.submit.mock.calls.length).toBeGreaterThan(submitsWhileMinimized)
      )
      expect(slot.isConnected).toBe(true)
      expect(iframe.isConnected).toBe(true)
    } finally {
      view.unmount()
      destroyGlow()
      slot.remove()
    }
  })
})
