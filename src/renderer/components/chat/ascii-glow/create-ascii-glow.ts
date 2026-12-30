import { ASCII_SHADER, FIELD_SHADER, GLYPHS, UNIFORM_FLOATS } from './shaders'

const GLYPH_CELL = { width: 48, height: 80 }
const GLYPH_MIP_LEVELS = 5
const GLYPH_FONT = '500 62px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
/** The field is soft, and the ASCII pass samples it once per cell. */
const SCENE_SCALE = 0.25
const MAX_PIXELS = 2_400_000
/**
 * Low frame budget: the glow moves slowly, so a 15 fps timer
 * (never a display-rate requestAnimationFrame spin) is plenty and keeps the
 * GPU idle most of the time.
 */
export const ASCII_GLOW_FRAME_MS = 1000 / 15

/** WebGPU is missing or has no adapter here: an expected outcome, not a fault. */
export class WebGpuUnavailableError extends Error {}

export interface AsciiGlowHandle {
  /** Read the ink colour again (after a theme change). */
  refreshInk(): void
  destroy(): void
}

export interface AsciiGlowOptions {
  /** Glyph alpha, 0–1. */
  opacity: number
  signal: AbortSignal
  onError: (error: Error) => void
}

/** The canvas's CSS `color` as sRGB 0–1 (any CSS colour syntax). */
function readInk(
  canvas: HTMLCanvasElement,
  onError: (error: Error) => void
): [number, number, number] {
  const probe = document.createElement('canvas')
  probe.width = 1
  probe.height = 1
  const context = probe.getContext('2d', { willReadFrequently: true })
  if (!context) {
    // The glow still draws, in white; the report says why the theme ink is missing.
    onError(new Error('No 2D canvas context to read the glow ink; drawing it in white.'))
    return [1, 1, 1]
  }
  context.fillStyle = getComputedStyle(canvas).color
  context.fillRect(0, 0, 1, 1)
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data
  return [r / 255, g / 255, b / 255]
}

function uploadGlyphAtlas(device: GPUDevice): GPUTexture {
  const width = GLYPH_CELL.width * GLYPHS.length
  const height = GLYPH_CELL.height
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('A 2D canvas context is needed to draw the glyph atlas.')
  context.fillStyle = '#000'
  context.fillRect(0, 0, width, height)
  context.fillStyle = '#fff'
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.font = GLYPH_FONT
  for (let i = 0; i < GLYPHS.length; i++) {
    context.fillText(
      GLYPHS[i],
      i * GLYPH_CELL.width + GLYPH_CELL.width / 2,
      height / 2 + height * 0.04
    )
  }
  const levels = [context.getImageData(0, 0, width, height).data]
  for (let level = 1, w = width, h = height; level < GLYPH_MIP_LEVELS; level++) {
    const source = levels[level - 1]
    const next = new Uint8ClampedArray((w / 2) * (h / 2) * 4)
    for (let y = 0; y < h / 2; y++) {
      for (let x = 0; x < w / 2; x++) {
        const a = (y * 2 * w + x * 2) * 4
        const c = a + w * 4
        for (let ch = 0; ch < 4; ch++) {
          next[(y * (w / 2) + x) * 4 + ch] =
            (source[a + ch] + source[a + 4 + ch] + source[c + ch] + source[c + 4 + ch] + 2) >> 2
        }
      }
    }
    levels.push(next)
    w /= 2
    h /= 2
  }
  const texture = device.createTexture({
    size: [width, height],
    mipLevelCount: levels.length,
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  })
  levels.forEach((pixels, level) => {
    const w = width >> level
    const h = height >> level
    device.queue.writeTexture({ texture, mipLevel: level }, pixels, { bytesPerRow: w * 4 }, [w, h])
  })
  return texture
}

/**
 * Start the glow on `canvas`. Rejects when WebGPU is missing (Linux
 * WebKitGTK, older WebKit): the caller then shows nothing. Pauses while the
 * canvas or the window is hidden; draws one still frame for reduced motion.
 */
