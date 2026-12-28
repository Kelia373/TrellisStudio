import { describe, expect, it, vi } from 'vitest'

const { hostContext } = vi.hoisted(() => ({
  hostContext: { allowed: true }
}))

vi.mock('@/lib/local-desktop-host-context', () => ({
  isLocalWindowsOwnHostContext: () => hostContext.allowed,
  LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE:
    'API-key sign-in is available only in the local Windows desktop app.'
}))

import { WS_ERROR_CODES } from '@shared/types/web-protocol.types'
import { WsAcpTransport } from './ws-transport'

const UNAVAILABLE = 'API-key sign-in is available only in the local Windows desktop app.'

describe('WsAcpTransport Command Code API-key wire guard', () => {
  it('refuses to transmit a key over the WebSocket carrier even when host context looks local', async () => {
    hostContext.allowed = true
    const transport = new WsAcpTransport({ url: 'ws://remote.example/ws' })
    const connect = vi.spyOn(transport, 'connect').mockResolvedValue(undefined)
    try {
      await expect(transport.startCommandCodeLogin('default', 'sekret-key')).rejects.toEqual(
        expect.objectContaining({
          code: WS_ERROR_CODES.FORBIDDEN,
          message: UNAVAILABLE
        })
      )
      expect(connect).not.toHaveBeenCalled()
    } finally {
      connect.mockRestore()
      transport.dispose()
    }
  })

  it('never treats a remote-negotiated tauri_store history mode as the desktop IPC carrier', () => {
    const transport = new WsAcpTransport({ url: 'ws://remote.example/ws' })
    try {
      // Simulate a hostile/legacy remote server claiming a Tauri history mode.
      ;(transport as unknown as { negotiatedHistoryMode: string }).negotiatedHistoryMode =
        'tauri_store'
      expect(transport.historyMode()).toBe('tauri_store')
      expect(transport.isDesktopIpcCarrier()).toBe(false)
    } finally {
      transport.dispose()
    }
  })
})
