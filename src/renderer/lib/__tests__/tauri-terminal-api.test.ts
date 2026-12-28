import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetCommandEngineForTesting, AWAITED_RESEND_DELAYS_MS } from '@/lib/command-engine'
import { __clearCommandJournalForTesting } from '@/lib/command-journal'
import {
  _resetTerminalAttachCursorsForTesting,
  getTerminalAttachCursor
} from '@/lib/terminal-attach-cursor'
import {
  mockAttachResult,
  mockPreservedPty,
  mockSpawnedTerminal,
  mockTerminalStateSnapshot
} from '@/lib/test-utils/terminal'

const { mockInvoke, mockListen } = vi.hoisted(() => ({ mockInvoke: vi.fn(), mockListen: vi.fn() }))

vi.mock('@tauri-apps/api/core', () => {
  // Minimal Tauri binary Channel double: records the `onmessage` handler so
  // tests can drive streamed bytes exactly like the Rust forwarders do.
  class Channel<TMessage = ArrayBuffer> {
    onmessage: ((message: TMessage) => void) | null = null
  }
  return { invoke: mockInvoke, Channel }
})

vi.mock('@tauri-apps/api/event', () => ({
  listen: mockListen
}))

describe('tauri-terminal-api', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetTerminalAttachCursorsForTesting()
    __clearCommandJournalForTesting()
    __resetCommandEngineForTesting()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  })

  it('shares one Tauri listener across multiple onExit subscribers and tears down after last unsubscribe', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}

    const unlisten = vi.fn()

    mockListen.mockResolvedValue(unlisten)

    const { createTauriTerminalApi } = await import('../tauri-terminal-api')
    const api = createTauriTerminalApi()

    const callbackA = vi.fn()
    const callbackB = vi.fn()

    const unsubscribeA = api.onExit(callbackA)
    const unsubscribeB = api.onExit(callbackB)

    await Promise.resolve()

    expect(mockListen).toHaveBeenCalledTimes(1)

    unsubscribeA()
    expect(unlisten).not.toHaveBeenCalled()

    unsubscribeB()
    await Promise.resolve()

    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('registers new native listener after previous shared listener fully unsubscribed', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}

    const unlistenA = vi.fn()
    const unlistenB = vi.fn()

    mockListen.mockResolvedValueOnce(unlistenA).mockResolvedValueOnce(unlistenB)

    const { createTauriTerminalApi } = await import('../tauri-terminal-api')
    const api = createTauriTerminalApi()

    const unsubscribeA = api.onExit(vi.fn())
    await Promise.resolve()
    expect(mockListen).toHaveBeenCalledTimes(1)

    unsubscribeA()
    await Promise.resolve()
    expect(unlistenA).toHaveBeenCalledTimes(1)

    const unsubscribeB = api.onExit(vi.fn())
    await Promise.resolve()
    expect(mockListen).toHaveBeenCalledTimes(2)

    unsubscribeB()
    await Promise.resolve()
    expect(unlistenB).toHaveBeenCalledTimes(1)
  })

  it('skips native listener registration outside Tauri context', async () => {
    const { createTauriTerminalApi } = await import('../tauri-terminal-api')
    const api = createTauriTerminalApi()

    const unsubscribe = api.onExit(vi.fn())
    unsubscribe()

    expect(mockListen).not.toHaveBeenCalled()
  })

  describe('CAP-3 reclaimable leases (claim issuance, attach, rotate, revoke)', () => {
    /** Load the adapter + mocked Channel class together. The dynamic imports
     * keep the vi.mock factories lazy (they only run after the module-level
     * mock fns above are initialized). */
    async function loadApi() {
      const [{ createTauriTerminalApi }, { Channel }] = await Promise.all([
        import('../tauri-terminal-api'),
        import('@tauri-apps/api/core')
      ])
      return { api: createTauriTerminalApi(), Channel }
    }

    type ChannelLike = { onmessage: ((message: ArrayBuffer) => void) | null }

    const SPAWNED = mockSpawnedTerminal({
      id: 'terminal-1752-1',
      shell: 'pwsh',
      cwd: 'C:/dev/project',
      pid: 4242,
      cols: 120,
      rows: 32,
      claim: 'issued-claim-64-hex'
    })

    // Attach-result wire shape pinned by the `toEqual` assertion below — the
    // payload deliberately carries no `snapshot`/`claim` fields (attach
    // consumes the credential, never issues one).
    const ATTACHED = {
      id: 'terminal-1752-1',
      shell: 'pwsh',
      cwd: 'C:/dev/project',
      pid: 4242,
      cols: 120,
      rows: 32,
      latestSeq: 87,
      gap: false
    }

    it('spawn result surfaces the issued claim alongside terminal info', async () => {
      const { api, Channel } = await loadApi()
      mockInvoke.mockResolvedValue({ success: true, data: SPAWNED })

      const result = await api.spawn({ projectId: 'p1', cols: 120, rows: 32 })

      expect(mockInvoke).toHaveBeenCalledTimes(1)
      const [command, args] = mockInvoke.mock.calls[0]
      expect(command).toBe('terminal_spawn')
      expect(args.options).toEqual({
        projectId: 'p1',
        cols: 120,
        rows: 32,
        commandId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/)
      })
      // Output still streams through a raw binary channel (shape unchanged).
      expect(args.onData).toBeInstanceOf(Channel)

      // CAP-3: spawn is the only issuance path — the claim rides alongside
      // the terminal info fields in the same flattened camelCase shape.
      expect(result).toEqual({ success: true, data: SPAWNED })
      if (result.success) {
        expect(result.data.claim).toBe('issued-claim-64-hex')
        expect(result.data.id).toBe('terminal-1752-1')
      }
    })

    it('spawn refused by a host terminal cap surfaces TERMINAL_LIMIT with the numbers and releases the channel', async () => {
      const { api } = await loadApi()
      const refusal = {
        success: false,
        error: 'Terminal limit reached (10 per project, 30 total): this project is at its limit',
        code: 'TERMINAL_LIMIT'
      }
      mockInvoke.mockResolvedValue(refusal)

      const received: Uint8Array[] = []
      const off = api.onData((_terminalId, bytes) => received.push(bytes))
      const result = await api.spawn({ projectId: 'p1' })

      // The host's typed refusal reaches the caller verbatim: stable code,
      // message naming both limits.
      expect(result).toEqual(refusal)

      // No terminal exists, so the stream channel is released.
      const channel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike
      channel.onmessage?.(new Uint8Array([1]).buffer)
      expect(received).toHaveLength(0)

      off()
    })

    it('attach passes terminalId + claim + lastSeq + Channel to terminal_attach and streams bytes by terminal id', async () => {
      const { api, Channel } = await loadApi()
      mockInvoke.mockResolvedValue({ success: true, data: ATTACHED })

      const received: Array<{ terminalId: string; bytes: Uint8Array }> = []
      const off = api.onData((terminalId, bytes) => received.push({ terminalId, bytes }))

      const result = await api.attach('terminal-1752-1', 'lease-claim-64-hex', 12)

      expect(mockInvoke).toHaveBeenCalledTimes(1)
      const [command, args] = mockInvoke.mock.calls[0]
      expect(command).toBe('terminal_attach')
      // The credential gate: id + claim + cursor — never id-only.
      expect(args).toMatchObject({
        terminalId: 'terminal-1752-1',
        claim: 'lease-claim-64-hex',
        lastSeq: 12
      })
      expect(args.onData).toBeInstanceOf(Channel)

      // Attach result: replay cursor + gap flag in camelCase — and it NEVER
      // carries a claim (attach consumes the credential, never issues one).
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toEqual(ATTACHED)
        expect('claim' in result.data).toBe(false)
      }

      // Streamed bytes reach data callbacks keyed by the attached terminal id.
      const channel = args.onData as unknown as ChannelLike
      channel.onmessage?.(new Uint8Array([104, 105]).buffer)
      expect(received).toHaveLength(1)
      expect(received[0].terminalId).toBe('terminal-1752-1')
      expect(Array.from(received[0].bytes)).toEqual([104, 105])

      off()
    })

    it('attach forwards the epoch with the cursor, and sends an untrusted marker for a nonzero cursor without one', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({ success: true, data: ATTACHED })

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 12, 'epoch-1')
      expect(mockInvoke.mock.calls[0][1]).toMatchObject({ lastSeq: 12, logEpoch: 'epoch-1' })

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 12)
      expect(mockInvoke.mock.calls[1][1]).toMatchObject({ lastSeq: 12, logEpoch: '' })

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 0)
      expect(mockInvoke.mock.calls[2][1].logEpoch).toBeUndefined()
    })

    it('attach clears the terminal before a reset replay and keeps replay order', async () => {
      const { api } = await loadApi()
      // The host streams the replay through the channel before the result resolves.
      mockInvoke.mockImplementation(async (_command: string, args: { onData: ChannelLike }) => {
        args.onData.onmessage?.(new Uint8Array([97]).buffer)
        args.onData.onmessage?.(new Uint8Array([98]).buffer)
        return { success: true, data: { ...ATTACHED, reset: true, logEpoch: 'epoch-2' } }
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 500)

      // RIS (ESC c) first, then the whole replay in order.
      expect(received).toEqual([[0x1b, 0x63], [97], [98]])
      off()
    })

    it('attach without a reset delivers the replay as-is', async () => {
      const { api } = await loadApi()
      mockInvoke.mockImplementation(async (_command: string, args: { onData: ChannelLike }) => {
        args.onData.onmessage?.(new Uint8Array([97]).buffer)
        return { success: true, data: { ...ATTACHED, reset: false, logEpoch: 'epoch-2' } }
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 12)

      expect(received).toEqual([[97]])
      off()
    })

    it('attach writes a visible gap notice after the replay when history was evicted', async () => {
      const { api } = await loadApi()
      mockInvoke.mockImplementation(async (_command: string, args: { onData: ChannelLike }) => {
        args.onData.onmessage?.(new Uint8Array([97]).buffer)
        return {
          success: true,
          data: mockAttachResult({ id: 'terminal-1752-1', gap: true, latestSeq: 87 })
        }
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 12, 'epoch-1')

      const rendered = received.map((bytes) => new TextDecoder().decode(new Uint8Array(bytes)))
      expect(rendered[0]).toBe('a')
      expect(rendered.join('')).toContain('[output gap — some history was evicted]')
      expect(received).toHaveLength(2)
      off()
    })

    it('tracks the attach cursor through live chunks and invalidates it on a lag notice', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-cursor-1',
          latestSeq: 10,
          logEpoch: 'epoch-7',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-cursor-1', 'lease-claim-64-hex', 0)
      expect(getTerminalAttachCursor('terminal-cursor-1')).toEqual({
        lastSeq: 10,
        logEpoch: 'epoch-7'
      })

      const channel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike
      channel.onmessage?.(new Uint8Array([1]).buffer)
      channel.onmessage?.(new Uint8Array([2]).buffer)
      expect(getTerminalAttachCursor('terminal-cursor-1')).toEqual({
        lastSeq: 12,
        logEpoch: 'epoch-7'
      })

      const lagNotice = new TextEncoder().encode(
        '\x1b[33m\r\n[output lag \u2014 some bytes were dropped]\r\n\x1b[0m'
      )
      channel.onmessage?.(lagNotice.buffer as ArrayBuffer)
      expect(getTerminalAttachCursor('terminal-cursor-1')).toBeUndefined()
      expect(received).toEqual([[1], [2], Array.from(lagNotice)])
      off()
    })

    it('supersedes the old attach channel and resumes after delivered live chunks without replay', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-cursor-2',
          latestSeq: 4,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-cursor-2', 'claim-1', 1)
      const firstChannel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike
      firstChannel.onmessage?.(new Uint8Array([65]).buffer)
      expect(getTerminalAttachCursor('terminal-cursor-2')).toEqual({
        lastSeq: 5,
        logEpoch: 'epoch-1'
      })

      let releaseSecond: (() => void) | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        await new Promise<void>((resolve) => {
          releaseSecond = resolve
        })
        // A chunk after the resume cursor is the only replay delivered.
        args.onData.onmessage?.(new Uint8Array([66]).buffer)
        return {
          success: true,
          data: mockAttachResult({
            id: 'terminal-cursor-2',
            latestSeq: 6,
            logEpoch: 'epoch-1',
            reset: false,
            gap: false
          })
        }
      })
      const second = api.attach('terminal-cursor-2', 'claim-2', 5, 'epoch-1')
      // In-flight bytes from the superseded forwarder are dropped; the new
      // attach replays only seq > cursor ([66]) exactly once.
      firstChannel.onmessage?.(new Uint8Array([99]).buffer)
      releaseSecond?.()
      await second
      firstChannel.onmessage?.(new Uint8Array([98]).buffer)

      expect(received).toEqual([[65], [66]])
      expect(getTerminalAttachCursor('terminal-cursor-2')).toEqual({
        lastSeq: 6,
        logEpoch: 'epoch-1'
      })
      const secondChannel = mockInvoke.mock.calls[1][1].onData as unknown as ChannelLike
      secondChannel.onmessage?.(new Uint8Array([67]).buffer)
      expect(received).toEqual([[65], [66], [67]])
      expect(getTerminalAttachCursor('terminal-cursor-2')).toEqual({
        lastSeq: 7,
        logEpoch: 'epoch-1'
      })
      off()
    })

    it('restores the previous attach channel when a newer attach is rejected', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-cursor-3',
          latestSeq: 2,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-cursor-3', 'claim-1', 1)
      const firstChannel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike
      mockInvoke.mockResolvedValueOnce({
        success: false,
        error: 'Unauthorized',
        code: 'UNAUTHORIZED'
      })
      const rejected = await api.attach('terminal-cursor-3', 'bad-claim', 2, 'epoch-1')
      expect(rejected.success).toBe(false)

      firstChannel.onmessage?.(new Uint8Array([70]).buffer)
      expect(received).toEqual([[70]])
      expect(getTerminalAttachCursor('terminal-cursor-3')).toEqual({
        lastSeq: 3,
        logEpoch: 'epoch-1'
      })
      off()
    })

    it('flushes old-channel output in order exactly once when a concurrent reattach is rejected', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-cursor-4',
          latestSeq: 4,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))

      await api.attach('terminal-cursor-4', 'claim-1', 1)
      const oldChannel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike

      let releaseRejected: ((value: unknown) => void) | null = null
      let newChannel: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        newChannel = args.onData
        return await new Promise((resolve) => {
          releaseRejected = resolve
        })
      })
      const pending = api.attach('terminal-cursor-4', 'claim-2', 4, 'epoch-1')
      oldChannel.onmessage?.(new Uint8Array([65]).buffer)
      oldChannel.onmessage?.(new Uint8Array([66]).buffer)
      oldChannel.onmessage?.(new Uint8Array([67]).buffer)
      expect(received).toEqual([])
      releaseRejected?.({
        success: false,
        error: 'Unauthorized',
        code: 'UNAUTHORIZED'
      })
      const rejected = await pending
      expect(rejected.success).toBe(false)

      // The host kept the old forwarder: bytes buffered while the rejected
      // attach was pending are delivered once in arrival order and advance
      // the cursor from 4 -> 7.
      expect(received).toEqual([[65], [66], [67]])
      expect(getTerminalAttachCursor('terminal-cursor-4')).toEqual({
        lastSeq: 7,
        logEpoch: 'epoch-1'
      })
      oldChannel.onmessage?.(new Uint8Array([68]).buffer)
      expect(received).toEqual([[65], [66], [67], [68]])
      expect(getTerminalAttachCursor('terminal-cursor-4')).toEqual({
        lastSeq: 8,
        logEpoch: 'epoch-1'
      })

      // A retry resumes from the advanced cursor; its replay is delivered
      // exactly once with no duplicate of [65..68].
      let retryChannel: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        retryChannel = args.onData
        args.onData.onmessage?.(new Uint8Array([69]).buffer)
        return {
          success: true,
          data: mockAttachResult({
            id: 'terminal-cursor-4',
            latestSeq: 9,
            logEpoch: 'epoch-1',
            reset: false,
            gap: false
          })
        }
      })
      await api.attach('terminal-cursor-4', 'claim-3', 8, 'epoch-1')
      expect(received).toEqual([[65], [66], [67], [68], [69]])
      expect(getTerminalAttachCursor('terminal-cursor-4')).toEqual({
        lastSeq: 9,
        logEpoch: 'epoch-1'
      })
      retryChannel?.onmessage?.(new Uint8Array([70]).buffer)
      expect(received).toEqual([[65], [66], [67], [68], [69], [70]])
      expect(newChannel).not.toBeNull()
      off()
    })

    it('serializes same-PTY attach and keeps A alive when B is rejected, with A output continuing', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-1',
          latestSeq: 2,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))
      await api.attach('terminal-serial-1', 'claim-old', 1)
      const oldChannel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike

      let releaseA: ((value: unknown) => void) | null = null
      let channelA: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        channelA = args.onData
        return await new Promise((resolve) => {
          releaseA = resolve
        })
      })
      const attachA = api.attach('terminal-serial-1', 'claim-A', 2, 'epoch-1')

      let releaseB: ((value: unknown) => void) | null = null
      let channelB: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        channelB = args.onData
        return await new Promise((resolve) => {
          releaseB = resolve
        })
      })
      const attachB = api.attach('terminal-serial-1', 'claim-B', 2, 'epoch-1')
      // B must not reach the host while A is still in flight.
      expect(mockInvoke).toHaveBeenCalledTimes(2)
      expect(
        mockInvoke.mock.calls.some(
          ([, args]) => (args as { claim?: string } | undefined)?.claim === 'claim-B'
        )
      ).toBe(false)

      oldChannel.onmessage?.(new Uint8Array([79]).buffer)
      channelA?.onmessage?.(new Uint8Array([65]).buffer)
      expect(received).toEqual([])
      releaseA?.({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-1',
          latestSeq: 3,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const resultA = await attachA
      expect(resultA.success).toBe(true)
      // A installed its stream; old buffered [79] is covered by A's replay
      // cursor [65] and discarded without duplication.
      expect(received).toEqual([[65]])
      expect(getTerminalAttachCursor('terminal-serial-1')).toEqual({
        lastSeq: 3,
        logEpoch: 'epoch-1'
      })

      // B now runs against the host after A completed: its queued resume
      // cursor is re-based 2 -> 3 so it cannot replay [65] again.
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(3)
      })
      expect(mockInvoke.mock.calls[2][1]).toMatchObject({
        terminalId: 'terminal-serial-1',
        claim: 'claim-B',
        lastSeq: 3,
        logEpoch: 'epoch-1'
      })
      expect(channelB).not.toBeNull()
      // A's live output while B is pending is buffered, not lost.
      channelA?.onmessage?.(new Uint8Array([66]).buffer)
      expect(received).toEqual([[65]])
      releaseB?.({
        success: false,
        error: 'Unauthorized',
        code: 'UNAUTHORIZED'
      })
      const resultB = await attachB
      expect(resultB.success).toBe(false)
      // B was rejected before replacing A: A stream restored, buffered [66]
      // delivered once in order, and A continues receiving [67].
      expect(received).toEqual([[65], [66]])
      expect(getTerminalAttachCursor('terminal-serial-1')).toEqual({
        lastSeq: 4,
        logEpoch: 'epoch-1'
      })
      channelA?.onmessage?.(new Uint8Array([67]).buffer)
      expect(received).toEqual([[65], [66], [67]])
      expect(getTerminalAttachCursor('terminal-serial-1')).toEqual({
        lastSeq: 5,
        logEpoch: 'epoch-1'
      })
      off()
    })

    it('serializes double-success attaches without duplicate replay and advances the queued cursor', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-2',
          latestSeq: 4,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))
      await api.attach('terminal-serial-2', 'claim-old', 1)
      const oldChannel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike

      let releaseA: ((value: unknown) => void) | null = null
      let channelA: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        channelA = args.onData
        return await new Promise((resolve) => {
          releaseA = resolve
        })
      })
      const attachA = api.attach('terminal-serial-2', 'claim-A', 4, 'epoch-1')

      let releaseB: ((value: unknown) => void) | null = null
      let channelB: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        channelB = args.onData
        return await new Promise((resolve) => {
          releaseB = resolve
        })
      })
      const attachB = api.attach('terminal-serial-2', 'claim-B', 4, 'epoch-1')

      oldChannel.onmessage?.(new Uint8Array([79]).buffer)
      channelA?.onmessage?.(new Uint8Array([65]).buffer)
      releaseA?.({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-2',
          latestSeq: 5,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      await attachA
      expect(received).toEqual([[65]])
      expect(getTerminalAttachCursor('terminal-serial-2')).toEqual({
        lastSeq: 5,
        logEpoch: 'epoch-1'
      })

      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledTimes(3)
      })
      expect(mockInvoke.mock.calls[2][1]).toMatchObject({
        claim: 'claim-B',
        lastSeq: 5,
        logEpoch: 'epoch-1'
      })
      // A live chunk during B's pending period is buffered; B's replay [66]
      // covers it, so retiring A discards buffered bytes (no duplicate).
      channelA?.onmessage?.(new Uint8Array([66]).buffer)
      channelB?.onmessage?.(new Uint8Array([66]).buffer)
      releaseB?.({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-2',
          latestSeq: 6,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      await attachB
      expect(received).toEqual([[65], [66]])
      expect(getTerminalAttachCursor('terminal-serial-2')).toEqual({
        lastSeq: 6,
        logEpoch: 'epoch-1'
      })
      oldChannel.onmessage?.(new Uint8Array([80]).buffer)
      channelA?.onmessage?.(new Uint8Array([81]).buffer)
      channelB?.onmessage?.(new Uint8Array([68]).buffer)
      expect(received).toEqual([[65], [66], [68]])
      expect(getTerminalAttachCursor('terminal-serial-2')).toEqual({
        lastSeq: 7,
        logEpoch: 'epoch-1'
      })
      off()
    })

    it('kill cancels queued attach and prevents in-flight/queued attaches from resurrecting output', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-3',
          latestSeq: 2,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const received: number[][] = []
      const off = api.onData((_id, bytes) => received.push(Array.from(bytes)))
      await api.attach('terminal-serial-3', 'claim-old', 1)
      const oldChannel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike

      let releaseA: ((value: unknown) => void) | null = null
      let channelA: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        channelA = args.onData
        return await new Promise((resolve) => {
          releaseA = resolve
        })
      })
      const attachA = api.attach('terminal-serial-3', 'claim-A', 2, 'epoch-1')
      const attachB = api.attach('terminal-serial-3', 'claim-B', 2, 'epoch-1')
      expect(mockInvoke).toHaveBeenCalledTimes(2)

      channelA?.onmessage?.(new Uint8Array([65]).buffer)
      mockInvoke.mockResolvedValueOnce({ success: true, data: undefined })
      const killed = await api.kill('terminal-serial-3')
      expect(killed.success).toBe(true)
      // Queued B is cancelled immediately without reaching the host.
      const resultB = await attachB
      expect(resultB.success).toBe(false)
      expect(
        mockInvoke.mock.calls.some(
          ([, args]) => (args as { claim?: string } | undefined)?.claim === 'claim-B'
        )
      ).toBe(false)
      expect(getTerminalAttachCursor('terminal-serial-3')).toBeUndefined()

      // The already-in-flight A result must not install a stream after kill.
      releaseA?.({
        success: true,
        data: mockAttachResult({
          id: 'terminal-serial-3',
          latestSeq: 5,
          logEpoch: 'epoch-1',
          reset: false,
          gap: false
        })
      })
      const resultA = await attachA
      expect(resultA).toMatchObject({ success: false, code: 'TERMINAL_NOT_FOUND' })
      oldChannel.onmessage?.(new Uint8Array([70]).buffer)
      channelA?.onmessage?.(new Uint8Array([71]).buffer)
      expect(received).toEqual([])
      expect(getTerminalAttachCursor('terminal-serial-3')).toBeUndefined()
      off()
    })

    it('does not block attaches for different PTYs', async () => {
      const { api } = await loadApi()
      let releaseX: ((value: unknown) => void) | null = null
      let channelX: ChannelLike | null = null
      mockInvoke.mockImplementationOnce(async (_command: string, args: { onData: ChannelLike }) => {
        channelX = args.onData
        return await new Promise((resolve) => {
          releaseX = resolve
        })
      })
      const attachX = api.attach('terminal-parallel-x', 'claim-x', 1)

      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({
          id: 'terminal-parallel-y',
          latestSeq: 1,
          logEpoch: 'epoch-y',
          reset: false,
          gap: false
        })
      })
      const resultY = await api.attach('terminal-parallel-y', 'claim-y', 1)
      expect(resultY.success).toBe(true)
      expect(getTerminalAttachCursor('terminal-parallel-y')).toEqual({
        lastSeq: 1,
        logEpoch: 'epoch-y'
      })
      expect(mockInvoke).toHaveBeenCalledTimes(2)

      releaseX?.({
        success: true,
        data: mockAttachResult({
          id: 'terminal-parallel-x',
          latestSeq: 3,
          logEpoch: 'epoch-x',
          reset: false,
          gap: false
        })
      })
      const resultX = await attachX
      expect(resultX.success).toBe(true)
      expect(getTerminalAttachCursor('terminal-parallel-x')).toEqual({
        lastSeq: 3,
        logEpoch: 'epoch-x'
      })
      channelX?.onmessage?.(new Uint8Array([88]).buffer)
      expect(getTerminalAttachCursor('terminal-parallel-x')).toEqual({
        lastSeq: 4,
        logEpoch: 'epoch-x'
      })
    })

    it('attach dispatches the state snapshot to cwd, git, exit-code and exit subscribers', async () => {
      ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
      mockListen.mockImplementation(async () => vi.fn())
      const { api } = await loadApi()
      const gitStatus = {
        modified: 2,
        staged: 1,
        untracked: 3,
        ahead: 1,
        behind: 0,
        hasChanges: true
      }
      mockInvoke.mockResolvedValue({
        success: true,
        data: mockAttachResult({
          id: 'terminal-1752-1',
          snapshot: mockTerminalStateSnapshot({
            cwd: '/next',
            gitBranch: 'feature/x',
            gitStatus,
            exitCode: 7,
            exited: true
          })
        })
      })
      const cwd = vi.fn()
      const branch = vi.fn()
      const status = vi.fn()
      const exitCode = vi.fn()
      const exit = vi.fn()
      const offs = [
        api.onCwdChanged(cwd),
        api.onGitBranchChanged(branch),
        api.onGitStatusChanged(status),
        api.onExitCodeChanged(exitCode),
        api.onExit(exit)
      ]

      const result = await api.attach('terminal-1752-1', 'lease-claim-64-hex', 0)

      expect(result.success).toBe(true)
      expect(cwd).toHaveBeenCalledWith('terminal-1752-1', '/next')
      expect(branch).toHaveBeenCalledWith('terminal-1752-1', 'feature/x')
      expect(status).toHaveBeenCalledWith('terminal-1752-1', gitStatus)
      expect(exitCode).toHaveBeenCalledWith('terminal-1752-1', 7)
      expect(exit).toHaveBeenCalledWith('terminal-1752-1', 7, undefined)
      for (const off of offs) off()
    })

    it('attach snapshot preserves null branch/status and skips absent cwd/exit values', async () => {
      ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
      mockListen.mockImplementation(async () => vi.fn())
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({
        success: true,
        data: mockAttachResult({
          id: 'terminal-1752-1',
          snapshot: mockTerminalStateSnapshot({
            cwd: null,
            gitBranch: null,
            gitStatus: null,
            exitCode: null,
            exited: false
          })
        })
      })
      const cwd = vi.fn()
      const branch = vi.fn()
      const status = vi.fn()
      const exitCode = vi.fn()
      const exit = vi.fn()
      const offs = [
        api.onCwdChanged(cwd),
        api.onGitBranchChanged(branch),
        api.onGitStatusChanged(status),
        api.onExitCodeChanged(exitCode),
        api.onExit(exit)
      ]

      await api.attach('terminal-1752-1', 'lease-claim-64-hex', 0)

      expect(cwd).not.toHaveBeenCalled()
      expect(branch).toHaveBeenCalledWith('terminal-1752-1', null)
      expect(status).toHaveBeenCalledWith('terminal-1752-1', null)
      expect(exitCode).not.toHaveBeenCalled()
      expect(exit).not.toHaveBeenCalled()
      for (const off of offs) off()
    })

    it('never presents an id-only attach: empty claim fails without an invoke', async () => {
      const { api } = await loadApi()

      const result = await api.attach('terminal-1752-1', '', 0)

      expect(result).toEqual({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' })
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it('attach failure surfaces the generic UNAUTHORIZED IpcResult error and releases the channel', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' })

      const received: Array<{ terminalId: string; bytes: Uint8Array }> = []
      const off = api.onData((terminalId, bytes) => received.push({ terminalId, bytes }))

      const result = await api.attach('terminal-1752-1', 'stolen-or-rotated-claim', 0)

      // The host's single generic rejection surfaces verbatim — no detail
      // distinguishing unknown terminal vs wrong/revoked claim (no leak).
      expect(result).toEqual({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' })

      // The stream channel is released: a late byte can never reach callbacks.
      const channel = mockInvoke.mock.calls[0][1].onData as unknown as ChannelLike
      expect(typeof channel.onmessage).toBe('function') // swapped for a no-op
      channel.onmessage?.(new Uint8Array([1]).buffer)
      expect(received).toHaveLength(0)

      off()
    })

    it('rotateClaim invokes terminal_rotate_claim with (terminalId, claim) and returns the fresh credential', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({ success: true, data: { claim: 'rotated-claim-64-hex' } })

      const result = await api.rotateClaim('terminal-1752-1', 'lease-claim-64-hex')

      expect(mockInvoke).toHaveBeenCalledTimes(1)
      expect(mockInvoke).toHaveBeenCalledWith('terminal_rotate_claim', {
        terminalId: 'terminal-1752-1',
        claim: 'lease-claim-64-hex',
        commandId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/)
      })
      // Possession-based rotation: the response carries the fresh credential.
      expect(result).toEqual({ success: true, data: { claim: 'rotated-claim-64-hex' } })
    })

    it('revokeClaim invokes terminal_revoke_claim with (terminalId, claim)', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({ success: true, data: undefined })

      const result = await api.revokeClaim('terminal-1752-1', 'lease-claim-64-hex')

      expect(mockInvoke).toHaveBeenCalledTimes(1)
      expect(mockInvoke).toHaveBeenCalledWith('terminal_revoke_claim', {
        terminalId: 'terminal-1752-1',
        claim: 'lease-claim-64-hex',
        commandId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/)
      })
      expect(result).toEqual({ success: true, data: undefined })
    })

    it('a reloaded renderer lists the live PTY and reattaches to it with the fresh claim, spawning nothing', async () => {
      const { api } = await loadApi()
      const preserved = mockPreservedPty({
        id: 'terminal-1752-1',
        shell: 'pwsh',
        cwd: 'C:/dev/project',
        claim: 'reissued-claim-64-hex',
        hasLiveAttachment: false
      })
      mockInvoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
        if (command === 'terminal_list_preserved') return { success: true, data: [preserved] }
        if (command === 'terminal_attach') {
          ;(args.onData as unknown as ChannelLike).onmessage?.(new Uint8Array([111, 107]).buffer)
          return { success: true, data: ATTACHED }
        }
        throw new Error(`unexpected command ${command}`)
      })
      const received: Array<{ terminalId: string; bytes: number[] }> = []
      const off = api.onData((terminalId, bytes) =>
        received.push({ terminalId, bytes: Array.from(bytes) })
      )

      const listed = await api.listPreserved('project-a')
      if (!listed.success) throw new Error(listed.error)
      const attached = await api.attach(listed.data[0].id, listed.data[0].claim ?? '', 0)

      expect(listed.data).toEqual([preserved])
      expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual([
        'terminal_list_preserved',
        'terminal_attach'
      ])
      expect(mockInvoke.mock.calls[0][1]).toEqual({ projectId: 'project-a' })
      expect(mockInvoke.mock.calls[1][1]).toMatchObject({
        terminalId: 'terminal-1752-1',
        claim: 'reissued-claim-64-hex',
        lastSeq: 0
      })
      expect(attached).toEqual({ success: true, data: ATTACHED })
      expect(received).toEqual([{ terminalId: 'terminal-1752-1', bytes: [111, 107] }])

      off()
    })

    it('listPreserved surfaces a host refusal as a failed result', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({
        success: false,
        error: 'missing projectId',
        code: 'VALIDATION_ERROR'
      })

      const result = await api.listPreserved('')

      expect(result).toEqual({
        success: false,
        error: 'missing projectId',
        code: 'VALIDATION_ERROR'
      })
    })

    it('outcome_unknown from a spawn resend surfaces as a failure and is never resent', async () => {
      const { api } = await loadApi()
      mockInvoke.mockRejectedValue('outcome_unknown: no longer known')

      const result = await api.spawn({ projectId: 'p1' })

      expect(result).toMatchObject({ success: false, code: 'OUTCOME_UNKNOWN' })
      expect(mockInvoke).toHaveBeenCalledTimes(1)
    })

    describe('a rotate whose reply was lost (OUTCOME_UNKNOWN)', () => {
      const LOST_ROTATE = {
        success: false,
        error: 'this `terminal_rotate_claim` already ran but its reply is not retained',
        code: 'OUTCOME_UNKNOWN'
      }

      function scriptHost(listed: Array<ReturnType<typeof mockPreservedPty>>): void {
        mockInvoke.mockImplementation(async (command: string) => {
          if (command === 'terminal_spawn') return { success: true, data: SPAWNED }
          if (command === 'terminal_rotate_claim') return LOST_ROTATE
          if (command === 'terminal_list_preserved') return { success: true, data: listed }
          throw new Error(`unexpected command ${command}`)
        })
      }

      it('recovers the fresh claim through list_preserved for a terminal this page spawned', async () => {
        const { api } = await loadApi()
        scriptHost([mockPreservedPty({ id: 'terminal-1752-1', claim: 'recovered-claim' })])
        await api.spawn({ projectId: 'p1' })

        const rotated = await api.rotateClaim('terminal-1752-1', 'issued-claim-64-hex')

        expect(rotated).toEqual({ success: true, data: { claim: 'recovered-claim' } })
        expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual([
          'terminal_spawn',
          'terminal_rotate_claim',
          'terminal_list_preserved'
        ])
        expect(mockInvoke.mock.calls[2][1]).toEqual({
          projectId: 'p1',
          terminalId: 'terminal-1752-1'
        })
      })

      it('recovers the fresh claim for a terminal a reloaded page learned from listPreserved', async () => {
        const { api } = await loadApi()
        scriptHost([mockPreservedPty({ id: 'terminal-9', claim: 'reissued-claim' })])
        await api.listPreserved('project-a')
        scriptHost([mockPreservedPty({ id: 'terminal-9', claim: 'recovered-claim' })])

        const rotated = await api.rotateClaim('terminal-9', 'reissued-claim')

        expect(rotated).toEqual({ success: true, data: { claim: 'recovered-claim' } })
        expect(mockInvoke.mock.calls[2][1]).toEqual({
          projectId: 'project-a',
          terminalId: 'terminal-9'
        })
      })

      it("leaves a sibling terminal's claim usable after recovering another terminal", async () => {
        const { api } = await loadApi()
        const UNAUTHORIZED = { success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' }
        const claims = new Map<string, string>()
        let issued = 0
        const issue = (id: string): string => {
          const claim = `claim-${id}-${++issued}`
          claims.set(id, claim)
          return claim
        }
        mockInvoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
          if (command === 'terminal_spawn') {
            const id = claims.has('a') ? 'b' : 'a'
            return { success: true, data: { ...SPAWNED, id, claim: issue(id) } }
          }
          const terminalId = args.terminalId as string
          if (command === 'terminal_rotate_claim') {
            if (claims.get(terminalId) !== args.claim) return UNAUTHORIZED
            const claim = issue(terminalId)
            return terminalId === 'a' ? LOST_ROTATE : { success: true, data: { claim } }
          }
          if (command === 'terminal_attach') {
            if (claims.get(terminalId) !== args.claim) return UNAUTHORIZED
            return { success: true, data: ATTACHED }
          }
          if (command === 'terminal_list_preserved') {
            const listed = [...claims.keys()].filter((id) => !terminalId || id === terminalId)
            return {
              success: true,
              data: listed.map((id) => mockPreservedPty({ id, claim: issue(id) }))
            }
          }
          throw new Error(`unexpected command ${command}`)
        })
        await api.spawn({ projectId: 'p1' })
        await api.spawn({ projectId: 'p1' })

        const recovered = await api.rotateClaim('a', 'claim-a-1')
        const attachedB = await api.attach('b', 'claim-b-2', 0)
        const rotatedB = await api.rotateClaim('b', 'claim-b-2')

        expect(recovered).toEqual({ success: true, data: { claim: 'claim-a-4' } })
        expect(attachedB).toEqual({ success: true, data: ATTACHED })
        expect(rotatedB).toEqual({ success: true, data: { claim: 'claim-b-5' } })
      })
    })

    it('a spawn resent in-call (reply lost / first run still going) keeps its id, drops the new Channel and attaches with the fresh claim', async () => {
      vi.useFakeTimers()
      try {
        const { api, Channel } = await loadApi()
        mockInvoke
          .mockRejectedValueOnce('command_in_progress: still running')
          .mockResolvedValueOnce({ success: true, data: { ...SPAWNED, claim: 'fresh-claim' } })
          .mockResolvedValueOnce({ success: true, data: ATTACHED })
        const pending = api.spawn({ projectId: 'p1', cwd: '/w' })
        await vi.advanceTimersByTimeAsync(AWAITED_RESEND_DELAYS_MS[0])
        const result = await pending

        const [first, resend, attach] = mockInvoke.mock.calls
        expect(resend[1].options.commandId).toBe(first[1].options.commandId)
        expect(attach[0]).toBe('terminal_attach')
        expect(attach[1]).toMatchObject({
          terminalId: SPAWNED.id,
          claim: 'fresh-claim',
          lastSeq: 0
        })
        expect(attach[1].onData).toBeInstanceOf(Channel)
        expect(attach[1].onData).not.toBe(resend[1].onData)
        expect(result).toEqual({ success: true, data: { ...SPAWNED, claim: 'fresh-claim' } })
      } finally {
        vi.useRealTimers()
      }
    })

    it('a NEW spawn after an uncertain one is a new intent: it gets a different id (never the old PTY)', async () => {
      vi.useFakeTimers()
      try {
        const { api } = await loadApi()
        mockInvoke.mockRejectedValue('command_in_progress: still running')
        const first = api.spawn({ projectId: 'p1', cwd: '/w' })
        for (const delay of AWAITED_RESEND_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay)
        await expect(first).resolves.toMatchObject({ success: false, code: 'COMMAND_IN_PROGRESS' })
        const firstId = mockInvoke.mock.calls[0][1].options.commandId

        mockInvoke.mockReset()
        mockInvoke.mockResolvedValue({ success: true, data: SPAWNED })
        await api.spawn({ projectId: 'p1', cwd: '/w' })
        expect(mockInvoke.mock.calls[0][1].options.commandId).not.toBe(firstId)
      } finally {
        vi.useRealTimers()
      }
    })

    it('kill sends a well-formed commandId; a desktop write sends none (no lost-reply window, no ledger flood)', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({ success: true, data: undefined })

      await api.kill('terminal-1752-1')
      await api.write('terminal-1752-1', 'ls\r')

      expect(mockInvoke).toHaveBeenNthCalledWith(1, 'terminal_kill', {
        terminalId: 'terminal-1752-1',
        commandId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/)
      })
      expect(mockInvoke).toHaveBeenNthCalledWith(2, 'terminal_write', {
        terminalId: 'terminal-1752-1',
        data: 'ls\r'
      })
    })

    it('a failed desktop kill keeps the project mapping so claim recovery still finds the live terminal', async () => {
      const { api } = await loadApi()
      const LOST_ROTATE = {
        success: false,
        error: 'this `terminal_rotate_claim` already ran but its reply is not retained',
        code: 'OUTCOME_UNKNOWN'
      }
      const preserved = mockPreservedPty({
        id: SPAWNED.id,
        shell: 'pwsh',
        cwd: 'C:/dev/project',
        claim: 'recovered-claim'
      })
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === 'terminal_spawn') return { success: true, data: SPAWNED }
        if (command === 'terminal_kill') {
          return { success: false, error: 'still alive', code: 'KILL_FAILED' }
        }
        if (command === 'terminal_rotate_claim') return LOST_ROTATE
        if (command === 'terminal_list_preserved') return { success: true, data: [preserved] }
        throw new Error(`unexpected command ${command}`)
      })

      await api.spawn({ projectId: 'p1' })
      const killed = await api.kill(SPAWNED.id)

      expect(killed).toEqual({ success: false, error: 'still alive', code: 'KILL_FAILED' })
      const rotated = await api.rotateClaim(SPAWNED.id, SPAWNED.claim)
      expect(rotated).toEqual({ success: true, data: { claim: 'recovered-claim' } })
      const listCall = mockInvoke.mock.calls.find(
        ([command]) => command === 'terminal_list_preserved'
      )
      expect(listCall?.[1]).toEqual({ projectId: 'p1', terminalId: SPAWNED.id })
    })

    it('a spawn the host refused mints a NEW id on the next try', async () => {
      const { api } = await loadApi()
      mockInvoke.mockResolvedValue({ success: false, error: 'no shell', code: 'SPAWN_FAILED' })
      await api.spawn({ projectId: 'p1' })
      await api.spawn({ projectId: 'p1' })
      const ids = mockInvoke.mock.calls.map(
        ([, args]) => (args as { options: { commandId: string } }).options.commandId
      )
      expect(ids).toHaveLength(2)
      expect(ids[1]).not.toBe(ids[0])
    })

    it('a spawn whose invoke rejects reports INVOKE_ERROR and mints a NEW id on the next try', async () => {
      const { api } = await loadApi()
      mockInvoke.mockRejectedValue(new Error('no such command'))
      const first = await api.spawn({ projectId: 'p1' })
      await api.spawn({ projectId: 'p1' })
      expect(first).toMatchObject({ success: false, code: 'INVOKE_ERROR' })
      const ids = mockInvoke.mock.calls.map(
        ([, args]) => (args as { options: { commandId: string } }).options.commandId
      )
      expect(ids).toHaveLength(2)
      expect(ids[1]).not.toBe(ids[0])
    })
  })
})