export async function createAsciiGlow(
  canvas: HTMLCanvasElement,
  options: AsciiGlowOptions
): Promise<AsciiGlowHandle> {
  const { signal } = options
  if (!navigator.gpu) throw new WebGpuUnavailableError('WebGPU is not available.')
  const adapter = await navigator.gpu.requestAdapter()
  signal.throwIfAborted()
  if (!adapter) throw new WebGpuUnavailableError('No WebGPU adapter is available.')
  const device = await adapter.requestDevice()
  if (signal.aborted) {
    device.destroy()
    signal.throwIfAborted()
  }

  const maybeContext = canvas.getContext('webgpu')
  if (!maybeContext) {
    device.destroy()
    throw new Error('A WebGPU canvas context could not be made.')
  }
  // A const binding keeps the narrowing inside the hoisted draw and destroy.
  const context: GPUCanvasContext = maybeContext
  const format = navigator.gpu.getPreferredCanvasFormat()
  context.configure({ device, format, alphaMode: 'premultiplied' })

  let disposed = false
  const fail = (error: Error): void => {
    if (disposed) return
    destroy()
    options.onError(error)
  }
  device.addEventListener('uncapturederror', (event) => {
    event.preventDefault()
    fail(new Error(event.error.message))
  })
  void device.lost.then((info) => {
    if (!disposed) fail(new Error(`WebGPU device lost: ${info.message || info.reason}.`))
  })

  const uniforms = device.createBuffer({
    size: UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  })
  const uniformData = new Float32Array(UNIFORM_FLOATS)
  const fieldModule = device.createShaderModule({ code: FIELD_SHADER })
  const asciiModule = device.createShaderModule({ code: ASCII_SHADER })
  const [fieldPipeline, asciiPipeline] = await Promise.all([
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: fieldModule, entryPoint: 'vertexMain' },
      fragment: {
        module: fieldModule,
        entryPoint: 'fragmentMain',
        targets: [{ format: 'rgba8unorm' }]
      },
      primitive: { topology: 'triangle-list' }
    }),
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: asciiModule, entryPoint: 'vertexMain' },
      fragment: { module: asciiModule, entryPoint: 'fragmentMain', targets: [{ format }] },
      primitive: { topology: 'triangle-list' }
    })
  ])
  if (signal.aborted) {
    context.unconfigure()
    device.destroy()
    signal.throwIfAborted()
  }

  const fieldBindGroup = device.createBindGroup({
    layout: fieldPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniforms } }]
  })
  const sceneSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  const glyphTexture = uploadGlyphAtlas(device)
  const glyphView = glyphTexture.createView()
  const glyphSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear'
  })

  let scene: GPUTexture | null = null
  let asciiBindGroup: GPUBindGroup | null = null
  function sceneFor(
    width: number,
    height: number
  ): { view: GPUTextureView; group: GPUBindGroup; width: number; height: number } {
    const w = Math.max(1, Math.round(width * SCENE_SCALE))
    const h = Math.max(1, Math.round(height * SCENE_SCALE))
    if (!scene || !asciiBindGroup || scene.width !== w || scene.height !== h) {
      scene?.destroy()
      scene = device.createTexture({
        size: [w, h],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
      })
      asciiBindGroup = device.createBindGroup({
        layout: asciiPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniforms } },
          { binding: 1, resource: sceneSampler },
          { binding: 2, resource: scene.createView() },
          { binding: 3, resource: glyphSampler },
          { binding: 4, resource: glyphView }
        ]
      })
    }
    return { view: scene.createView(), group: asciiBindGroup, width: w, height: h }
  }

  let ink = readInk(canvas, options.onError)
  let cssWidth = canvas.clientWidth
  let cssHeight = canvas.clientHeight
  let onScreen = true
  let windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true
  let elapsed = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastDrawAt: number | null = null
  const stillness = window.matchMedia('(prefers-reduced-motion: reduce)')

  function draw(): void {
    const dpr = window.devicePixelRatio || 1
    const scale = Math.min(
      dpr,
      2,
      Math.sqrt(MAX_PIXELS / (cssWidth * cssHeight)),
      device.limits.maxTextureDimension2D / cssWidth,
      device.limits.maxTextureDimension2D / cssHeight
    )
    const width = Math.max(1, Math.floor(cssWidth * scale))
    const height = Math.max(1, Math.floor(cssHeight * scale))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    const target = sceneFor(width, height)
    uniformData.set([
      width,
      height,
      elapsed,
      width / cssWidth,
      ink[0],
      ink[1],
      ink[2],
      options.opacity,
      target.width,
      target.height,
      0,
      0
    ])
    device.queue.writeBuffer(uniforms, 0, uniformData)
    const encoder = device.createCommandEncoder()
    const fieldPass = encoder.beginRenderPass({
      colorAttachments: [{ view: target.view, loadOp: 'clear', storeOp: 'store' }]
    })
    fieldPass.setPipeline(fieldPipeline)
    fieldPass.setBindGroup(0, fieldBindGroup)
    fieldPass.draw(3)
    fieldPass.end()
    const asciiPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: context.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store'
        }
      ]
    })
    asciiPass.setPipeline(asciiPipeline)
    asciiPass.setBindGroup(0, target.group)
    asciiPass.draw(3)
    asciiPass.end()
    device.queue.submit([encoder.finish()])
  }

  const canDraw = (): boolean =>
    !disposed && !document.hidden && windowFocused && onScreen && cssWidth > 0 && cssHeight > 0

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  /**
   * Schedule one low-rate frame on a timer. No requestAnimationFrame loop:
   * the previous tick re-armed rAF every display refresh just to skip frames,
   * which kept WebView2 spinning at 60/120 Hz while the glow was visible.
   */
  function schedule(delayMs?: number): void {
    clearTimer()
    if (!canDraw()) return
    const sinceLast = lastDrawAt === null ? null : performance.now() - lastDrawAt
    const wait = delayMs ?? (sinceLast === null ? 0 : Math.max(0, ASCII_GLOW_FRAME_MS - sinceLast))
    timer = setTimeout(step, wait)
  }

  function step(): void {
    timer = null
    if (!canDraw()) {
      lastDrawAt = null
      return
    }
    const now = performance.now()
    elapsed += lastDrawAt === null ? 0 : Math.min((now - lastDrawAt) / 1000, 0.1)
    lastDrawAt = now
    draw()
    if (stillness.matches) {
      lastDrawAt = null
      return
    }
    schedule(ASCII_GLOW_FRAME_MS)
  }

  /** Stop or restart drawing after visibility/focus/layout/reduced-motion changes. */
  function refresh(): void {
    clearTimer()
    lastDrawAt = null
    schedule()
  }

  const resize = new ResizeObserver(([entry]) => {
    cssWidth = entry.contentRect.width
    cssHeight = entry.contentRect.height
    refresh()
  })
  const visibility = new IntersectionObserver(([entry]) => {
    if (onScreen === entry.isIntersecting) return
    onScreen = entry.isIntersecting
    refresh()
  })
  const onBlur = (): void => {
    windowFocused = false
    refresh()
  }
  const onFocus = (): void => {
    windowFocused = true
    refresh()
  }
  resize.observe(canvas)
  visibility.observe(canvas)
  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('blur', onBlur)
  window.addEventListener('focus', onFocus)
  stillness.addEventListener('change', refresh)

  function destroy(): void {
    if (disposed) return
    disposed = true
    clearTimer()
    resize.disconnect()
    visibility.disconnect()
    document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('focus', onFocus)
    stillness.removeEventListener('change', refresh)
    signal.removeEventListener('abort', destroy)
    context.unconfigure()
    scene?.destroy()
    scene = null
    asciiBindGroup = null
    glyphTexture.destroy()
    uniforms.destroy()
    device.destroy()
  }
  signal.addEventListener('abort', destroy, { once: true })
  refresh()

  return {
    refreshInk() {
      if (disposed) return
      ink = readInk(canvas, options.onError)
      refresh()
    },
    destroy
  }
}
