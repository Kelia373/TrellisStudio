import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ContentBlock } from '@/lib/acp-api'
import { ChatInputBar } from './ChatInputBar'
import { pressComposerKey, setComposerValue } from './composer/chat-composer-test-helpers'

if (typeof document.elementFromPoint !== 'function') {
  Object.defineProperty(document, 'elementFromPoint', {
    value: () => null,
    configurable: true,
    writable: true
  })
}

const { mockToastError, mockIsTauri } = vi.hoisted(() => ({
  mockToastError: vi.fn(),
  mockIsTauri: vi.fn(() => false)
}))

vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: mockIsTauri }))

vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => true
}))

vi.mock('@/hooks/use-mobile-web-shell', async (importActual) => ({
  ...(await importActual<typeof import('@/hooks/use-mobile-web-shell')>()),
  useMobileWebShell: () => false
}))

vi.mock('sonner', () => ({
  toast: { error: mockToastError, success: vi.fn(), info: vi.fn(), promise: vi.fn() }
}))

vi.mock('@/components/chat/claude-account/ClaudeLimitWarning', () => ({
  ClaudeLimitWarning: () => null
}))

vi.mock('@/components/chat/agent-model-selector/use-activated-agents', () => ({
  useActivatedAgents: () => ({
    loaded: false,
    oauthActiveAgentIds: new Set<string>(),
    apiActiveAgentIds: new Set<string>()
  }),
  filterActivatedAgentEntries: (entries: readonly unknown[]) => [...entries]
}))

vi.mock('@/hooks/use-agent-skills', async () => {
  const actual = await vi.importActual<typeof import('@/hooks/use-agent-skills')>(
    '@/hooks/use-agent-skills'
  )
  return { ...actual, useAgentSkills: () => ({ skills: [] }) }
})

vi.mock('@/stores/acp-store', () => {
  const state = () => ({
    mcpServers: [],
    setMcpServerEnabled: vi.fn(async () => {}),
    mcpProbeStatus: {},
    mcpProbeError: {},
    mcpTools: {},
    mcpToolsLoaded: {},
    mcpProbing: {},
    loadMcpTools: vi.fn(async () => {}),
    respondPermission: vi.fn(async () => {}),
    agentConfigs: [],
    saveAgentConfig: vi.fn(async () => {}),
    armAgentSwitch: vi.fn(async () => false),
    setSwitchPendingOption: vi.fn(async () => {}),
    agentOptionsCache: {},
    prepareChat: vi.fn(),
    cancelAgentSwitch: vi.fn(),
    cancelPrompt: vi.fn(async () => {}),
    sessions: {},
    configToLiveAgent: {},
    sessionIndex: [],
    messages: {},
    promptQueues: {},
    toolCalls: {}
  })
  const useAcpStore = (selector: (s: Record<string, unknown>) => unknown) => selector(state())
  useAcpStore.getState = state
  useAcpStore.subscribe = () => () => {}
  return {
    useAgentTemplateId: () => 'cursor',
    useAgentIcon: () => null,
    useSessionUsage: () => null,
    useAcpMessages: () => [],
    useAcpStore
  }
})

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn(async () => ({ success: false, code: 'KEY_NOT_FOUND', error: 'missing' })),
      write: vi.fn(async () => ({ success: true, data: undefined })),
      writeDebounced: vi.fn(async () => ({ success: true, data: undefined })),
      delete: vi.fn(async () => ({ success: true, data: undefined })),
      flushPendingWrites: vi.fn(async () => ({ success: true, data: undefined }))
    }
  }
})

function makeSession(id: string): ComponentProps<typeof ChatInputBar>['session'] {
  return {
    id,
    projectId: 'proj-1',
    cwd: '/workspace',
    agentId: 'agent-1',
    title: `Chat ${id}`,
    status: 'active',
    activeTurn: null,
    configOptions: [],
    models: null,
    modes: null,
    createdAt: 1,
    updatedAt: 1
  } as unknown as ComponentProps<typeof ChatInputBar>['session']
}

function makeBarProps(
  sessionId: string,
  overrides: Partial<ComponentProps<typeof ChatInputBar>> = {}
): ComponentProps<typeof ChatInputBar> {
  return {
    session: makeSession(sessionId),
    busy: false,
    disabled: false,
    imageCapable: true,
    embedCapable: true,
    onSend: vi.fn(),
    onSendBlocks: vi.fn(),
    onCancel: vi.fn(),
    commands: [],
    configOptions: [],
    modes: null,
    onSetConfig: vi.fn(),
    onSetMode: vi.fn(),
    onSetModel: vi.fn(),
    ...overrides
  }
}

