import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  toastError,
  tauriRef,
  mockPickPaths,
  mockWriteTempFile,
  mockDeleteTempFile,
  mockPreprocessWebImage
} = vi.hoisted(() => ({
  toastError: vi.fn(),
  tauriRef: { current: false },
  mockPickPaths: vi.fn(),
  mockWriteTempFile: vi.fn(async (_bytes: Uint8Array, name: string) => `/tmp/${name}`),
  mockDeleteTempFile: vi.fn(async () => {}),
  mockPreprocessWebImage: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, success: vi.fn(), info: vi.fn(), promise: vi.fn() }
}))

vi.mock('@/lib/tauri-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => tauriRef.current
}))

vi.mock('@/lib/composer-attachments-io', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/composer-attachments-io')>()
  return {
    ...actual,
    pickAttachmentPaths: (...args: unknown[]) => mockPickPaths(...args),
    writeBytesToTempFile: (bytes: Uint8Array, name: string) => mockWriteTempFile(bytes, name),
    preprocessWebImageAttachment: (
      ...args: Parameters<typeof actual.preprocessWebImageAttachment>
    ) =>
      mockPreprocessWebImage.getMockImplementation()
        ? mockPreprocessWebImage(...args)
        : actual.preprocessWebImageAttachment(...args)
  }
})

vi.mock('@/lib/attachment-temp-cleanup', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/attachment-temp-cleanup')>()),
  deleteTempFile: (...args: unknown[]) => mockDeleteTempFile(...args)
}))

import { WebImagePreprocessError } from '@/lib/composer-attachments-io'
import { MAX_EMBED_BYTES, MAX_IMAGE_BYTES, MAX_TEMP_LINK_BYTES } from './chat-attachments'
import { useComposerAttachments } from './use-composer-attachments'

function fakeImage(size: number): File {
  return new File([new Uint8Array(size)], 'shot.png', { type: 'image/png' })
}

function fakeBinaryFile(name: string, type: string, bytes = 8): File {
  return Object.assign(new File([new Uint8Array(bytes)], name, { type }), {
    arrayBuffer: async () => new ArrayBuffer(bytes)
  })
}

describe('useComposerAttachments size/type guards (spec-bug-report-dialog matrix row)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriRef.current = false
    mockWriteTempFile.mockImplementation(async (_bytes: Uint8Array, name: string) => `/tmp/${name}`)
  })

  it('toasts and skips an image over MAX_IMAGE_BYTES', async () => {
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: true, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([fakeImage(MAX_IMAGE_BYTES + 1)])
    })
    expect(toastError).toHaveBeenCalledWith('File too large')
    expect(result.current.attachments).toHaveLength(0)
  })

  it('toasts desktop-only guidance for non-text files in the browser', async () => {
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: true, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([
        new File([new Uint8Array(8)], 'app.bin', { type: 'application/octet-stream' })
      ])
    })
    expect(toastError).toHaveBeenCalledWith(
      'Attaching PDFs and other files is available in the desktop app; in the browser, drag or paste text and images only'
    )
    expect(result.current.attachments).toHaveLength(0)
  })

  it('stages an in-size image as a pending attachment', async () => {
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: true, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([fakeImage(64)])
    })
    expect(toastError).not.toHaveBeenCalled()
    expect(result.current.attachments).toHaveLength(1)
    expect(result.current.attachments[0].mimeType).toBe('image/png')
  })
})

