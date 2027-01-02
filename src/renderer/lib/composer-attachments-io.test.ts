import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { tauriRef } = vi.hoisted(() => ({
  tauriRef: { current: false }
}))

vi.mock('@/lib/tauri-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => tauriRef.current
}))

import {
  mapWithConcurrency,
  pickAttachmentFilesBrowser,
  preprocessWebImageAttachment,
  WEB_IMAGE_MAX_EDGE,
  WEB_IMAGE_MAX_INPUT_BYTES,
  WEB_IMAGE_MAX_PIXELS,
  WebImagePreprocessError
} from './composer-attachments-io'

afterEach(() => {
  vi.restoreAllMocks()
  tauriRef.current = false
})

async function shownInput(
  options?: Parameters<typeof pickAttachmentFilesBrowser>[0]
): Promise<HTMLInputElement> {
  let shown: HTMLInputElement | null = null
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
    this: HTMLInputElement
  ) {
    shown = this
    this.dispatchEvent(new Event('cancel'))
  })
  await expect(pickAttachmentFilesBrowser(options)).resolves.toBeNull()
  if (!shown) throw new Error('the picker never opened')
  return shown
}

describe('pickAttachmentFilesBrowser', () => {
  it('opens a multi-file picker for any file by default', async () => {
    const input = await shownInput()
    expect(input.multiple).toBe(true)
    expect(input.accept).toBe('')
    expect(input.hasAttribute('capture')).toBe(false)
  })

  it('opens an image-only picker for Photos', async () => {
    const input = await shownInput({ accept: 'image/*' })
    expect(input.accept).toBe('image/*')
    expect(input.multiple).toBe(true)
  })

  it('asks for the rear camera, one shot, for Camera', async () => {
    const input = await shownInput({ accept: 'image/*', capture: 'environment' })
    expect(input.getAttribute('capture')).toBe('environment')
    expect(input.multiple).toBe(false)
  })
})

interface MockCanvasSetup {
  drawImage: ReturnType<typeof vi.fn>
  fillRect: ReturnType<typeof vi.fn>
  toBlob: ReturnType<typeof vi.fn>
  canvases: HTMLCanvasElement[]
}

function mockBrowserCanvas(
  onToBlob: (mime: string, quality: number, canvas: HTMLCanvasElement) => Blob | null
): MockCanvasSetup {
  const drawImage = vi.fn()
  const fillRect = vi.fn()
  const canvases: HTMLCanvasElement[] = []
  const toBlob = vi.fn(function (
    this: HTMLCanvasElement,
    cb: BlobCallback,
    mime = 'image/png',
    quality = 0.8
  ) {
    cb(onToBlob(mime, quality, this))
  })

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    type: string
  ) {
    if (type !== '2d') return null
    canvases.push(this)
    return {
      drawImage,
      fillRect,
      fillStyle: '#000000',
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low'
    } as unknown as CanvasRenderingContext2D
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(toBlob as never)

  return { drawImage, fillRect, toBlob, canvases }
}

function mockCreateImageBitmap(
  width: number,
  height: number
): {
  close: ReturnType<typeof vi.fn>
  spy: ReturnType<typeof vi.fn>
} {
  const close = vi.fn()
  const spy = vi.fn(async () => ({ width, height, close }) as unknown as ImageBitmap)
  vi.stubGlobal('createImageBitmap', spy)
  return { close, spy }
}