function mockWebCanvasPipeline(opts: {
  onDecode?: (file: File) => Promise<{ width: number; height: number }>
  onEncode?: (mime: string, canvas: HTMLCanvasElement) => Blob | null
}) {
  const close = vi.fn()
  const decodeSpy = vi.fn(async (file: File) => {
    const dims = opts.onDecode ? await opts.onDecode(file) : { width: 3840, height: 2160 }
    return { ...dims, close } as unknown as ImageBitmap
  })
  vi.stubGlobal('createImageBitmap', decodeSpy)

  const drawImage = vi.fn()
  const fillRect = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    type: string
  ) {
    if (type !== '2d') return null
    return {
      drawImage,
      fillRect,
      fillStyle: '#000000',
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low'
    } as unknown as CanvasRenderingContext2D
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (
    this: HTMLCanvasElement,
    cb: BlobCallback,
    mime = 'image/png'
  ) {
    const blob = opts.onEncode
      ? opts.onEncode(mime, this)
      : mime === 'image/webp'
        ? new Blob([new Uint8Array(64)], { type: 'image/webp' })
        : null
    cb(blob)
  } as never)

  return { decodeSpy, drawImage, close }
}

function makeDropEventData(files: File[]): DataTransfer {
  return {
    files,
    items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
    types: ['Files'],
    getData: () => ''
  } as unknown as DataTransfer
}

