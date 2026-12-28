import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useTunnelAddress } from './use-tunnel-address'

const { invoke, request, setStatus, runtime, remoteStatus } = vi.hoisted(() => ({
  runtime: { desktop: true },
  invoke: vi.fn(),
  request: vi.fn(),
  setStatus: vi.fn(),
  remoteStatus: { current: null as Record<string, unknown> | null }
}))
vi.mock('@/lib/ipc/tauri', () => ({ invokeIpc: invoke }))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => runtime.desktop }))
vi.mock('@/lib/ipc/http', () => ({
  postJson: request,
  serverBase: () => '',
  bodyToResult: (value: unknown) => value
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/stores/remote-status-store', () => ({
  useRemoteStatusStore: {
    getState: () => ({ status: remoteStatus.current, setStatus }),
    subscribe: () => () => {}
  }
}))

beforeEach(() => {
  vi.clearAllMocks()
  invoke.mockReset()
  request.mockReset()
  runtime.desktop = true
  remoteStatus.current = null
  window.localStorage.clear()
  setStatus.mockReset()
  setStatus.mockImplementation((next: unknown) => {
    remoteStatus.current = next as Record<string, unknown> | null
  })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible'
  })
})

describe('host-backed tunnel selection', () => {
  it('loads the persisted selection and sends the exact named IPC payload', async () => {
    invoke.mockResolvedValueOnce({
      success: true,
      data: { tunnelMode: { mode: 'external', url: 'https://saved.example' } }
    })
    const { result } = renderHook(() => useTunnelAddress())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.saved).toEqual({ mode: 'external', url: 'https://saved.example' })
    invoke.mockResolvedValueOnce({
      success: true,
      data: { running: true, tunnelUrl: 'https://troupe.example.com#token=private' }
    })
    invoke.mockResolvedValueOnce({
      success: true,
      data: {
        tunnelMode: {
          mode: 'named',
          tunnelId: 'abc',
          credentialsFile: '/host/credentials.json',
          hostname: 'troupe.example.com'
        },
        tunnelUrl: 'https://troupe.example.com#token=private'
      }
    })
    await act(async () => {
      await result.current.save({
        mode: 'named',
        tunnelId: 'abc',
        credentialsFile: '/host/credentials.json',
        hostname: 'troupe.example.com'
      })
    })
    expect(invoke).toHaveBeenCalledWith('remote_server_start', {
      tunnelMode: {
        mode: 'named',
        tunnelId: 'abc',
        credentialsFile: '/host/credentials.json',
        hostname: 'troupe.example.com'
      },
      allowWrites: false
    })
    expect(result.current.shareUrl).toBe('https://troupe.example.com#token=private')
    // The initial status read seeds the shared store and save updates it too.
    expect(setStatus).toHaveBeenCalled()
  })
  it('fails closed on a load error', async () => {
    invoke.mockResolvedValueOnce({ success: false, error: 'corrupt saved routes' })
    const { result } = renderHook(() => useTunnelAddress())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe('Could not load the tunnel address.')
  })
})

describe('standalone HTTP tunnel controls', () => {
  it('loads and saves through the guarded standalone endpoints', async () => {
    runtime.desktop = false
    window.localStorage.setItem('termul.webAuthToken', 'browser-token')
    request.mockResolvedValue({
      success: true,
      data: {
        tunnelMode: { mode: 'external', url: 'https://x.example' },
        tunnel: 'https://x.example'
      }
    })
    const { result } = renderHook(() => useTunnelAddress())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(request).toHaveBeenCalledWith('/server/tunnel/status', {})
    await act(async () => {
      await result.current.save({ mode: 'external', url: 'https://x.example' })
    })
    expect(request).toHaveBeenCalledWith('/server/tunnel', {
      mode: 'external',
      url: 'https://x.example'
    })
    expect(result.current.shareUrl).toBe('https://x.example#token=browser-token')
  })

  it('keeps the ordinary QR fallback when the standalone status read fails', async () => {
    runtime.desktop = false
    request.mockResolvedValue({ success: false, error: 'read-only client' })
    const { result } = renderHook(() => useTunnelAddress())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBeNull()
    expect(result.current.shareUrl).toBeNull()
  })
  it('does not load while its popover is closed', () => {
    const previous = invoke.mock.calls.length
    renderHook(() => useTunnelAddress(false))
    expect(invoke.mock.calls.length).toBe(previous)
  })
})

