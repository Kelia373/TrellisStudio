import type { WsEvent } from '@shared/types/web-protocol.types'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/web-auth-gate', () => ({
  flagWebAuthUnauthorized: vi.fn(),
  getWebAuthGateState: () => ({ status: 'ok', submitting: false })
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))
vi.mock('@/lib/web-protocol-reload', () => ({
  handleProtocolVersionMismatch: vi.fn(),
  clearProtocolMismatchLatch: vi.fn()
}))

import { WsAcpTransport } from './ws-transport'

type Frame = {
  id: string
  type: string
  payload: Record<string, unknown>
}

class WireSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  readyState = WireSocket.CONNECTING
  onopen: ((ev: Event) => void) | null = null
  onmessage: ((ev: MessageEvent) => void) | null = null
  onerror: ((ev: Event) => void) | null = null
  onclose: ((ev: CloseEvent) => void) | null = null
  sent: Frame[] = []

  constructor(
    public url: string,
    readonly historyMode: 'server' | 'live_only'
  ) {
    queueMicrotask(() => {
      this.readyState = WireSocket.OPEN
      this.onopen?.(new Event('open'))
      this.emit({ sid: null, seq: 0, type: 'auth_required', payload: {} })
    })
  }

  send(data: string): void {
    const req = JSON.parse(data) as Frame
    this.sent.push(req)
    if (req.type === 'authenticate') {
      this.emitReply({
        id: req.id,
        ok: true,
        payload: {
          historyMode: this.historyMode,
          runtimePolicy: {
            turnTimeoutMs: 3_600_000,
            promptInactivityTimeoutMs: 3_600_000,
            pingIntervalMs: 20_000,
            pongTimeoutMs: 75_000
          }
        }
      })
      return
    }
    if (req.type === 'ping') {
      this.emitReply({ id: req.id, ok: true, payload: {} })
      return
    }
    if (req.type === 'subscribe') {
      this.handleSubscribe(req)
      return
    }
    if (req.type === 'recover_session_snapshot') {
      this.emitReply({
        id: req.id,
        ok: true,
        payload: {
          sessionId: req.payload.sessionId,
          watermark: 42,
          headSeq: 42,
          logEpoch: 'epoch-A',
          events: []
        }
      })
      return
    }
    if (req.type === 'load_session' || req.type === 'resume_session') {
      this.emitReply({ id: req.id, ok: true, payload: {} })
      return
    }
    this.emitReply({
      id: req.id,
      ok: false,
      err: { code: 'not_implemented', message: `${req.type} stub` }
    })
  }

  protected handleSubscribe(req: Frame): void {
    this.emitReply({
      id: req.id,
      ok: true,
      payload: {
        sessionId: req.payload.sessionId,
        replayed: 0,
        logEpoch: 'epoch-A',
        headSeq: typeof req.payload.lastSeq === 'number' ? req.payload.lastSeq : 0
      }
    })
  }

  emit(obj: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(obj) }))
  }

  emitReply(obj: unknown): void {
    queueMicrotask(() => this.emit(obj))
  }

  close(): void {
    this.readyState = WireSocket.CLOSED
    this.onclose?.(new CloseEvent('close'))
  }
}

const flushEvents = (transport: WsAcpTransport): Promise<void> =>
  (transport as unknown as { eventTail: Promise<void> }).eventTail