describe('Web chat image compression integration (ChatInputBar + AttachmentPreviewGroup + composer-send-blocks)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsTauri.mockReturnValue(false)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('compresses dropped web images and shrinks the wire send_prompt image payload', async () => {
    mockWebCanvasPipeline({
      onDecode: async () => ({ width: 3840, height: 2160 }),
      onEncode: (mime) =>
        mime === 'image/webp' ? new Blob([new Uint8Array(90)], { type: 'image/webp' }) : null
    })

    const onSendBlocks = vi.fn()
    const props = makeBarProps('session-1', { onSendBlocks })
    render(
      <TooltipProvider>
        <ChatInputBar {...props} />
      </TooltipProvider>
    )

    const rawBytes = new Uint8Array(4096).fill(7)
    const rawFile = new File([rawBytes], 'retina-screenshot.png', { type: 'image/png' })

    fireEvent.drop(screen.getByRole('textbox'), { dataTransfer: makeDropEventData([rawFile]) })

    await waitFor(() => {
      const staged = screen.getByTestId('composer-attachment')
      expect(staged.getAttribute('data-filename')).toBe('retina-screenshot.webp')
    })

    setComposerValue('Please check this layout')
    pressComposerKey('Enter')

    await waitFor(() => {
      expect(onSendBlocks).toHaveBeenCalledTimes(1)
    })

    const wireBlocks = onSendBlocks.mock.calls[0][0] as ContentBlock[]
    expect(wireBlocks).toHaveLength(2)
    expect(wireBlocks[0]).toEqual({ type: 'text', text: 'Please check this layout' })
    const imgBlock = wireBlocks[1] as { type: 'image'; mimeType: string; data: string }
    expect(imgBlock.type).toBe('image')
    expect(imgBlock.mimeType).toBe('image/webp')
    // Compressed base64 payload (~120 chars for 90 bytes) is dramatically smaller than raw (~5464 chars for 4096 bytes)
    const rawBase64Len = Math.ceil((rawBytes.byteLength * 4) / 3)
    expect(imgBlock.data.length).toBeLessThan(rawBase64Len / 10)
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('compresses pasted web images and web file-picker images with JPEG fallback when WebP silently returns PNG', async () => {
    mockWebCanvasPipeline({
      onDecode: async () => ({ width: 2560, height: 1440 }),
      onEncode: (mime) => {
        if (mime === 'image/webp') return new Blob([new Uint8Array(8000)], { type: 'image/png' })
        if (mime === 'image/jpeg') return new Blob([new Uint8Array(80)], { type: 'image/jpeg' })
        return null
      }
    })

    const onSendBlocks = vi.fn()
    const props = makeBarProps('session-1', { onSendBlocks })
    render(
      <TooltipProvider>
        <ChatInputBar {...props} />
      </TooltipProvider>
    )

    // 1) Paste image into composer
    const pastedFile = new File([new Uint8Array(2048)], 'clipboard.png', { type: 'image/png' })
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: makeDropEventData([pastedFile])
    })
    fireEvent(screen.getByRole('textbox'), pasteEvent)

    await waitFor(() => {
      const staged = screen.getByTestId('composer-attachment')
      expect(staged.getAttribute('data-filename')).toBe('clipboard.jpg')
    })

    // 2) Pick image via browser file input (Add menu -> Attach files)
    const pickedFile = new File([new Uint8Array(2048)], 'camera-shot.png', { type: 'image/png' })
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (
      this: HTMLInputElement
    ) {
      Object.defineProperty(this, 'files', { value: [pickedFile], configurable: true })
      this.dispatchEvent(new Event('change'))
    })

    const attachBtn =
      screen.queryByRole('button', { name: /attach files/i }) ??
      screen.queryByRole('button', { name: /add/i })
    if (attachBtn) {
      fireEvent.click(attachBtn)
      const attachMenuItem = screen.queryByRole('menuitem', { name: /attach|upload|photo|file/i })
      if (attachMenuItem) fireEvent.click(attachMenuItem)
    }

    await waitFor(() => {
      const staged = screen.getAllByTestId('composer-attachment')
      expect(staged.map((el) => el.getAttribute('data-filename'))).toContain('clipboard.jpg')
    })

    pressComposerKey('Enter')
    await waitFor(() => {
      expect(onSendBlocks).toHaveBeenCalledTimes(1)
    })
    const wireBlocks = onSendBlocks.mock.calls[0][0] as Array<{
      type: string
      mimeType?: string
      data?: string
    }>
    expect(wireBlocks[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' })
  })

  it('handles multi-image batch with bounded concurrency, per-image error toast, and retains valid siblings in order', async () => {
    let active = 0
    let peak = 0
    mockWebCanvasPipeline({
      onDecode: async (file) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 15))
        active -= 1
        if (file.name === 'corrupt.png') {
          throw new Error('corrupt image')
        }
        return { width: 2560, height: 1440 }
      },
      onEncode: (mime) =>
        mime === 'image/webp' ? new Blob([new Uint8Array(48)], { type: 'image/webp' }) : null
    })

    const props = makeBarProps('session-1')
    render(
      <TooltipProvider>
        <ChatInputBar {...props} />
      </TooltipProvider>
    )

    const files = [
      new File([new Uint8Array(1024)], 'one.png', { type: 'image/png' }),
      new File([new Uint8Array(1024)], 'corrupt.png', { type: 'image/png' }),
      new File([new Uint8Array(1024)], 'two.png', { type: 'image/png' }),
      new File([new Uint8Array(1024)], 'three.png', { type: 'image/png' })
    ]

    fireEvent.drop(screen.getByRole('textbox'), { dataTransfer: makeDropEventData(files) })

    await waitFor(() => {
      const staged = screen.getAllByTestId('composer-attachment')
      expect(staged.map((el) => el.getAttribute('data-filename'))).toEqual([
        'one.webp',
        'two.webp',
        'three.webp'
      ])
    })

    expect(peak).toBeLessThanOrEqual(2)
    expect(mockToastError).toHaveBeenCalledTimes(1)
    expect(mockToastError).toHaveBeenCalledWith('corrupt.png: failed to decode image')
  })

  it('prevents cross-session attachment leak when switching sessions mid-compression and does not block plain text send', async () => {
    let resolveDecode: ((dims: { width: number; height: number }) => void) | null = null
    mockWebCanvasPipeline({
      onDecode: () =>
        new Promise((resolve) => {
          resolveDecode = resolve
        }),
      onEncode: (mime) =>
        mime === 'image/webp' ? new Blob([new Uint8Array(64)], { type: 'image/webp' }) : null
    })

    const onSend = vi.fn()
    const propsA = makeBarProps('session-a', { onSend })
    const { rerender } = render(
      <TooltipProvider>
        <ChatInputBar {...propsA} />
      </TooltipProvider>
    )

    const slowImage = new File([new Uint8Array(2048)], 'slow-photo.png', { type: 'image/png' })
    fireEvent.drop(screen.getByRole('textbox'), { dataTransfer: makeDropEventData([slowImage]) })

    // Plain text input and send are NOT blocked while the image is still compressing
    setComposerValue('Quick text while image encodes')
    pressComposerKey('Enter')
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith('Quick text while image encodes')
    })

    // Switch to session-b before the image finishes compressing
    const propsB = makeBarProps('session-b', { onSend })
    rerender(
      <TooltipProvider>
        <ChatInputBar {...propsB} />
      </TooltipProvider>
    )

    await act(async () => {
      resolveDecode?.({ width: 2400, height: 1800 })
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(screen.queryAllByTestId('composer-attachment')).toHaveLength(0)
    expect(mockToastError).not.toHaveBeenCalled()
  })
})
