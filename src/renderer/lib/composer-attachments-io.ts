/**
 * Browser-safe composer attachment IO (Story 1.6).
 *
 * Keeps `@tauri-apps` filesystem/clipboard/dialog/path calls out of the chat
 * component layer. Desktop uses Tauri plugins; web uses DOM File / input /
 * ClipboardEvent (no temp-file path required for inline image blocks).
 */
import { join, tempDir } from '@tauri-apps/api/path'
import { readImage, writeImage } from '@tauri-apps/plugin-clipboard-manager'
import { open } from '@tauri-apps/plugin-dialog'
import { writeFile } from '@tauri-apps/plugin-fs'
import { isTauriContext } from '@/lib/tauri-runtime'
import { randomUUID } from '@/lib/uuid'

export async function writeBytesToTempFile(bytes: Uint8Array, fileName: string): Promise<string> {
  if (!isTauriContext()) {
    throw new Error('Temp file write is desktop-only; use inline File bytes on web')
  }
  const safe = (fileName || 'pasted-image.png').replace(/[^\w.-]+/g, '_')
  const dir = await tempDir()
  const path = await join(dir, `faizui-${randomUUID()}-${safe}`)
  await writeFile(path, bytes)
  return path
}

export async function pickAttachmentPaths(): Promise<string[] | null> {
  if (!isTauriContext()) {
    return pickAttachmentPathsBrowser()
  }
  const selected = await open({ multiple: true, title: 'Attach files' })
  if (selected == null) return null
  return Array.isArray(selected) ? selected : [selected]
}

function pickAttachmentPathsBrowser(): Promise<string[] | null> {
  // Web MVP: no filesystem paths — return null so the caller can use a
  // hidden <input type=file> / drag-drop File channel instead.
  return Promise.resolve(null)
}

export interface BrowserPickOptions {
  accept?: string
  capture?: 'environment' | 'user'
}

/** Pick files in the browser via a transient file input (no path strings). */
export function pickAttachmentFilesBrowser(
  options: BrowserPickOptions = {}
): Promise<File[] | null> {
  return new Promise((resolve) => {
    let settled = false
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = !options.capture
    if (options.accept) input.accept = options.accept
    if (options.capture) input.setAttribute('capture', options.capture)
    input.style.display = 'none'
    const cleanup = () => {
      input.remove()
      window.removeEventListener('focus', onWindowFocus)
    }
    const finish = (value: File[] | null) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    // Some browsers never fire `cancel`; when the dialog closes focus returns.
    const onWindowFocus = () => {
      window.setTimeout(() => {
        if (!settled) finish(null)
      }, 300)
    }
    input.addEventListener('change', () => {
      const files = input.files ? Array.from(input.files) : []
      finish(files.length > 0 ? files : null)
    })
    input.addEventListener('cancel', () => {
      finish(null)
    })
    document.body.appendChild(input)
    window.addEventListener('focus', onWindowFocus)
    input.click()
  })
}

export interface ClipboardRgbaImage {
  rgba: Uint8Array
  width: number
  height: number
}

/** Read an OS clipboard image (Tauri). Returns null when unavailable. */
export async function readClipboardRgbaImage(): Promise<ClipboardRgbaImage | null> {
  if (!isTauriContext()) return null
  try {
    const image = await readImage()
    const rgba = await image.rgba()
    const size = await image.size()
    return { rgba, width: size.width, height: size.height }
  } catch {
    return null
  }
}

/**
 * Write encoded PNG image bytes to the OS clipboard (Tauri only —
 * `clipboard-manager:allow-write-image`, granted for the bug-report
 * "copy image" affordance). Throws on web or when the plugin channel
 * fails so callers can fall back to the Async Clipboard API.
 */
export async function writeClipboardImagePng(pngBytes: Uint8Array): Promise<void> {
  if (!isTauriContext()) {
    throw new Error('OS clipboard image write is desktop-only')
  }
  await writeImage(pngBytes)
}

/** Max long edge (px) for web-compressed chat images. Smaller images are never upscaled. */
export const WEB_IMAGE_MAX_EDGE = 1920
/** Hard upper bound on raw input file size (bytes) before browser image decode. */
export const WEB_IMAGE_MAX_INPUT_BYTES = 50 * 1024 * 1024
/** Hard upper bound on decoded pixel count (width * height) to prevent Canvas memory blowups. */
export const WEB_IMAGE_MAX_PIXELS = 40_000_000
/** Default max output byte size (aligned with `MAX_IMAGE_BYTES` in chat-attachments.ts). */
export const WEB_IMAGE_DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024
/** Default WebP encode quality (0..1). */
export const WEB_IMAGE_WEBP_QUALITY = 0.82
/** Default JPEG fallback encode quality (0..1). */
export const WEB_IMAGE_JPEG_QUALITY = 0.85
/** Bounded concurrency for batch web image preprocessing to keep the main thread responsive. */
export const WEB_IMAGE_ENCODE_CONCURRENCY = 2