describe('useComposerAttachments common documents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriRef.current = false
    mockWriteTempFile.mockImplementation(async (_bytes: Uint8Array, name: string) => `/tmp/${name}`)
  })

  it('links picked PDF/Office/archive files by their original local path', async () => {
    tauriRef.current = true
    mockPickPaths.mockResolvedValue([
      'C:\\docs\\report.pdf',
      'C:\\docs\\budget.xlsx',
      'C:\\proj\\bundle.zip'
    ])
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: true, embedCapable: true, disabled: false })
    )
    await act(async () => {
      await result.current.pickFiles()
    })
    expect(result.current.attachments.map((a) => a.kind)).toEqual([
      'file-ref',
      'file-ref',
      'file-ref'
    ])
    expect(result.current.attachments).toEqual([
      expect.objectContaining({
        kind: 'file-ref',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        path: 'C:\\docs\\report.pdf'
      }),
      expect.objectContaining({
        kind: 'file-ref',
        name: 'budget.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        path: 'C:\\docs\\budget.xlsx'
      }),
      expect.objectContaining({
        kind: 'file-ref',
        name: 'bundle.zip',
        mimeType: 'application/zip',
        path: 'C:\\proj\\bundle.zip'
      })
    ])
    expect(mockWriteTempFile).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('stages dragged PDF/Office/archive/video files as app-owned temp links on desktop', async () => {
    tauriRef.current = true
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: false, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([
        fakeBinaryFile('report.pdf', 'application/pdf'),
        fakeBinaryFile(
          'brief.docx',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ),
        fakeBinaryFile('bundle.zip', 'application/zip'),
        fakeBinaryFile('clip.mp4', 'video/mp4')
      ])
    })
    expect(toastError).not.toHaveBeenCalled()
    expect(result.current.attachments).toEqual([
      expect.objectContaining({
        kind: 'file-ref',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        path: '/tmp/report.pdf',
        appOwnedTemp: true
      }),
      expect.objectContaining({
        kind: 'file-ref',
        name: 'brief.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        path: '/tmp/brief.docx',
        appOwnedTemp: true
      }),
      expect.objectContaining({
        kind: 'file-ref',
        name: 'bundle.zip',
        mimeType: 'application/zip',
        path: '/tmp/bundle.zip',
        appOwnedTemp: true
      }),
      expect.objectContaining({
        kind: 'file-ref',
        name: 'clip.mp4',
        mimeType: 'video/mp4',
        path: '/tmp/clip.mp4',
        appOwnedTemp: true
      })
    ])
    expect(mockWriteTempFile).toHaveBeenCalledTimes(4)
  })

  it('rejects a desktop drag file over the 50 MB temp-link cap', async () => {
    tauriRef.current = true
    const file = fakeBinaryFile('huge.pdf', 'application/pdf')
    Object.defineProperty(file, 'size', { value: MAX_TEMP_LINK_BYTES + 1 })
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: false, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([file])
    })
    expect(toastError).toHaveBeenCalledWith('File too large')
    expect(result.current.attachments).toHaveLength(0)
    expect(mockWriteTempFile).not.toHaveBeenCalled()
  })

  it('falls back to a temp link for oversized desktop text', async () => {
    tauriRef.current = true
    const text = Object.assign(
      new File([new Uint8Array(MAX_EMBED_BYTES + 1)], 'notes.txt', { type: 'text/plain' }),
      { arrayBuffer: async () => new ArrayBuffer(8) }
    )
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: false, embedCapable: true, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([text])
    })
    expect(toastError).not.toHaveBeenCalled()
    expect(result.current.attachments).toEqual([
      expect.objectContaining({
        kind: 'file-ref',
        name: 'notes.txt',
        mimeType: 'text/plain',
        path: '/tmp/notes.txt',
        appOwnedTemp: true
      })
    ])
  })

  it('uses an existing local path on a dragged File without copying to temp', async () => {
    tauriRef.current = true
    const file = Object.assign(new File(['pdf'], 'spec.pdf', { type: 'application/pdf' }), {
      path: 'D:\\project\\docs\\spec.pdf'
    })
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: false, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([file])
    })
    expect(result.current.attachments).toEqual([
      expect.objectContaining({
        kind: 'file-ref',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        path: 'D:\\project\\docs\\spec.pdf'
      })
    ])
    expect(result.current.attachments[0]).not.toHaveProperty('appOwnedTemp')
    expect(mockWriteTempFile).not.toHaveBeenCalled()
  })

  it('attaches Project Explorer path payloads as file-refs with no temp copy', async () => {
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: false, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addPaths([
        'D:\\project\\docs\\report.pdf',
        'D:\\project\\data\\rows.parquet'
      ])
    })
    expect(result.current.attachments).toEqual([
      expect.objectContaining({
        kind: 'file-ref',
        name: 'report.pdf',
        mimeType: 'application/pdf',
        path: 'D:\\project\\docs\\report.pdf'
      }),
      expect.objectContaining({
        kind: 'file-ref',
        name: 'rows.parquet',
        mimeType: 'application/vnd.apache.parquet',
        path: 'D:\\project\\data\\rows.parquet'
      })
    ])
    expect(mockWriteTempFile).not.toHaveBeenCalled()
  })
})

describe('useComposerAttachments send reset', () => {
  it('keeps an attachment that finished reading while the send was in flight', async () => {
    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: true, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([fakeImage(64)])
    })
    const sent = result.current.attachments
    await act(async () => {
      await result.current.addFiles([
        new File([new Uint8Array(32)], 'late.png', { type: 'image/png' })
      ])
    })

    act(() => result.current.clearAttachments(sent))
    expect(result.current.attachments.map((a) => a.name)).toEqual(['late.png'])

    act(() => result.current.clearAttachments())
    expect(result.current.attachments).toEqual([])
  })
})

