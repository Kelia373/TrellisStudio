import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { deleteTempFile } from '@/lib/attachment-temp-cleanup'
import {
  type BrowserPickOptions,
  mapWithConcurrency,
  pickAttachmentFilesBrowser,
  pickAttachmentPaths,
  preprocessWebImageAttachment,
  readClipboardRgbaImage,
  WEB_IMAGE_ENCODE_CONCURRENCY,
  WebImagePreprocessError,
  writeBytesToTempFile
} from '@/lib/composer-attachments-io'
import { logFrontendError } from '@/lib/log-api'
import { readMediaBytes } from '@/lib/media-bytes-api'
import { basename } from '@/lib/path-basename'
import { isTauriContext } from '@/lib/tauri-runtime'
import { randomUUID } from '@/lib/uuid'
import {
  guessMimeType,
  isImageMime,
  isTextLike,
  MAX_EMBED_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TEMP_LINK_BYTES,
  type PendingAttachment,
  uint8ToBase64
} from './chat-attachments'

function attachmentId(): string {
  return `att-${randomUUID()}`
}

/** MIME for a browser File: trust a specific declared type, else guess by name. */
function fileMimeType(file: File): string {
  const declared = file.type?.trim()
  if (declared && declared !== 'application/octet-stream') return declared
  return guessMimeType(file.name)
}

/** Native/OEM drag payloads that already carry an absolute path (no temp copy). */
function localPathForFile(file: File): string | undefined {
  const candidate = (file as File & { path?: unknown }).path
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : undefined
}

function fileRefFromPath(path: string, name?: string): PendingAttachment {
  const displayName = basename(name?.trim() || path)
  return {
    kind: 'file-ref',
    id: attachmentId(),
    name: displayName,
    mimeType: guessMimeType(displayName || path),
    path
  }
}

/** Read a browser image File into an inline base64 `image` attachment. */
function readImageAsAttachment(
  file: File,
  mimeType = file.type || 'image/png'
): Promise<PendingAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result)
      const comma = dataUrl.indexOf(',')
      const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : ''
      if (!base64) {
        reject(new Error('Failed to read image'))
        return
      }
      resolve({
        kind: 'image',
        id: attachmentId(),
        name: file.name || 'image',
        mimeType,
        previewUrl: `data:${mimeType};base64,${base64}`,
        base64
      })
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'))
    reader.readAsDataURL(file)
  })
}

/** Read a browser text File into an inline embedded-resource attachment. */
function readTextAsAttachment(
  file: File,
  mimeType = file.type || guessMimeType(file.name)
): Promise<PendingAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      resolve({
        kind: 'file-embed',
        id: attachmentId(),
        name: file.name || 'file',
        mimeType,
        text: String(reader.result ?? ''),
        size: file.size
      })
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'))
    reader.readAsText(file)
  })
}

async function readMediaFileBytes(path: string): Promise<Uint8Array> {
  const result = await readMediaBytes(path)
  if (!result.success) throw new Error(result.code)
  return new Uint8Array(await result.data.arrayBuffer())
}

/** Read an image file by path into an inline base64 `image` attachment. */
async function readImagePathAsAttachment(
  path: string,
  name: string,
  mimeType: string
): Promise<PendingAttachment> {
  const bytes = await readMediaFileBytes(path)
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('Image too large')
  const base64 = uint8ToBase64(bytes)
  return {
    kind: 'image',
    id: attachmentId(),
    name,
    mimeType,
    previewUrl: `data:${mimeType};base64,${base64}`,
    base64
  }
}

/**
 * Read an image file by path and return a `data:` thumbnail URL, or undefined
 * when it is too large or unreadable (the card then falls back to a file icon).
 * Never throws — used for best-effort previews on the path/mention channels.
 */