describe('WsAcpTransport recovery cursor and held-event ordering (#98 CH-6)', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('preserves events held through a failed subscribe when its gap triggers live-only recovery', async () => {
    class FailedSyncGapSocket extends WireSocket {
      subscribeRequests: Frame[] = []
      heldFirst: Frame | null = null

      constructor(url: string) {
        super(url, 'live_only')
      }

      protected handleSubscribe(req: Frame): void {
        this.subscribeRequests.push(req)
        if (this.subscribeRequests.length === 1) {
          this.heldFirst = req
          return
        }
        this.emitReply({
          id: req.id,
          ok: true,
          payload: {
            sessionId: req.payload.sessionId,
            replayed: 0,
            logEpoch: 'epoch-A',
            headSeq: 6
          }
        })
      }
    }

    const transport = new WsAcpTransport({
      url: 'ws://test/ws',
      WebSocketImpl: FailedSyncGapSocket as unknown as typeof WebSocket
    })
    const recoveries: unknown[] = []
    transport.setRecoveryHandler(async (recovery) => {
      recoveries.push(recovery)
    })
    await transport.connect()
    const socket = (transport as unknown as { socket: FailedSyncGapSocket }).socket
    const events: unknown[] = []
    transport.onEvent('acp:tool_call', (payload) => events.push(payload))

    transport.seedSessionCursor('s1', { lastSeq: 3, logEpoch: 'epoch-A' })
    const subscribing = transport.subscribeSession('s1', 3, true).catch((error) => error)
    await Promise.resolve()
    // A gap frame and the event after it overtake the in-flight subscribe reply.
    socket.emit({ type: 'gap', sid: 's1' })
    socket.emit({ sid: 's1', seq: 4, type: 'tool_call', payload: { n: 4 } } as WsEvent)
    await flushEvents(transport)
    expect(events).toEqual([])

    // The subscribe fails; its held gap starts live-only recovery. The held
    // event must survive into that recovery (in arrival order), not be dropped.
    socket.emitReply({
      id: socket.heldFirst?.id,
      ok: false,
      err: { code: 'internal', message: 'subscribe failed' }
    })
    expect(await subscribing).toBeInstanceOf(Error)
    await vi.waitFor(() => expect(recoveries).toHaveLength(1))
    await vi.waitFor(() => expect(events).toEqual([{ n: 4 }]))

    // The live-only recovery adopted head 6; the next contiguous event applies.
    socket.emit({ sid: 's1', seq: 7, type: 'tool_call', payload: { n: 7 } } as WsEvent)
    await flushEvents(transport)
    await vi.waitFor(() => expect(events).toEqual([{ n: 4 }, { n: 7 }]))
    transport.dispose()
  })

  it('live-only degraded recovery keeps the head frontier so the next reopen does not replay from seq 0', async () => {
    class LiveOnlyFrontierSocket extends WireSocket {
      subscribeRequests: Frame[] = []

      constructor(url: string) {
        super(url, 'live_only')
      }

      protected handleSubscribe(req: Frame): void {
        this.subscribeRequests.push(req)
        const headSeq = this.subscribeRequests.length === 1 ? 3 : 5
        if (this.subscribeRequests.length === 3 && (req.payload.lastSeq ?? 0) === 0) {
          // The host replays the whole in-memory ring for a seq-0 cursor.
          for (const seq of [1, 2, 3]) {
            this.emit({ sid: 's1', seq, type: 'tool_call', payload: { n: seq } } as WsEvent)
          }
        }
        this.emitReply({
          id: req.id,
          ok: true,
          payload: {
            sessionId: req.payload.sessionId,
            replayed: 0,
            logEpoch: 'epoch-A',
            headSeq
          }
        })
      }
    }

    const transport = new WsAcpTransport({
      url: 'ws://test/ws',
      WebSocketImpl: LiveOnlyFrontierSocket as unknown as typeof WebSocket
    })
    const recoveries: unknown[] = []
    transport.setRecoveryHandler(async (recovery) => {
      recoveries.push(recovery)
    })
    await transport.connect()
    const socket = (transport as unknown as { socket: LiveOnlyFrontierSocket }).socket
    const events: number[] = []
    transport.onEvent('acp:tool_call', (payload) => {
      events.push((payload as { n: number }).n)
    })

    await transport.subscribeSession('s1')
    for (const seq of [1, 2, 3]) {
      socket.emit({ sid: 's1', seq, type: 'tool_call', payload: { n: seq } } as WsEvent)
    }
    await flushEvents(transport)
    expect(events).toEqual([1, 2, 3])

    // Gap frame: live-only recovery clears the old cursor and the host answers
    // with head 5 (events 4..5 were lost in the gap, reported as degraded).
    socket.emit({ type: 'gap', sid: 's1' })
    await flushEvents(transport)
    await vi.waitFor(() => expect(recoveries).toHaveLength(1))
    expect(transport.getSessionCursor('s1')).toEqual({ lastSeq: 5, logEpoch: 'epoch-A' })

    // A later reopen/reconnect must start after the known head (5), not from
    // seq 0 — which would replay the ring and duplicate the transcript.
    await transport.loadSession('a1', 's1', '/work')
    await flushEvents(transport)
    const reopened = socket.subscribeRequests.at(-1)?.payload
    expect(reopened).toMatchObject({ sessionId: 's1', lastSeq: 5, logEpoch: 'epoch-A' })
    expect(events).toEqual([1, 2, 3])
    transport.dispose()
  })
})