it('clears a stopped tunnel URL in a mounted panel', async () => {
  runtime.desktop = false
  window.localStorage.setItem('termul.webAuthToken', 'browser-token')
  request.mockResolvedValueOnce({
    success: true,
    data: {
      tunnelMode: { mode: 'external', url: 'https://x.example' },
      tunnel: 'https://x.example'
    }
  })
  request.mockResolvedValue({
    success: true,
    data: { tunnelMode: { mode: 'external', url: 'https://x.example' }, tunnel: null }
  })
  const { result } = renderHook(() => useTunnelAddress())
  await waitFor(() => expect(result.current.shareUrl).toBe('https://x.example#token=browser-token'))
  await waitFor(() => expect(result.current.shareUrl).toBeNull(), { timeout: 4500 })
})

it('resolves a persisted Named auxiliary listener on a fresh administrator mount', async () => {
  runtime.desktop = false
  request.mockResolvedValue({
    success: true,
    data: {
      tunnelMode: {
        mode: 'named',
        tunnelId: 'abc',
        credentialsFile: '/host/c.json',
        hostname: 'troupe.example.com'
      },
      tunnel: 'https://troupe.example.com'
    }
  })
  const fetchMock = vi.fn().mockResolvedValue({
    json: async () => ({
      success: true,
      data: { tunnel: 'https://troupe.example.com#token=auxiliary-token' }
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  const { result } = renderHook(() => useTunnelAddress(true, 'host-proof'))
  await waitFor(() =>
    expect(result.current.shareUrl).toBe('https://troupe.example.com#token=auxiliary-token')
  )
  expect(fetchMock).toHaveBeenCalledWith('/server/tunnel/share', {
    method: 'POST',
    headers: expect.objectContaining({ 'x-troupe-host-local': 'host-proof' })
  })
  vi.unstubAllGlobals()
})

it('desktop reuses the shared remote status store instead of duplicate status IPC', async () => {
  remoteStatus.current = {
    running: true,
    tunnelMode: { mode: 'external', url: 'https://shared.example' },
    tunnel: 'https://shared.example#token=shared',
    tunnelUrl: 'https://shared.example#token=shared'
  }
  const { result } = renderHook(() => useTunnelAddress())
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.shareUrl).toBe('https://shared.example#token=shared')
  expect(invoke).not.toHaveBeenCalled()
})

it('desktop seeds the shared store from its first status read so it never polls twice', async () => {
  vi.useFakeTimers()
  try {
    invoke.mockResolvedValue({
      success: true,
      data: {
        running: true,
        tunnelMode: { mode: 'external', url: 'https://first.example' },
        tunnel: 'https://first.example#token=first'
      }
    })
    renderHook(() => useTunnelAddress())
    await vi.advanceTimersByTimeAsync(0)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ tunnelMode: { mode: 'external', url: 'https://first.example' } })
    )
    await vi.advanceTimersByTimeAsync(9_000)
    expect(invoke).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it('pauses polling while the page is hidden and loads on becoming visible', async () => {
  runtime.desktop = false
  window.localStorage.setItem('termul.webAuthToken', 'browser-token')
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'hidden'
  })
  request.mockResolvedValue({
    success: true,
    data: {
      tunnelMode: { mode: 'external', url: 'https://x.example' },
      tunnel: 'https://x.example'
    }
  })
  const { result } = renderHook(() => useTunnelAddress())
  await Promise.resolve()
  expect(request).not.toHaveBeenCalled()

  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible'
  })
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await waitFor(() => expect(result.current.shareUrl).toBe('https://x.example#token=browser-token'))
  expect(request).toHaveBeenCalledWith('/server/tunnel/status', {})
})