async function readThumbnail(path: string, mimeType: string): Promise<string | undefined> {
  try {
    const bytes = await readMediaFileBytes(path)
    if (bytes.byteLength > MAX_IMAGE_BYTES) return undefined
    return `data:${mimeType};base64,${uint8ToBase64(bytes)}`
  } catch {
    return undefined
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * Persist file bytes to an app-owned temp file and attach them as a path
 * `resource_link`. Used when the agent can read files by path but the browser
 * File carries no local path (pasted screenshots, drag/paste of PDFs/office
 * documents/archives/audio/video, large text the embed channel rejects).
 */
async function writeBytesToTempLink(
  bytes: Uint8Array,
  name: string,
  mimeType: string
): Promise<PendingAttachment> {
  const fallbackName = isImageMime(mimeType) ? 'pasted-image.png' : 'file'
  const safe = (name || fallbackName).replace(/[^\w.-]+/g, '_')
  if (!isTauriContext()) {
    // Web has no temp path. Callers must only reach here when imageCapable
    // (inline) — otherwise guard upstream and toast.
    throw new Error('Temp-link attach is desktop-only; require a local path on web')
  }
  const path = await writeBytesToTempFile(bytes, safe)
  // Skip the data-URL preview when the temp file is too large to thumbnail so
  // the card falls back to an icon instead of holding a giant base64 URL in
  // memory. The file-ref itself is still created — the agent reads by path.
  const tooLargeToPreview = bytes.byteLength > MAX_IMAGE_BYTES
  const previewUrl =
    isImageMime(mimeType) && !tooLargeToPreview
      ? `data:${mimeType};base64,${uint8ToBase64(bytes)}`
      : undefined
  return {
    kind: 'file-ref',
    id: attachmentId(),
    name: name || safe,
    mimeType,
    path,
    previewUrl,
    appOwnedTemp: true
  }
}

/** Read a browser File's bytes into a temp-file `resource_link`. */
async function fileToTempLink(file: File, mimeType: string): Promise<PendingAttachment> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  return writeBytesToTempLink(bytes, file.name || 'file', mimeType)
}

/**
 * Decode the OS clipboard image (e.g. a Windows screenshot) into a PNG
 * attachment. The Tauri clipboard returns raw RGBA, so re-encode via a canvas.
 * Returns null when the clipboard holds no usable image.
 */
async function readClipboardImageAttachment(): Promise<Extract<
  PendingAttachment,
  { kind: 'image' }
> | null> {
  let rgba: Uint8Array
  let width: number
  let height: number
  try {
    const image = await readClipboardRgbaImage()
    if (!image) return null
    rgba = image.rgba
    width = image.width
    height = image.height
  } catch {
    return null
  }
  if (rgba.length === 0 || width === 0 || height === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0)
  const dataUrl = canvas.toDataURL('image/png')
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  if (!base64) return null
  return {
    kind: 'image',
    id: attachmentId(),
    name: 'pasted-image.png',
    mimeType: 'image/png',
    previewUrl: dataUrl,
    base64
  }
}

/**
 * Collect File objects from a clipboard/drag payload. Prefer `files` when the
 * browser exposes it; some clipboard implementations expose the same image in
 * both `files` and `items`, so merging both sources can attach it twice. Some
 * screenshots surface only as an image item, so retain that fallback.
 */
export function dataTransferFiles(data: DataTransfer): File[] {
  const files = data.files ? Array.from(data.files) : []
  const items = data.items ? Array.from(data.items) : []
  const candidates =
    files.length > 0
      ? files
      : items
          .filter((it) => it.kind === 'file')
          .map((it) => it.getAsFile())
          .filter((f): f is File => f != null)
  const seen = new Set<string>()
  return candidates.filter((f) => {
    const key = `${f.name}:${f.size}:${f.type}:${f.lastModified}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Local absolute paths carried by in-app file drags (Project Explorer uses the
 * pane DnD `application/json` payload `{ type: 'file', filePath }`). These
 * attach as `resource_link` directly — no temp-file copy.
 */
export function dataTransferFilePaths(data: DataTransfer): string[] {
  let raw = ''
  try {
    raw = typeof data.getData === 'function' ? data.getData('application/json') : ''
  } catch {
    return []
  }
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    const out: string[] = []
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
        return
      }
      if (!value || typeof value !== 'object') return
      const payload = value as Record<string, unknown>
      if (payload.type === 'file' && typeof payload.filePath === 'string') {
        const filePath = payload.filePath.trim()
        if (filePath) out.push(filePath)
      }
    }
    visit(parsed)
    return out
  } catch {
    return []
  }
}

export interface ComposerAttachments {
  attachments: PendingAttachment[]
  /** Browser channel (drag/paste): File objects with no path. */
  addFiles: (files: FileList | File[]) => Promise<void>
  /** Local-path channel (Project Explorer/native drag): real filesystem paths. */
  addPaths: (paths: readonly string[]) => Promise<void>
  /** Picker channel (OS file dialog): real filesystem paths. */
  pickFiles: (options?: BrowserPickOptions) => Promise<void>
  /** Paste handler for the composer — images from clipboard, incl. screenshots.
   *  Accepts the DOM `ClipboardEvent` the Tiptap editor's `handlePaste` editorProp
   *  passes (the pre-refactor textarea's React event was structurally compatible;
   *  only `clipboardData` + `preventDefault()` are read, both native). */
  handlePaste: (e: ClipboardEvent) => void
  removeAttachment: (id: string) => void
  /** Drops `sent` (every attachment when omitted). One that finished reading mid-send stays. */
  clearAttachments: (sent?: readonly PendingAttachment[]) => void
  /** Whether the OS picker affordance should be shown (resource_link, always supported). */
  canPick: boolean
  /** Whether a picked image can attach: inline when capable, else a desktop temp-file link. */
  canPickImages: boolean
  /** Whether drag/paste can produce an accepted block for this agent. */
  canDropPaste: boolean
}

function formatWebImagePreprocessError(err: WebImagePreprocessError): string {
  const name = err.fileName || 'image'
  switch (err.code) {
    case 'input-too-large':
      return `${name}: image file is too large to process`
    case 'too-many-pixels':
      return `${name}: image resolution is too large to process`
    case 'decode-failed':
      return `${name}: failed to decode image`
    case 'encode-failed':
      return `${name}: failed to compress image`
    case 'output-too-large':
      return `${name}: image still exceeds 10 MB after compression`
  }
}

type AddFileTaskResult =
  | { ok: true; attachment: PendingAttachment }
  | { ok: false; kind: 'stale' }
  | { ok: false; kind: 'too-large' }
  | { ok: false; kind: 'need-embed' }
  | { ok: false; kind: 'need-desktop' }
  | { ok: false; kind: 'need-image-cap' }
  | { ok: false; kind: 'read-error' }
  | { ok: false; kind: 'image-error'; message: string }

/**
 * Shared composer attachment engine for the Agent Chat input and the new-thread
 * launcher. Encodes the hybrid attachment transport: OS picker -> path
 * `resource_link` (images read inline when capable); drag/paste -> inline
 * base64 image or embedded text resource, gated by capability.
 */
export function useComposerAttachments(opts: {
  imageCapable: boolean
  embedCapable: boolean
  disabled: boolean
  /**
   * Active session/bot scope key. When it changes, staged attachments are
   * cleared and any in-flight async preprocessing/read results from the
   * previous scope are discarded so they can never leak into the new session.
   */
  scopeKey?: string
}): ComposerAttachments {
  const { imageCapable, embedCapable, disabled, scopeKey } = opts
  const [attachments, setAttachments] = useState<PendingAttachment[]>([])
  // Mirror of `attachments` read by cleanup paths (remove / unmount / scope
  // switch) so they can delete app-owned temp files without side effects
  // inside state updaters.
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  // Generation counter + mount guard for async attachment work (web image
  // compression, file reads, clipboard decode). Incremented on unmount, scope
  // switch, and full draft clear so stale async results are dropped cleanly.
  const generationRef = useRef(0)
  const mountedRef = useRef(true)
  const prevScopeKeyRef = useRef(scopeKey)

  const isCurrentGeneration = useCallback(
    (gen: number) => mountedRef.current && generationRef.current === gen,
    []
  )

  // Discard any still-staged app-owned temp files when the composer unmounts.
  // `clearAttachments` clears the ref synchronously before React state updates,
  // so sent/discarded attachments are invisible here even if unmount races the
  // batched state flush (e.g. launcher hide right after send).
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      for (const a of attachmentsRef.current) {
        if (a.kind === 'file-ref' && a.appOwnedTemp) void deleteTempFile(a.path)
      }
    }
  }, [])

  // Invalidate in-flight async preprocessing/reads and clear staged attachments
  // when switching between sessions or bots in place.
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return
    prevScopeKeyRef.current = scopeKey
    generationRef.current += 1
    for (const a of attachmentsRef.current) {
      if (a.kind === 'file-ref' && a.appOwnedTemp) void deleteTempFile(a.path)
    }
    attachmentsRef.current = []
    setAttachments([])
  }, [scopeKey])

  const addPaths = useCallback(async (paths: readonly string[]) => {
    const next: PendingAttachment[] = []
    for (const rawPath of paths) {
      const path = rawPath.trim()
      if (path) next.push(fileRefFromPath(path))
    }
    if (next.length > 0) setAttachments((prev) => [...prev, ...next])
  }, [])

  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const arr = Array.from(files)
      if (arr.length === 0) return
      const gen = generationRef.current

      const settled = await mapWithConcurrency<File, AddFileTaskResult>(
        arr,
        WEB_IMAGE_ENCODE_CONCURRENCY,
        async (f) => {
          if (!isCurrentGeneration(gen)) return { ok: false, kind: 'stale' }

          const localPath = localPathForFile(f)
          if (localPath) {
            // Native drag payloads with a real path attach in place (no temp copy).
            return { ok: true, attachment: fileRefFromPath(localPath, f.name) }
          }

          const mimeType = fileMimeType(f)
          if (isImageMime(mimeType)) {
            // Images always attach: inline base64 when the agent accepts images,
            // otherwise a temp-file resource_link the agent can read by path.
            // The size cap only guards the inline base64 path — a temp-link
            // attachment is read by path, so large images still attach (without a
            // preview) instead of being rejected.
            if (imageCapable) {
              if (!isTauriContext()) {
                try {
                  const prepared = await preprocessWebImageAttachment(f, {
                    mimeType,
                    maxOutputBytes: MAX_IMAGE_BYTES
                  })
                  if (!isCurrentGeneration(gen)) return { ok: false, kind: 'stale' }
                  if (prepared.file.size > MAX_IMAGE_BYTES) {
                    return { ok: false, kind: 'too-large' }
                  }
                  const attachment = await readImageAsAttachment(prepared.file, prepared.mimeType)
                  if (!isCurrentGeneration(gen)) return { ok: false, kind: 'stale' }
                  return { ok: true, attachment }
                } catch (err: unknown) {
                  if (!isCurrentGeneration(gen)) return { ok: false, kind: 'stale' }
                  if (err instanceof WebImagePreprocessError) {
                    void logFrontendError({
                      level: 'warn',
                      source: 'useComposerAttachments.webImage',
                      message: `Web image preprocess failed (${err.code}, ${f.size} bytes)`
                    })
                    return {
                      ok: false,
                      kind: 'image-error',
                      message: formatWebImagePreprocessError(err)
                    }
                  }
                  return { ok: false, kind: 'read-error' }
                }
              }

              if (f.size > MAX_IMAGE_BYTES) return { ok: false, kind: 'too-large' }
              try {
                const attachment = await readImageAsAttachment(f, mimeType)
                if (!isCurrentGeneration(gen)) return { ok: false, kind: 'stale' }
                return { ok: true, attachment }
              } catch {
                return { ok: false, kind: 'read-error' }
              }
            }
            if (!isTauriContext()) {
              // Web has no temp path — inline without imageCapable is unusable.
              return { ok: false, kind: 'need-image-cap' }
            }
            try {
              const attachment = await fileToTempLink(f, mimeType)
              if (!isCurrentGeneration(gen)) {
                if (attachment.kind === 'file-ref' && attachment.appOwnedTemp) {
                  void deleteTempFile(attachment.path)
                }
                return { ok: false, kind: 'stale' }
              }
              return { ok: true, attachment }
            } catch {
              return { ok: false, kind: 'read-error' }
            }
          }

          if (isTextLike(f.name, mimeType)) {
            if (!embedCapable) return { ok: false, kind: 'need-embed' }
            if (f.size <= MAX_EMBED_BYTES) {
              try {
                const attachment = await readTextAsAttachment(f, mimeType)
                if (!isCurrentGeneration(gen)) return { ok: false, kind: 'stale' }
                return { ok: true, attachment }
              } catch {
                return { ok: false, kind: 'read-error' }
              }
            }
            if (isTauriContext()) {
              try {
                const attachment = await fileToTempLink(f, mimeType)
                if (!isCurrentGeneration(gen)) {
                  if (attachment.kind === 'file-ref' && attachment.appOwnedTemp) {
                    void deleteTempFile(attachment.path)
                  }
                  return { ok: false, kind: 'stale' }
                }
                return { ok: true, attachment }
              } catch {
                return { ok: false, kind: 'read-error' }
              }
            }
            return { ok: false, kind: 'too-large' }
          }

          if (!isTauriContext()) {
            // Web drag/paste has File bytes only — no local path for a resource_link.
            return { ok: false, kind: 'need-desktop' }
          }
          if (f.size > MAX_TEMP_LINK_BYTES) {
            return { ok: false, kind: 'too-large' }
          }
          // PDF, Office, archives, audio/video and other binaries: persist to an
          // app-owned temp file linked by path (cleaned up when the session closes).
          try {
            const attachment = await fileToTempLink(f, mimeType)
            if (!isCurrentGeneration(gen)) {
              if (attachment.kind === 'file-ref' && attachment.appOwnedTemp) {
                void deleteTempFile(attachment.path)
              }
              return { ok: false, kind: 'stale' }
            }
            return { ok: true, attachment }
          } catch {
            return { ok: false, kind: 'read-error' }
          }
        }
      )

      if (!isCurrentGeneration(gen)) {
        for (const item of settled) {
          if (item.ok && item.attachment.kind === 'file-ref' && item.attachment.appOwnedTemp) {
            void deleteTempFile(item.attachment.path)
          }
        }
        return
      }

      const succeeded: PendingAttachment[] = []
      const imageErrors: string[] = []
      let tooLarge = 0
      let needEmbed = 0
      let needDesktop = 0
      let needImageCap = 0
      let readError = 0

      for (const item of settled) {
        if (item.ok) {
          succeeded.push(item.attachment)
          continue
        }
        switch (item.kind) {
          case 'stale':
            break
          case 'too-large':
            tooLarge++
            break
          case 'need-embed':
            needEmbed++
            break
          case 'need-desktop':
            needDesktop++
            break
          case 'need-image-cap':
            needImageCap++
            break
          case 'read-error':
            readError++
            break
          case 'image-error':
            imageErrors.push(item.message)
            break
        }
      }

      if (succeeded.length > 0) {
        setAttachments((prev) => [...prev, ...succeeded])
      }
      for (const msg of imageErrors) {
        toast.error(msg)
      }
      if (readError > 0) toast.error('Failed to read attachment')
      if (tooLarge > 0) toast.error('File too large')
      if (needEmbed > 0)
        toast.error("This agent can't embed files — use the attach button to link by path")
      if (needImageCap > 0) toast.error("This agent can't accept images in the browser")
      if (needDesktop > 0)
        toast.error(
          'Attaching PDFs and other files is available in the desktop app; in the browser, drag or paste text and images only'
        )
    },
    [imageCapable, embedCapable, isCurrentGeneration]
  )

  const pickFiles = useCallback(
    async (options?: BrowserPickOptions) => {
      if (disabled) return
      const gen = generationRef.current

      // Web: no filesystem paths — use a DOM file picker and stage File objects.
      if (!isTauriContext()) {
        try {
          const files = await pickAttachmentFilesBrowser(options)
          if (!isCurrentGeneration(gen)) return
          if (files && files.length > 0) await addFiles(files)
        } catch {
          if (isCurrentGeneration(gen)) toast.error('Failed to open file picker')
        }
        return
      }

      let paths: string[] | null
      try {
        paths = await pickAttachmentPaths()
      } catch {
        if (isCurrentGeneration(gen)) toast.error('Failed to open file picker')
        return
      }
      if (!paths || !isCurrentGeneration(gen)) return
      const next: PendingAttachment[] = []
      let readFell = 0
      for (const path of paths) {
        if (!isCurrentGeneration(gen)) return
        const name = basename(path)
        const mimeType = guessMimeType(name)
        if (isImageMime(mimeType)) {
          if (imageCapable) {
            try {
              next.push(await readImagePathAsAttachment(path, name, mimeType))
            } catch {
              readFell++
              next.push({ kind: 'file-ref', id: attachmentId(), name, mimeType, path })
            }
          } else {
            // Link the path, but read the bytes for a thumbnail preview.
            const previewUrl = await readThumbnail(path, mimeType)
            next.push({ kind: 'file-ref', id: attachmentId(), name, mimeType, path, previewUrl })
          }
        } else {
          // Non-image files (PDF, Office, archives, audio/video, text…) link
          // directly by their real path as an ACP resource_link.
          next.push({ kind: 'file-ref', id: attachmentId(), name, mimeType, path })
        }
      }
      if (!isCurrentGeneration(gen)) return
      if (next.length > 0) setAttachments((prev) => [...prev, ...next])
      if (readFell > 0) toast.error('Could not read image inline — linked by path instead')
    },
    [disabled, imageCapable, addFiles, isCurrentGeneration]
  )

  const handlePaste = useCallback(
    (e: ClipboardEvent) => {
      if (disabled) return
      const data = e.clipboardData
      if (!data) return
      const files = dataTransferFiles(data)
      if (files.length > 0) {
        // addFiles surfaces capability/size errors via toast.
        e.preventDefault()
        void addFiles(files)
        return
      }
      // No DOM file. If there is text on the clipboard, let the normal paste run.
      if (data.getData('text') !== '') return
      // Likely an OS bitmap the webview doesn't expose to the DOM (e.g. a
      // Windows screenshot). Fall back to the Tauri clipboard for an image.
      e.preventDefault()
      const gen = generationRef.current
      void (async () => {
        const att = await readClipboardImageAttachment()
        if (!att || !isCurrentGeneration(gen)) return // empty/non-image clipboard or stale scope
        if (imageCapable) {
          if ((att.base64.length * 3) / 4 > MAX_IMAGE_BYTES) {
            toast.error('Image too large (max 10 MB)')
            return
          }
          setAttachments((prev) => [...prev, att])
          return
        }
        if (!isTauriContext()) {
          toast.error("This agent can't accept images in the browser")
          return
        }
        // Agent can't take inline images but can read files by path: persist
        // the pasted bitmap to a temp file and attach it as a resource_link.
        // No size cap here — the agent reads by path; the preview is skipped
        // inside writeImageBytesToTempLink when the file is too large.
        try {
          const link = await writeBytesToTempLink(
            base64ToBytes(att.base64),
            'pasted-image.png',
            'image/png'
          )
          if (!isCurrentGeneration(gen)) {
            if (link.kind === 'file-ref' && link.appOwnedTemp) void deleteTempFile(link.path)
            return
          }
          setAttachments((prev) => [...prev, link])
        } catch {
          if (isCurrentGeneration(gen)) toast.error('Failed to attach pasted image')
        }
      })()
    },
    [disabled, addFiles, imageCapable, isCurrentGeneration]
  )

  const removeAttachment = useCallback(
    (id: string) => {
      // Frozen like pick/paste while `disabled`: the Report a Bug dialog
      // snapshots `attachments.length` at submit and must not let a removal
      // race mutate what the report claims to carry.
      if (disabled) return
      const removed = attachmentsRef.current.find((a) => a.id === id)
      if (removed && removed.kind === 'file-ref' && removed.appOwnedTemp) {
        void deleteTempFile(removed.path)
      }
      setAttachments((prev) => prev.filter((a) => a.id !== id))
    },
    [disabled]
  )

  // Send-path reset: drops React state WITHOUT deleting app-owned temp files,
  // because the agent reads them by path during the turn. Callers register the
  // paths via `appOwnedTempPaths(sent)` before calling this so they are deleted
  // when the session closes. Clear the ref immediately so unmount cleanup
  // cannot see attachments that are already being sent.
  // When called with no `sent` list (full draft clear), also bump the
  // generation counter so any in-flight async compression is discarded.
  const clearAttachments = useCallback((sent?: readonly PendingAttachment[]) => {
    if (!sent) {
      generationRef.current += 1
    }
    const sentIds = new Set(sent?.map((a) => a.id))
    const keep = (list: PendingAttachment[]) => (sent ? list.filter((a) => !sentIds.has(a.id)) : [])
    attachmentsRef.current = keep(attachmentsRef.current)
    setAttachments(keep)
  }, [])

  return {
    attachments,
    addFiles,
    addPaths,
    pickFiles,
    handlePaste,
    removeAttachment,
    clearAttachments,
    canPick: !disabled,
    canPickImages: !disabled && (imageCapable || isTauriContext()),
    // Drag/paste is always accepted while enabled: images attach (inline or as
    // a temp-file link), and addFiles surfaces per-file capability issues.
    canDropPaste: !disabled
  }
}