const PASSTHROUGH_IMAGE_MIMES = new Set(['image/svg+xml', 'image/gif'])

export type WebImagePreprocessErrorCode =
  | 'input-too-large'
  | 'too-many-pixels'
  | 'decode-failed'
  | 'encode-failed'
  | 'output-too-large'

export class WebImagePreprocessError extends Error {
  readonly code: WebImagePreprocessErrorCode
  readonly fileName: string

  constructor(code: WebImagePreprocessErrorCode, fileName: string, message: string) {
    super(message)
    this.name = 'WebImagePreprocessError'
    this.code = code
    this.fileName = fileName
  }
}

export interface WebImagePreprocessOptions {
  mimeType?: string
  maxEdge?: number
  maxInputBytes?: number
  maxPixels?: number
  maxOutputBytes?: number
  webpQuality?: number
  jpegQuality?: number
}

export interface WebImagePreprocessResult {
  file: File
  mimeType: string
  compressed: boolean
  width?: number
  height?: number
  originalBytes: number
  outputBytes: number
}

/** Replace or append the file extension to match an encoded image MIME type. */
function replaceImageExtension(name: string, mimeType: string): string {
  const ext = mimeType === 'image/webp' ? 'webp' : mimeType === 'image/jpeg' ? 'jpg' : ''
  const trimmed = name.trim() || 'image'
  if (!ext) return trimmed
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const lastDot = trimmed.lastIndexOf('.')
  if (lastDot > lastSlash + 1 && lastDot < trimmed.length - 1) {
    return `${trimmed.slice(0, lastDot)}.${ext}`
  }
  return `${trimmed}.${ext}`
}

interface DecodedImage {
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}

async function decodeBrowserImage(file: File, fileName: string): Promise<DecodedImage> {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await globalThis.createImageBitmap(file)
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          if (typeof bitmap.close === 'function') bitmap.close()
        }
      }
    } catch {
      throw new WebImagePreprocessError(
        'decode-failed',
        fileName,
        `Could not decode image "${fileName}"`
      )
    }
  }

  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new WebImagePreprocessError(
      'decode-failed',
      fileName,
      `Could not decode image "${fileName}"`
    )
  }

  const objectUrl = URL.createObjectURL(file)
  return new Promise<DecodedImage>((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        cleanup: () => {
          URL.revokeObjectURL(objectUrl)
        }
      })
    }
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(
        new WebImagePreprocessError(
          'decode-failed',
          fileName,
          `Could not decode image "${fileName}"`
        )
      )
    }
    img.src = objectUrl
  })
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null)
      return
    }
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality)
    } catch {
      resolve(null)
    }
  })
}

/**
 * Lightweight browser-only image compression before inline base64 WS encoding.
 *
 * - Desktop (Tauri): direct passthrough, zero behavioral change.
 * - Web: guards input bytes & decoded pixel count, caps long edge at 1920px
 *   (never upscaling), encodes WebP with explicit MIME verification, falls
 *   back to JPEG when WebP fails / silently falls back to non-WebP / has no
 *   size benefit, and re-validates output size against `maxOutputBytes`.
 */
