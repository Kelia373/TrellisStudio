import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useTunnelAddress } from './use-tunnel-address'

const { invoke, request, setStatus } = vi.hoisted(() => ({
  invoke: vi.fn(),
  request: vi.fn(),
  setStatus: vi.fn()
}))
vi.mock('@/lib/ipc/tauri', () => ({ invokeIpc: invoke }))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => true }))
vi.mock('@/lib/web-persistence-api', () => ({
  WebStoreSocket: class {
    request = request
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/stores/remote-status-store', () => ({
  useRemoteStatusStore: { getState: () => ({ setStatus }) }
}))

describe('host-backed tunnel selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })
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
    expect(setStatus).toHaveBeenCalledOnce()
  })
  it('fails closed on a load error', async () => {
    invoke.mockResolvedValueOnce({ success: false, error: 'corrupt saved routes' })
    const { result } = renderHook(() => useTunnelAddress())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe('Could not load the tunnel address.')
  })
})