describe('useComposerAttachments web image compression & scope isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPreprocessWebImage.mockReset()
    tauriRef.current = false
  })

  it('compresses an over-10MB raw web image before the MAX_IMAGE_BYTES check', async () => {
    const raw = fakeImage(64)
    Object.defineProperty(raw, 'size', { value: MAX_IMAGE_BYTES + 2 * 1024 * 1024 })
    const compressed = new File([new Uint8Array(120)], 'shot.webp', { type: 'image/webp' })
    mockPreprocessWebImage.mockResolvedValue({
      file: compressed,
      mimeType: 'image/webp',
      compressed: true,
      width: 1920,
      height: 1080,
      originalBytes: raw.size,
      outputBytes: compressed.size
    })

    const { result } = renderHook(() =>
      useComposerAttachments({
        imageCapable: true,
        embedCapable: false,
        disabled: false,
        scopeKey: 'session-1'
      })
    )
    await act(async () => {
      await result.current.addFiles([raw])
    })

    expect(mockPreprocessWebImage).toHaveBeenCalledTimes(1)
    expect(toastError).not.toHaveBeenCalled()
    expect(result.current.attachments).toHaveLength(1)
    expect(result.current.attachments[0]).toMatchObject({
      kind: 'image',
      name: 'shot.webp',
      mimeType: 'image/webp'
    })
  })

  it('surfaces per-image preprocess errors without dropping valid sibling images in the batch', async () => {
    const okA = new File([new Uint8Array(40)], 'a.png', { type: 'image/png' })
    const bad = new File([new Uint8Array(40)], 'corrupt.png', { type: 'image/png' })
    const okB = new File([new Uint8Array(40)], 'b.png', { type: 'image/png' })

    mockPreprocessWebImage.mockImplementation(async (file: File) => {
      if (file.name === 'corrupt.png') {
        throw new WebImagePreprocessError('decode-failed', 'corrupt.png', 'decode failed')
      }
      const nextName = file.name.replace(/\.png$/, '.webp')
      const out = new File([new Uint8Array(16)], nextName, { type: 'image/webp' })
      return {
        file: out,
        mimeType: 'image/webp',
        compressed: true,
        originalBytes: file.size,
        outputBytes: out.size
      }
    })

    const { result } = renderHook(() =>
      useComposerAttachments({
        imageCapable: true,
        embedCapable: false,
        disabled: false,
        scopeKey: 'session-1'
      })
    )
    await act(async () => {
      await result.current.addFiles([okA, bad, okB])
    })

    expect(result.current.attachments.map((a) => a.name)).toEqual(['a.webp', 'b.webp'])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError).toHaveBeenCalledWith('corrupt.png: failed to decode image')
  })

  it('discards late compression results when scopeKey switches to another session', async () => {
    let resolveCompress: ((v: unknown) => void) | null = null
    mockPreprocessWebImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCompress = resolve
        })
    )

    const { result, rerender } = renderHook(
      ({ scopeKey }: { scopeKey: string }) =>
        useComposerAttachments({
          imageCapable: true,
          embedCapable: false,
          disabled: false,
          scopeKey
        }),
      { initialProps: { scopeKey: 'session-a' } }
    )

    let pendingPromise!: Promise<void>
    act(() => {
      pendingPromise = result.current.addFiles([fakeImage(64)])
    })

    // Switch session while compression is still in flight
    rerender({ scopeKey: 'session-b' })

    const lateFile = new File([new Uint8Array(24)], 'late.webp', { type: 'image/webp' })
    await act(async () => {
      resolveCompress?.({
        file: lateFile,
        mimeType: 'image/webp',
        compressed: true,
        originalBytes: 64,
        outputBytes: 24
      })
      await pendingPromise
    })

    expect(result.current.attachments).toHaveLength(0)
    expect(toastError).not.toHaveBeenCalled()
  })

  it('discards late compression results after full clearAttachments() or unmount', async () => {
    let resolveCompress: ((v: unknown) => void) | null = null
    mockPreprocessWebImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCompress = resolve
        })
    )

    const { result } = renderHook(() =>
      useComposerAttachments({
        imageCapable: true,
        embedCapable: false,
        disabled: false,
        scopeKey: 'session-a'
      })
    )

    let pendingPromise!: Promise<void>
    act(() => {
      pendingPromise = result.current.addFiles([fakeImage(64)])
    })
    act(() => {
      result.current.clearAttachments()
    })

    const lateFile = new File([new Uint8Array(24)], 'cleared.webp', { type: 'image/webp' })
    await act(async () => {
      resolveCompress?.({
        file: lateFile,
        mimeType: 'image/webp',
        compressed: true,
        originalBytes: 64,
        outputBytes: 24
      })
      await pendingPromise
    })

    expect(result.current.attachments).toHaveLength(0)
  })

  it('does not invoke web image compression in desktop Tauri mode', async () => {
    tauriRef.current = true
    mockPreprocessWebImage.mockImplementation(() => {
      throw new Error('must not be called in Tauri mode')
    })

    const { result } = renderHook(() =>
      useComposerAttachments({ imageCapable: true, embedCapable: false, disabled: false })
    )
    await act(async () => {
      await result.current.addFiles([fakeImage(64)])
    })

    expect(mockPreprocessWebImage).not.toHaveBeenCalled()
    expect(result.current.attachments).toHaveLength(1)
    expect(result.current.attachments[0].mimeType).toBe('image/png')
  })
})