export async function preprocessWebImageAttachment(
  file: File,
  options: WebImagePreprocessOptions = {}
): Promise<WebImagePreprocessResult> {
  const fileName = file.name || 'image'
  const inputMime = (options.mimeType || file.type || 'image/png').toLowerCase()

  if (isTauriContext()) {
    return {
      file,
      mimeType: inputMime,
      compressed: false,
      originalBytes: file.size,
      outputBytes: file.size
    }
  }

  const maxEdge = options.maxEdge ?? WEB_IMAGE_MAX_EDGE
  const maxInputBytes = options.maxInputBytes ?? WEB_IMAGE_MAX_INPUT_BYTES
  const maxPixels = options.maxPixels ?? WEB_IMAGE_MAX_PIXELS
  const maxOutputBytes = options.maxOutputBytes ?? WEB_IMAGE_DEFAULT_MAX_OUTPUT_BYTES
  const webpQuality = options.webpQuality ?? WEB_IMAGE_WEBP_QUALITY
  const jpegQuality = options.jpegQuality ?? WEB_IMAGE_JPEG_QUALITY

  if (file.size > maxInputBytes) {
    throw new WebImagePreprocessError(
      'input-too-large',
      fileName,
      `Image "${fileName}" exceeds the maximum input size limit`
    )
  }

  if (PASSTHROUGH_IMAGE_MIMES.has(inputMime)) {
    if (file.size > maxOutputBytes) {
      throw new WebImagePreprocessError(
        'output-too-large',
        fileName,
        `Image "${fileName}" exceeds the 10 MB attachment limit`
      )
    }
    return {
      file,
      mimeType: inputMime,
      compressed: false,
      originalBytes: file.size,
      outputBytes: file.size
    }
  }

  if (typeof document === 'undefined') {
    return {
      file,
      mimeType: inputMime,
      compressed: false,
      originalBytes: file.size,
      outputBytes: file.size
    }
  }

  const canvas = document.createElement('canvas')
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    ctx = null
  }
  if (!ctx) {
    // Environment without 2D canvas support (e.g. headless DOM): fall through so
    // the caller's post-preprocess MAX_IMAGE_BYTES check still applies.
    return {
      file,
      mimeType: inputMime,
      compressed: false,
      originalBytes: file.size,
      outputBytes: file.size
    }
  }

  const decoded = await decodeBrowserImage(file, fileName)
  try {
    const { width, height } = decoded
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new WebImagePreprocessError(
        'decode-failed',
        fileName,
        `Could not decode image "${fileName}"`
      )
    }
    if (width * height > maxPixels) {
      throw new WebImagePreprocessError(
        'too-many-pixels',
        fileName,
        `Image "${fileName}" resolution (${width}×${height}) exceeds the safe processing limit`
      )
    }

    const longEdge = Math.max(width, height)
    const scale = longEdge > maxEdge ? maxEdge / longEdge : 1
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))
    const resized = targetWidth !== width || targetHeight !== height

    canvas.width = targetWidth
    canvas.height = targetHeight
    ctx.imageSmoothingEnabled = true
    if ('imageSmoothingQuality' in ctx) {
      ctx.imageSmoothingQuality = 'high'
    }
    ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight)

    const rawWebp = await canvasToBlob(canvas, 'image/webp', webpQuality)
    // Explicitly verify actual MIME: some browsers silently fall back to PNG
    // when asked for image/webp, which can bloat the payload instead of shrinking.
    const webpBlob =
      rawWebp && rawWebp.size > 0 && rawWebp.type.toLowerCase() === 'image/webp' ? rawWebp : null

    const needJpegFallback =
      !webpBlob || webpBlob.size > maxOutputBytes || webpBlob.size >= file.size

    let jpegBlob: Blob | null = null
    if (needJpegFallback) {
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, targetWidth, targetHeight)
      ctx.drawImage(decoded.source, 0, 0, targetWidth, targetHeight)
      const rawJpeg = await canvasToBlob(canvas, 'image/jpeg', jpegQuality)
      jpegBlob =
        rawJpeg && rawJpeg.size > 0 && rawJpeg.type.toLowerCase() === 'image/jpeg' ? rawJpeg : null
    }

    let bestBlob: Blob | null = null
    let bestMime = ''
    if (webpBlob && jpegBlob) {
      if (jpegBlob.size < webpBlob.size) {
        bestBlob = jpegBlob
        bestMime = 'image/jpeg'
      } else {
        bestBlob = webpBlob
        bestMime = 'image/webp'
      }
    } else if (webpBlob) {
      bestBlob = webpBlob
      bestMime = 'image/webp'
    } else if (jpegBlob) {
      bestBlob = jpegBlob
      bestMime = 'image/jpeg'
    }

    if (!bestBlob) {
      if (resized || file.size > maxOutputBytes) {
        throw new WebImagePreprocessError(
          'encode-failed',
          fileName,
          `Could not compress image "${fileName}"`
        )
      }
      return {
        file,
        mimeType: inputMime,
        compressed: false,
        width,
        height,
        originalBytes: file.size,
        outputBytes: file.size
      }
    }

    // Small image that did not need resizing and did not shrink: keep original
    // to avoid unnecessary re-encoding loss or byte bloat.
    if (!resized && bestBlob.size >= file.size && file.size <= maxOutputBytes) {
      return {
        file,
        mimeType: inputMime,
        compressed: false,
        width,
        height,
        originalBytes: file.size,
        outputBytes: file.size
      }
    }

    if (bestBlob.size > maxOutputBytes) {
      throw new WebImagePreprocessError(
        'output-too-large',
        fileName,
        `Compressed image "${fileName}" still exceeds the 10 MB attachment limit`
      )
    }

    const nextName = replaceImageExtension(fileName, bestMime)
    const outFile = new File([bestBlob], nextName, {
      type: bestMime,
      lastModified: file.lastModified
    })
    return {
      file: outFile,
      mimeType: bestMime,
      compressed: true,
      width: targetWidth,
      height: targetHeight,
      originalBytes: file.size,
      outputBytes: outFile.size
    }
  } finally {
    decoded.cleanup()
    canvas.width = 0
    canvas.height = 0
  }
}

/**
 * Run an async worker across `items` with a bounded concurrency limit while
 * preserving input order in the returned array.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const runWorker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex
      if (current >= items.length) return
      nextIndex += 1
      results[current] = await worker(items[current], current)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}
