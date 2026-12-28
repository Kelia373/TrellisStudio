import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  tauri: true,
  platform: 'windows',
  marker: true as boolean | undefined,
  listeners: new Set<() => void>(),
  capability: {
    admitted: true,
    caseInsensitivePaths: true,
    standaloneServer: false,
    remotePolicy: 'unrestricted' as 'unrestricted' | 'view-only' | 'off' | 'unresolved',
    inFlight: false,
    resolved: true,
    retryTimer: null as number | null,
    retryCount: 0
  }
}))

vi.mock('./tauri-runtime', () => ({
  isTauriContext: () => state.tauri,
  getServerCapabilitySnapshot: () => () => state.capability,
  subscribeServerCapability: (listener: () => void) => {
    state.listeners.add(listener)
    return () => {
      state.listeners.delete(listener)
    }
  }
}))
vi.mock('./tauri-os', () => ({ platform: () => state.platform }))
vi.mock('./acp-transport', () => ({
  getAcpTransport: () => ({
    isDesktopIpcCarrier: state.marker === undefined ? undefined : () => state.marker
  })
}))

import { isLocalWindowsTauriHost, useLocalWindowsTauriHost } from './local-desktop-host'
import { isLocalWindowsOwnHostContext } from './local-desktop-host-context'

function resetState(): void {
  state.tauri = true
  state.platform = 'windows'
  state.marker = true
  state.listeners.clear()
  state.capability = {
    admitted: true,
    caseInsensitivePaths: true,
    standaloneServer: false,
    remotePolicy: 'unrestricted',
    inFlight: false,
    resolved: true,
    retryTimer: null,
    retryCount: 0
  }
}

beforeEach(resetState)

describe('local Windows Tauri own-host guard', () => {
  it('admits only the local Windows Tauri own host on the desktop IPC carrier', () => {
    expect(isLocalWindowsOwnHostContext()).toBe(true)
    expect(isLocalWindowsTauriHost()).toBe(true)

    for (const change of [
      () => (state.tauri = false), // Web, even if the capability says writable.
      () => (state.platform = 'linux'), // Not the Windows host OS.
      () => (state.capability.resolved = false), // Unknown connection.
      () => (state.capability.inFlight = true), // Probe not settled.
      () => (state.capability.admitted = false), // Read-only connection.
      () => (state.capability.standaloneServer = true), // Standalone server.
      () => (state.capability.remotePolicy = 'view-only'), // Remote policy capped.
      () => (state.capability.remotePolicy = 'unresolved'), // Unknown policy.
      () => (state.marker = false), // WebSocket carrier.
      () => (state.marker = undefined) // Unknown carrier.
    ]) {
      resetState()
      change()
      expect(isLocalWindowsTauriHost()).toBe(false)
    }
  })

  it('revalidates a mounted entry after the capability or carrier changes', () => {
    const { result } = renderHook(() => useLocalWindowsTauriHost())
    expect(result.current).toBe(true)

    state.capability.remotePolicy = 'view-only'
    act(() => {
      for (const listener of state.listeners) listener()
    })
    expect(result.current).toBe(false)

    state.capability.remotePolicy = 'unrestricted'
    state.marker = false
    act(() => {
      for (const listener of state.listeners) listener()
    })
    expect(result.current).toBe(false)
  })
})
