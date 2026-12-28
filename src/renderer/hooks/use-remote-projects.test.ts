import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRemoteStatusStore } from '@/stores/remote-status-store'
import { useRemoteProjects } from './use-remote-projects'

const { status, runtime } = vi.hoisted(() => ({
  status: vi.fn(),
  runtime: { tauri: true }
}))

vi.mock('@/lib/api', () => ({
  remoteServerApi: { status }
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => runtime.tauri
}))

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  runtime.tauri = true
  useRemoteStatusStore.setState({ status: null })
  status.mockResolvedValue({
    success: true,
    data: { running: true, port: 8080, url: 'http://127.0.0.1:8080' }
  })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible'
  })
})

afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible'
  })
})

describe('useRemoteProjects', () => {
  it('pauses polling while the page is hidden and resumes when visible', async () => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden'
    })
    renderHook(() => useRemoteProjects())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(status).not.toHaveBeenCalled()

    act(() => setVisibility('visible'))
    await vi.advanceTimersByTimeAsync(0)
    expect(status).toHaveBeenCalledTimes(1)
    expect(useRemoteStatusStore.getState().status?.running).toBe(true)

    await vi.advanceTimersByTimeAsync(3000)
    expect(status).toHaveBeenCalledTimes(2)

    act(() => setVisibility('hidden'))
    await vi.advanceTimersByTimeAsync(9000)
    expect(status).toHaveBeenCalledTimes(2)

    act(() => setVisibility('visible'))
    await vi.advanceTimersByTimeAsync(0)
    expect(status).toHaveBeenCalledTimes(3)
  })

  it('is a no-op outside a Tauri context', async () => {
    runtime.tauri = false
    renderHook(() => useRemoteProjects())
    await vi.advanceTimersByTimeAsync(6000)
    expect(status).not.toHaveBeenCalled()
  })
})
