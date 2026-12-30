import { render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AsciiGlow } from './AsciiGlow'
import { ASCII_GLOW_FRAME_MS, createAsciiGlow } from './create-ascii-glow'

interface ObserverStub {
  callback: (entries: unknown[]) => void
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

function installWebGpuStubs() {
  const resizeObservers: ObserverStub[] = []
  const intersectionObservers: ObserverStub[] = []
  const submit = vi.fn()
  const deviceDestroy = vi.fn()
  const bufferDestroy = vi.fn()
  const textureDestroy = vi.fn()
  const context = {
    configure: vi.fn(),
    unconfigure: vi.fn(),
    getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) }))
  }
  const device = {
    limits: { maxTextureDimension2D: 8192 },
    queue: {
      writeTexture: vi.fn(),
      writeBuffer: vi.fn(),
      submit
    },
    createBuffer: vi.fn(() => ({ destroy: bufferDestroy })),
    createTexture: vi.fn((descriptor: { size: number[] }) => ({
      width: descriptor.size[0],
      height: descriptor.size[1],
      createView: vi.fn(() => ({})),
      destroy: textureDestroy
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
  const adapter = {
    requestDevice: vi.fn(async () => device)
  }
  const gpu = {
    requestAdapter: vi.fn(async () => adapter),
    getPreferredCanvasFormat: vi.fn(() => 'bgra8unorm')
  }
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: gpu })
  vi.stubGlobal('GPUBufferUsage', { UNIFORM: 1, COPY_DST: 2 })
  vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 })

  Object.defineProperty(HTMLCanvasElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 320
  })
  Object.defineProperty(HTMLCanvasElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 180
  })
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

  class ResizeObserverStub implements ObserverStub {
    static instances: ObserverStub[] = []
    observe = vi.fn()
    disconnect = vi.fn()
    constructor(public callback: (entries: unknown[]) => void) {
      resizeObservers.push(this)
      ResizeObserverStub.instances.push(this)
    }
  }
  class IntersectionObserverStub implements ObserverStub {
    static instances: ObserverStub[] = []
    observe = vi.fn()
    disconnect = vi.fn()
    constructor(public callback: (entries: unknown[]) => void) {
      intersectionObservers.push(this)
      IntersectionObserverStub.instances.push(this)
    }
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  vi.stubGlobal('IntersectionObserver', IntersectionObserverStub)
  vi.spyOn(window, 'matchMedia').mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  } as unknown as MediaQueryList)

  return {
    context,
    device,
    submit,
    deviceDestroy,
    bufferDestroy,
    textureDestroy,
    resizeObservers,
    intersectionObservers
  }
}

function makeCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 320 })
  Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 180 })
  return canvas
}

describe('createAsciiGlow rendering lifecycle', () => {
  let stubs: ReturnType<typeof installWebGpuStubs>
  let documentHidden = false
  let visibilityState: DocumentVisibilityState = 'visible'
  let hasFocus = true
  let rafSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    documentHidden = false
    visibilityState = 'visible'
    hasFocus = true
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => documentHidden
    })
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState
    })
    vi.spyOn(document, 'hasFocus').mockImplementation(() => hasFocus)
    rafSpy = vi.fn(() => 1)
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    stubs = installWebGpuStubs()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('caps active rendering at a low frame rate without a requestAnimationFrame spin', async () => {
    const canvas = makeCanvas()
    const controller = new AbortController()
    const handle = await createAsciiGlow(canvas, {
      opacity: 0.07,
      signal: controller.signal,
      onError: vi.fn()
    })

    await vi.advanceTimersByTimeAsync(1)
    expect(stubs.submit).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    const perSecond = stubs.submit.mock.calls.length
    expect(perSecond).toBeGreaterThanOrEqual(10)
    expect(perSecond).toBeLessThanOrEqual(17)
    expect(Math.round(1000 / ASCII_GLOW_FRAME_MS)).toBeLessThanOrEqual(20)
    expect(rafSpy).not.toHaveBeenCalled()

    handle.destroy()
  })

  it('stops timers and GPU submits when blurred, hidden, offscreen, and on destroy', async () => {
    const canvas = makeCanvas()
    const controller = new AbortController()
    const handle = await createAsciiGlow(canvas, {
      opacity: 0.07,
      signal: controller.signal,
      onError: vi.fn()
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(stubs.submit).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('blur'))
    const afterBlur = stubs.submit.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(stubs.submit).toHaveBeenCalledTimes(afterBlur)
    expect(vi.getTimerCount()).toBe(0)
    expect(rafSpy).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(ASCII_GLOW_FRAME_MS * 2)
    expect(stubs.submit.mock.calls.length).toBeGreaterThan(afterBlur)

    documentHidden = true
    visibilityState = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    const afterHidden = stubs.submit.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(stubs.submit).toHaveBeenCalledTimes(afterHidden)
    expect(vi.getTimerCount()).toBe(0)

    documentHidden = false
    visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(1)
    expect(stubs.submit.mock.calls.length).toBeGreaterThan(afterHidden)

    const observer = stubs.intersectionObservers.at(-1)
    expect(observer).toBeDefined()
    observer?.callback([{ isIntersecting: false }])
    const afterOffscreen = stubs.submit.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(stubs.submit).toHaveBeenCalledTimes(afterOffscreen)
    expect(vi.getTimerCount()).toBe(0)

    observer?.callback([{ isIntersecting: true }])
    await vi.advanceTimersByTimeAsync(1)
    expect(stubs.submit.mock.calls.length).toBeGreaterThan(afterOffscreen)

    handle.destroy()
    expect(stubs.resizeObservers.at(-1)?.disconnect).toHaveBeenCalled()
    expect(observer?.disconnect).toHaveBeenCalled()
    expect(stubs.context.unconfigure).toHaveBeenCalled()
    expect(stubs.textureDestroy).toHaveBeenCalled()
    expect(stubs.bufferDestroy).toHaveBeenCalled()
    expect(stubs.deviceDestroy).toHaveBeenCalled()

    const afterDestroy = stubs.submit.mock.calls.length
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('blur'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(stubs.submit).toHaveBeenCalledTimes(afterDestroy)
    expect(vi.getTimerCount()).toBe(0)
    expect(rafSpy).not.toHaveBeenCalled()
  })

  it('AsciiGlow unmount destroys observers, listeners and WebGPU resources', async () => {
    const view = render(createElement(AsciiGlow))
    await vi.advanceTimersByTimeAsync(1)
    expect(stubs.submit).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    view.unmount()
    expect(stubs.resizeObservers.at(-1)?.disconnect).toHaveBeenCalled()
    expect(stubs.intersectionObservers.at(-1)?.disconnect).toHaveBeenCalled()
    expect(stubs.context.unconfigure).toHaveBeenCalled()
    expect(stubs.textureDestroy).toHaveBeenCalled()
    expect(stubs.bufferDestroy).toHaveBeenCalled()
    expect(stubs.deviceDestroy).toHaveBeenCalled()
    const afterUnmount = stubs.submit.mock.calls.length
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(stubs.submit).toHaveBeenCalledTimes(afterUnmount)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('draws one still frame for reduced motion and stops', async () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    } as unknown as MediaQueryList)
    const canvas = makeCanvas()
    const controller = new AbortController()
    const handle = await createAsciiGlow(canvas, {
      opacity: 0.07,
      signal: controller.signal,
      onError: vi.fn()
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(stubs.submit).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(stubs.submit).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    handle.destroy()
  })
})