describe('preprocessWebImageAttachment', () => {
  beforeEach(() => {
    tauriRef.current = false
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('passes through untouched in desktop Tauri context without decoding', async () => {
    tauriRef.current = true
    const bitmap = mockCreateImageBitmap(4000, 3000)
    const canvas = mockBrowserCanvas(() => new Blob([new Uint8Array(100)], { type: 'image/webp' }))
    const file = new File([new Uint8Array(5000)], 'desktop.png', { type: 'image/png' })

    const res = await preprocessWebImageAttachment(file, { mimeType: 'image/png' })

    expect(res.file).toBe(file)
    expect(res.mimeType).toBe('image/png')
    expect(res.compressed).toBe(false)
    expect(bitmap.spy).not.toHaveBeenCalled()
    expect(canvas.drawImage).not.toHaveBeenCalled()
  })

  it('resizes images over 1920px proportionally and encodes verified WebP', async () => {
    const bitmap = mockCreateImageBitmap(3840, 2160)
    const canvas = mockBrowserCanvas((mime) => {
      if (mime === 'image/webp') {
        return new Blob([new Uint8Array(320)], { type: 'image/webp' })
      }
      return null
    })
    const file = new File([new Uint8Array(8000)], 'screen.capture.png', { type: 'image/png' })

    const res = await preprocessWebImageAttachment(file, { mimeType: 'image/png' })

    expect(res.compressed).toBe(true)
    expect(res.width).toBe(WEB_IMAGE_MAX_EDGE)
    expect(res.height).toBe(1080)
    expect(res.mimeType).toBe('image/webp')
    expect(res.file.name).toBe('screen.capture.webp')
    expect(res.file.type).toBe('image/webp')
    expect(res.outputBytes).toBe(320)
    expect(canvas.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1920, 1080)
    expect(bitmap.close).toHaveBeenCalledTimes(1)
  })

  it('never upscales small images and keeps original when re-encoding does not shrink', async () => {
    mockCreateImageBitmap(640, 480)
    const canvas = mockBrowserCanvas((mime) => {
      if (mime === 'image/webp') return new Blob([new Uint8Array(500)], { type: 'image/webp' })
      if (mime === 'image/jpeg') return new Blob([new Uint8Array(450)], { type: 'image/jpeg' })
      return null
    })
    const file = new File([new Uint8Array(200)], 'tiny.png', { type: 'image/png' })

    const res = await preprocessWebImageAttachment(file, { mimeType: 'image/png' })

    expect(canvas.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 640, 480)
    expect(res.compressed).toBe(false)
    expect(res.file).toBe(file)
    expect(res.mimeType).toBe('image/png')
  })

  it('falls back to JPEG when browser silently returns image/png for WebP request', async () => {
    mockCreateImageBitmap(2400, 1600)
    const canvas = mockBrowserCanvas((mime) => {
      // Simulate Safari/WebView silent fallback: requested image/webp, got huge image/png
      if (mime === 'image/webp') {
        return new Blob([new Uint8Array(9000)], { type: 'image/png' })
      }
      if (mime === 'image/jpeg') {
        return new Blob([new Uint8Array(420)], { type: 'image/jpeg' })
      }
      return null
    })
    const file = new File([new Uint8Array(6000)], 'photo.png', { type: 'image/png' })

    const res = await preprocessWebImageAttachment(file, { mimeType: 'image/png' })

    expect(res.compressed).toBe(true)
    expect(res.mimeType).toBe('image/jpeg')
    expect(res.file.name).toBe('photo.jpg')
    expect(res.file.type).toBe('image/jpeg')
    expect(res.outputBytes).toBe(420)
    expect(canvas.fillRect).toHaveBeenCalledWith(0, 0, 1920, 1280)
  })

  it('rejects oversized raw input before decoding', async () => {
    const bitmap = mockCreateImageBitmap(100, 100)
    const file = new File([new Uint8Array(8)], 'giant.png', { type: 'image/png' })
    Object.defineProperty(file, 'size', { value: WEB_IMAGE_MAX_INPUT_BYTES + 1 })

    await expect(preprocessWebImageAttachment(file)).rejects.toMatchObject({
      name: 'WebImagePreprocessError',
      code: 'input-too-large',
      fileName: 'giant.png'
    })
    expect(bitmap.spy).not.toHaveBeenCalled()
  })

  it('rejects pixel bombs exceeding WEB_IMAGE_MAX_PIXELS before drawing to canvas', async () => {
    const bitmap = mockCreateImageBitmap(10000, Math.ceil(WEB_IMAGE_MAX_PIXELS / 10000) + 1)
    const canvas = mockBrowserCanvas(() => new Blob([new Uint8Array(10)], { type: 'image/webp' }))
    const file = new File([new Uint8Array(128)], 'bomb.png', { type: 'image/png' })

    await expect(preprocessWebImageAttachment(file)).rejects.toMatchObject({
      name: 'WebImagePreprocessError',
      code: 'too-many-pixels',
      fileName: 'bomb.png'
    })
    expect(canvas.drawImage).not.toHaveBeenCalled()
    expect(bitmap.close).toHaveBeenCalledTimes(1)
  })

  it('rejects with decode-failed and revokes Object URL when createImageBitmap is unavailable', async () => {
    vi.stubGlobal('createImageBitmap', undefined)
    mockBrowserCanvas(() => new Blob([new Uint8Array(10)], { type: 'image/webp' }))
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-bad')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    class FailingImage {
      decoding = 'auto'
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.())
      }
    }
    vi.stubGlobal('Image', FailingImage)

    const file = new File([new Uint8Array(32)], 'corrupt.png', { type: 'image/png' })
    await expect(preprocessWebImageAttachment(file)).rejects.toBeInstanceOf(WebImagePreprocessError)
    await expect(preprocessWebImageAttachment(file)).rejects.toMatchObject({
      code: 'decode-failed',
      fileName: 'corrupt.png'
    })
    expect(createObjectURL).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-bad')
  })

  it('rejects when compressed output still exceeds maxOutputBytes', async () => {
    mockCreateImageBitmap(2560, 1440)
    mockBrowserCanvas((mime) => {
      if (mime === 'image/webp') return new Blob([new Uint8Array(2048)], { type: 'image/webp' })
      if (mime === 'image/jpeg') return new Blob([new Uint8Array(1800)], { type: 'image/jpeg' })
      return null
    })
    const file = new File([new Uint8Array(4096)], 'still-big.png', { type: 'image/png' })

    await expect(
      preprocessWebImageAttachment(file, { maxOutputBytes: 1024 })
    ).rejects.toMatchObject({
      code: 'output-too-large',
      fileName: 'still-big.png'
    })
  })
})

describe('mapWithConcurrency', () => {
  it('caps in-flight workers and preserves input order', async () => {
    let active = 0
    let peak = 0
    const inputs = [10, 20, 30, 40, 50]
    const out = await mapWithConcurrency(inputs, 2, async (value) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, value === 10 ? 15 : 5))
      active -= 1
      return value * 2
    })
    expect(peak).toBeLessThanOrEqual(2)
    expect(out).toEqual([20, 40, 60, 80, 100])
  })
})
