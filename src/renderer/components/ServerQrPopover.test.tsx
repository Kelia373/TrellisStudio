import type { ServerSetupAnswers } from '@shared/types/server-setup.types'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const { tauriRef, standaloneRef, getServerConfigMock, mockToken, tunnelRef } = vi.hoisted(() => ({
  tunnelRef: {
    shareUrl: null as string | null,
    loading: false,
    error: null as string | null,
    retry: vi.fn()
  },
  tauriRef: { current: false },
  standaloneRef: { current: true },
  getServerConfigMock: vi.fn(),
  mockToken: vi.fn((): string | null => 'tok-abc')
}))

vi.mock('@/hooks/use-tunnel-address', () => ({
  useTunnelAddress: () => tunnelRef
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => tauriRef.current
}))
vi.mock('@/hooks/use-is-standalone-server', () => ({
  useIsStandaloneServer: () => !tauriRef.current && standaloneRef.current
}))
vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => true
}))
vi.mock('@/lib/web-setup-api', () => ({
  webSetupApi: {
    getServerConfig: () => getServerConfigMock()
  }
}))
vi.mock('@/lib/web-auth-token', () => ({
  getWebAuthToken: () => mockToken()
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn(() => Promise.resolve())
}))
vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) => <div data-testid="server-qr" data-value={value} />
}))

import { ServerQrPopover } from './ServerQrPopover'

const CONFIG: ServerSetupAnswers = {
  host: '0.0.0.0',
  port: 8080,
  sessionsDir: '/state/sessions',
  projectsFile: '/state/projects.json',
  allowRemoteWrites: true,
  updateChannel: null,
  updateIntervalSecs: 21600
}

function renderPopover(): ReturnType<typeof render> {
  return render(
    <TooltipProvider>
      <ServerQrPopover />
    </TooltipProvider>
  )
}

describe('ServerQrPopover', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tunnelRef.shareUrl = null
    tunnelRef.error = null
    tauriRef.current = false
    standaloneRef.current = true
    mockToken.mockReturnValue('tok-abc')
    getServerConfigMock.mockResolvedValue({
      success: true,
      data: { config: CONFIG, lanHost: '192.168.1.42' }
    })
  })

  it('renders nothing on Tauri desktop (explicitly gated)', () => {
    tauriRef.current = true
    const { container } = renderPopover()
    expect(container).toBeEmptyDOMElement()
    expect(getServerConfigMock).not.toHaveBeenCalled()
  })

  it('renders nothing on desktop shared-live remote (non-standalone web)', () => {
    standaloneRef.current = false
    const { container } = renderPopover()
    expect(container).toBeEmptyDOMElement()
    expect(getServerConfigMock).not.toHaveBeenCalled()
  })

  it('lazy-fetches /server/config on open and renders the QR code', async () => {
    renderPopover()
    expect(getServerConfigMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Show server QR code' }))

    await waitFor(() => expect(screen.getByTestId('server-qr')).toBeInTheDocument())
    expect(getServerConfigMock).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('server-qr').getAttribute('data-value')).toBe(
      'http://192.168.1.42:8080/#token=tok-abc'
    )
  })

  it('uses the saved stable address in the popover QR', async () => {
    tunnelRef.shareUrl = 'https://troupe.example.com#token=private'
    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Show server QR code' }))
    await waitFor(() =>
      expect(screen.getByTestId('server-qr').getAttribute('data-value')).toBe(
        'https://troupe.example.com#token=private'
      )
    )
  })
  it('shows tunnel status errors and retries instead of showing a fallback QR', async () => {
    tunnelRef.error = 'Could not load the tunnel address.'
    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Show server QR code' }))
    await waitFor(() =>
      expect(screen.getByText('Could not load the tunnel address.')).toBeInTheDocument()
    )
    expect(screen.queryByTestId('server-qr')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(tunnelRef.retry).toHaveBeenCalledOnce()
  })

  it('warns for view access when a loopback browser substitutes a LAN host', async () => {
    getServerConfigMock.mockResolvedValue({
      success: true,
      data: { config: { ...CONFIG, allowRemoteWrites: false }, lanHost: '192.168.1.42' }
    })
    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Show server QR code' }))

    await waitFor(() =>
      expect(screen.getByText(/view sessions on this server/)).toBeInTheDocument()
    )
    expect(screen.queryByText(/prompt agents, run commands, and edit files/)).toBeNull()
  })
})
